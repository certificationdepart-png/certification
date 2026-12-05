import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: { CRON_SECRET: "test-cron-secret", RATE_LIMIT_CRON_PER_MINUTE: 10 },
  rateLimit: vi.fn(),
  exportBatch: vi.fn(),
}));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: mocks.rateLimit,
  getRequestFingerprint: () => "test",
}));
vi.mock("@/services/system-log-export.service", () => ({ exportSystemLogBatch: mocks.exportBatch }));

import { POST } from "@/app/api/cron/export-system-log/route";

const spreadsheetId = "test_spreadsheet_id_only_12345";
function request(query = "", authorization: string | null = "Bearer test-cron-secret") {
  return new Request(`https://example.test/api/cron/export-system-log${query}`, {
    method: "POST", headers: authorization === null ? {} : { authorization },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.env.CRON_SECRET = "test-cron-secret";
  mocks.rateLimit.mockReturnValue({ allowed: true });
  mocks.exportBatch.mockResolvedValue({ status: "completed", exported: 3 });
  vi.stubEnv("SYSTEM_LOG_SPREADSHEET_ID", spreadsheetId);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("system log export cron", () => {
  it("rejects missing or invalid authorization before export", async () => {
    for (const auth of [null, "Bearer invalid"]) {
      expect((await POST(request("", auth))).status).toBe(401);
    }
    expect(mocks.exportBatch).not.toHaveBeenCalled();
  });
  it("fails closed when the cron secret is missing", async () => {
    mocks.env.CRON_SECRET = "";
    expect((await POST(request())).status).toBe(401);
    expect(mocks.exportBatch).not.toHaveBeenCalled();
  });
  it("honors the cron rate limit", async () => {
    mocks.rateLimit.mockReturnValue({ allowed: false });
    expect((await POST(request())).status).toBe(429);
    expect(mocks.exportBatch).not.toHaveBeenCalled();
  });
  it("refuses to export with missing or invalid destination configuration", async () => {
    for (const value of ["", "invalid", "https://example.test/sheet"]) {
      vi.stubEnv("SYSTEM_LOG_SPREADSHEET_ID", value);
      const response = await POST(request());
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ ok: false, status: "not_configured" });
    }
    expect(mocks.exportBatch).not.toHaveBeenCalled();
  });
  it("rejects request destination overrides", async () => {
    expect((await POST(request("?spreadsheetId=other"))).status).toBe(400);
    expect(mocks.exportBatch).not.toHaveBeenCalled();
  });
  it.each(["completed", "empty", "deferred"])("returns the explicit %s outcome", async status => {
    const exported = status === "completed" ? 3 : 0;
    mocks.exportBatch.mockResolvedValue({ status, exported });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, operation: "system-log-export", status, exported });
    expect(mocks.exportBatch).toHaveBeenCalledExactlyOnceWith(spreadsheetId);
  });
  it.each(["blocked", "failed", "review_required"])("reports %s without retrying", async status => {
    mocks.exportBatch.mockResolvedValue({ status, exported: 0 });
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, status, exported: 0 });
    expect(mocks.exportBatch).toHaveBeenCalledExactlyOnceWith(spreadsheetId);
  });
  it("does not disclose exceptions or retry an unknown outcome", async () => {
    mocks.exportBatch.mockRejectedValue(new Error("private diagnostic detail"));
    const response = await POST(request());
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, status: "failed", exported: null });
    expect(JSON.stringify(body)).not.toContain("private diagnostic detail");
    expect(mocks.exportBatch).toHaveBeenCalledTimes(1);
  });
});
