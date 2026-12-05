import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: { CRON_SECRET: "test-cron-secret", RATE_LIMIT_CRON_PER_MINUTE: 10 },
  rateLimit: vi.fn(),
  recover: vi.fn(),
  health: vi.fn(),
  log: vi.fn(),
}));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: mocks.rateLimit,
  getRequestFingerprint: () => "test",
}));
vi.mock("@/services/health-system-log.service", () => ({
  logSystemHealth: mocks.health,
  recoverAndLogUnlockedJobs: mocks.recover,
}));
vi.mock("@/services/system-log.service", () => ({
  createSystemLogRunId: () => "11111111-1111-4111-8111-111111111111",
  tryWriteSystemLog: mocks.log,
}));

import { POST } from "@/app/api/cron/system-maintenance/route";

const runId = "11111111-1111-4111-8111-111111111111";
const healthy = { runId, syncInspectionOk: true, notificationInspectionOk: true,
  syncIssueCount: 0, notificationIssueCount: 0, logged: 0, logFailures: 0 };
function request(query = "", authorization: string | null = "Bearer test-cron-secret") {
  return new Request(`https://example.test/api/cron/system-maintenance${query}`, {
    method: "POST", headers: authorization === null ? {} : { authorization },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.env.CRON_SECRET = "test-cron-secret";
  mocks.rateLimit.mockReturnValue({ allowed: true });
  mocks.recover.mockResolvedValue({ runId, recovered: 2, logFailures: 0 });
  mocks.health.mockResolvedValue(healthy);
  mocks.log.mockResolvedValue(true);
});

describe("system maintenance cron", () => {
  it("rejects missing or invalid authorization before maintenance", async () => {
    for (const auth of [null, "Bearer invalid"]) {
      expect((await POST(request("?recover=1", auth))).status).toBe(401);
    }
    expect(mocks.recover).not.toHaveBeenCalled();
    expect(mocks.health).not.toHaveBeenCalled();
  });
  it("fails closed if the secret is missing", async () => {
    mocks.env.CRON_SECRET = "";
    expect((await POST(request())).status).toBe(401);
    expect(mocks.health).not.toHaveBeenCalled();
  });
  it("respects the existing cron rate limit", async () => {
    mocks.rateLimit.mockReturnValue({ allowed: false });
    expect((await POST(request("?recover=1"))).status).toBe(429);
    expect(mocks.recover).not.toHaveBeenCalled();
    expect(mocks.health).not.toHaveBeenCalled();
  });
  it("rejects ambiguous recovery options", async () => {
    for (const query of ["?recover=true", "?recover=1&recover=0"]) {
      expect((await POST(request(query))).status).toBe(400);
    }
    expect(mocks.recover).not.toHaveBeenCalled();
    expect(mocks.health).not.toHaveBeenCalled();
  });
  it("defaults to health-only without changing queue state", async () => {
    for (const query of ["", "?recover=0"]) {
      const response = await POST(request(query));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, runId, recoveryRequested: false, recovery: null });
    }
    expect(mocks.recover).not.toHaveBeenCalled();
    expect(mocks.health).toHaveBeenCalledWith(runId);
  });
  it("runs explicitly requested recovery before health using the same runId", async () => {
    const response = await POST(request("?recover=1"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, runId, recoveryRequested: true, recovery: { recovered: 2 } });
    expect(mocks.recover).toHaveBeenCalledWith(runId);
    expect(mocks.health).toHaveBeenCalledWith(runId);
    expect(mocks.recover.mock.invocationCallOrder[0]).toBeLessThan(mocks.health.mock.invocationCallOrder[0]);
  });
  it("still inspects health if recovery fails, without disclosing the exception", async () => {
    mocks.recover.mockRejectedValue(new Error("private diagnostic detail"));
    const response = await POST(request("?recover=1"));
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, recoveryFailed: true, recovery: null });
    expect(JSON.stringify(body)).not.toContain("private diagnostic detail");
    expect(mocks.health).toHaveBeenCalledWith(runId);
    expect(mocks.log).toHaveBeenCalledWith({ runId, event: "QUEUE_INFRASTRUCTURE_ERROR", errorCode: "UNEXPECTED_ERROR" });
  });
  it("reports partial inspection or logging failure as unsuccessful", async () => {
    for (const health of [{ ...healthy, syncInspectionOk: false }, { ...healthy, logFailures: 1 }]) {
      mocks.health.mockResolvedValue(health);
      const response = await POST(request());
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ ok: false });
    }
  });
  it("reports recovery logging failure without retrying recovery", async () => {
    mocks.recover.mockResolvedValue({ runId, recovered: 2, logFailures: 1 });
    const response = await POST(request("?recover=1"));
    expect(response.status).toBe(503);
    expect(mocks.recover).toHaveBeenCalledTimes(1);
    expect(mocks.health).toHaveBeenCalledWith(runId);
  });
  it("handles a thrown health error even if infrastructure logging also throws", async () => {
    mocks.health.mockRejectedValue(new Error("private diagnostic detail"));
    mocks.log.mockRejectedValue(new Error("private log detail"));
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, health: null });
  });
  it("returns a successful inspection even when it detects issues", async () => {
    mocks.health.mockResolvedValue({ ...healthy, syncIssueCount: 2, logged: 1 });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, health: { syncIssueCount: 2 } });
  });
});
