import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: { CRON_SECRET: "test-cron-secret" as string | undefined, RATE_LIMIT_CRON_PER_MINUTE: 10 },
  rateLimit: vi.fn(),
  fingerprint: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock("@/lib/env", () => ({ env: mocks.env }));
vi.mock("@/lib/rate-limit", () => ({ applyRateLimit: mocks.rateLimit, getRequestFingerprint: mocks.fingerprint }));
vi.mock("@/services/admin-alert-dispatcher.service", () => ({ dispatchAdminAlerts: mocks.dispatch }));

import { POST } from "@/app/api/cron/dispatch-admin-alerts/route";

const secret = "test-cron-secret";
const stats = { attempted: 0, sent: 0, deferred: 0, needsReview: 0 };
function request(auth: string | null = `Bearer ${secret}`, query = "") {
  return new Request(`https://example.test/api/cron/dispatch-admin-alerts${query}`, {
    method: "POST", headers: auth === null ? {} : { authorization: auth },
  });
}

describe("admin alert cron", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.env.CRON_SECRET = secret;
    mocks.rateLimit.mockReturnValue({ allowed: true });
    mocks.fingerprint.mockReturnValue("test");
    mocks.dispatch.mockResolvedValue({ status: "completed", ...stats });
  });

  it("rejects missing authorization", async () => {
    const res = await POST(request(null));
    expect(res.status).toBe(401);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
  it("rejects wrong authorization", async () => {
    expect((await POST(request("Bearer wrong"))).status).toBe(401);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
  it("fails closed without a configured cron secret", async () => {
    mocks.env.CRON_SECRET = undefined;
    expect((await POST(request())).status).toBe(401);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
  it("enforces rate limit before dispatch", async () => {
    mocks.rateLimit.mockReturnValue({ allowed: false });
    expect((await POST(request())).status).toBe(429);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
  it("rejects request-controlled options", async () => {
    expect((await POST(request(`Bearer ${secret}`, "?chatId=123"))).status).toBe(400);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ["disabled", 200, 0, 0, 0, 0],
    ["completed", 200, 1, 1, 0, 0],
    ["rate_limited", 200, 1, 0, 1, 0],
    ["invalid", 503, 0, 0, 0, 0],
    ["review_required", 503, 1, 0, 0, 1],
    ["infrastructure_error", 503, 0, 0, 0, 0],
  ] as const)("returns safe stats for %s", async (status, http, attempted, sent, deferred, needsReview) => {
    mocks.dispatch.mockResolvedValue({ status, attempted, sent, deferred, needsReview, extra: "must-not-leak" });
    const res = await POST(request());
    expect(res.status).toBe(http);
    expect(await res.json()).toEqual({ ok: http === 200, operation: "admin-alert-dispatch", status, attempted, sent, deferred, needsReview });
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    expect(mocks.dispatch).toHaveBeenCalledWith();
  });

  it("does not disclose thrown errors or retry unknown outcomes", async () => {
    mocks.dispatch.mockRejectedValue(new Error("sensitive failure details"));
    const res = await POST(request());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, operation: "admin-alert-dispatch", status: "infrastructure_error",
      attempted: null, sent: null, deferred: null, needsReview: null });
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
  });
});
