import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ query: vi.fn(), claim: vi.fn(), finish: vi.fn(), send: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $queryRaw: mocks.query } }));
vi.mock("@/services/admin-alert-registry.service", async () => {
  // Keep the production allowlist; the database import is already mocked.
  const actual = await vi.importActual<typeof import("@/services/admin-alert-registry.service")>("@/services/admin-alert-registry.service");
  return { ...actual, claimAdminAlert: mocks.claim, finishAdminAlert: mocks.finish };
});
vi.mock("@/services/telegram/telegram-confirmation-transport.service", () => ({ sendTelegramConfirmationRequest: mocks.send }));
import { dispatchAdminAlerts, readAdminAlertConfig, formatAdminAlert } from "@/services/admin-alert-dispatcher.service";
import type { AdminAlertClaim } from "@/services/admin-alert-registry.service";
const ENV = { ADMIN_ALERTS_ENABLED: "true", ADMIN_ALERT_BOT_TOKEN: "123456:FAKE_TOKEN_FOR_UNIT_TESTS_123456", ADMIN_ALERT_CHAT_ID: "-100123456789", ADMIN_ALERTS_START_AT: "2020-01-01T00:00:00Z" };
const CLAIM: AdminAlertClaim = { event: "LOCK_REVIEW_REQUIRED", schoolScope: "school-1", incidentId: "10000000-0000-4000-8000-000000000001", claimToken: "20000000-0000-4000-8000-000000000001", attemptCount: 1, firstLogId: "30000000-0000-4000-8000-000000000001" };
const fakeFetch = vi.fn() as unknown as typeof fetch;
beforeEach(() => { vi.resetAllMocks(); mocks.query.mockResolvedValue([{ id: CLAIM.firstLogId }]); mocks.claim.mockResolvedValue(CLAIM); mocks.send.mockResolvedValue({ kind: "sent" }); mocks.finish.mockResolvedValue({ status: "sent", attemptCount: 1, nextAttemptAt: null }); });
describe("admin alert dispatcher", () => {
  it("disabled by default without DB or Telegram", async () => { expect((await dispatchAdminAlerts({}, fakeFetch)).status).toBe("disabled"); expect(mocks.query).not.toHaveBeenCalled(); expect(mocks.send).not.toHaveBeenCalled(); });
  it("rejects incomplete configuration", async () => { expect((await dispatchAdminAlerts({...ENV, ADMIN_ALERT_BOT_TOKEN:""}, fakeFetch)).status).toBe("invalid"); expect(mocks.query).not.toHaveBeenCalled(); });
  it("rejects future activation", () => { expect(readAdminAlertConfig({...ENV,ADMIN_ALERTS_START_AT:"2099-01-01T00:00:00Z"}, Date.parse("2026-01-01")).kind).toBe("invalid"); });
  it("rejects noncanonical or normalized invalid date", () => { expect(readAdminAlertConfig({...ENV,ADMIN_ALERTS_START_AT:"2020-02-30T00:00:00Z"}).kind).toBe("invalid"); });
  it("rejects arbitrary chat destination", () => { expect(readAdminAlertConfig({...ENV,ADMIN_ALERT_CHAT_ID:"@example"}).kind).toBe("invalid"); });
  it("selects only activated critical eligible scopes", async () => { await dispatchAdminAlerts(ENV,fakeFetch); const sql=(mocks.query.mock.calls[0][0] as string[]).join("?"); expect(sql).toContain("l.level = 'critical'"); expect(sql).toContain('l."createdAt" >= ?'); expect(sql).toContain('DISTINCT ON'); expect(sql).toContain("a.status = 'retryable'"); expect(sql).toContain('l."createdAt" > a."resolvedAt"'); expect(mocks.query.mock.calls[0].slice(1)).toContain(new Date(ENV.ADMIN_ALERTS_START_AT).toISOString()); });
  it("uses only configured destination and sanitized message", async () => { const result=await dispatchAdminAlerts(ENV,fakeFetch); expect(result.sent).toBe(1); expect(mocks.send).toHaveBeenCalledWith(ENV.ADMIN_ALERT_BOT_TOKEN,{chat_id:ENV.ADMIN_ALERT_CHAT_ID,text:formatAdminAlert(CLAIM)},fakeFetch); expect(formatAdminAlert(CLAIM)).not.toContain(CLAIM.claimToken); expect(formatAdminAlert(CLAIM)).not.toContain(ENV.ADMIN_ALERT_BOT_TOKEN); expect(mocks.finish).toHaveBeenCalledWith(CLAIM,{kind:"sent"}); });
  it("skips claim lost to another dispatcher", async () => { mocks.claim.mockResolvedValue(null); expect((await dispatchAdminAlerts(ENV,fakeFetch)).attempted).toBe(0); expect(mocks.send).not.toHaveBeenCalled(); });
  it("limits attempts to three", async () => { mocks.query.mockResolvedValue(Array.from({length:5},()=>({id:CLAIM.firstLogId}))); expect((await dispatchAdminAlerts(ENV,fakeFetch)).attempted).toBe(3); expect(mocks.send).toHaveBeenCalledTimes(3); });
  it("stops on confirmed rate limit and preserves retryAt", async () => { const retryAt=new Date(Date.now()+120000); mocks.query.mockResolvedValue([{id:CLAIM.firstLogId},{id:CLAIM.firstLogId}]); mocks.send.mockResolvedValue({kind:"confirmed_rejection",retryAt}); mocks.finish.mockResolvedValue({status:"retryable",attemptCount:1,nextAttemptAt:retryAt}); expect(await dispatchAdminAlerts(ENV,fakeFetch)).toMatchObject({status:"rate_limited",attempted:1,deferred:1}); expect(mocks.finish).toHaveBeenCalledWith(CLAIM,{kind:"rate_limited",retryAt}); });
  it("quarantines unknown outcome and stops", async () => { mocks.send.mockResolvedValue({kind:"unknown"}); mocks.finish.mockResolvedValue({status:"review_required",attemptCount:1,nextAttemptAt:null}); expect(await dispatchAdminAlerts(ENV,fakeFetch)).toMatchObject({status:"review_required",needsReview:1}); expect(mocks.finish).toHaveBeenCalledWith(CLAIM,{kind:"unknown"}); });
  it("does not resend on completion persistence failure", async () => { mocks.finish.mockRejectedValue(new Error("test secret")); const log=vi.spyOn(console,"error").mockImplementation(()=>{}); try { expect((await dispatchAdminAlerts(ENV,fakeFetch)).status).toBe("infrastructure_error"); expect(mocks.send).toHaveBeenCalledTimes(1); expect(log).toHaveBeenCalledWith("CERTIFICATION_ADMIN_ALERT_DISPATCH_FAILED"); } finally {log.mockRestore();} });
  it("does not resend on ownership loss", async () => { mocks.finish.mockResolvedValue(null); expect((await dispatchAdminAlerts(ENV,fakeFetch)).status).toBe("infrastructure_error"); expect(mocks.send).toHaveBeenCalledTimes(1); });
  it("does not send if candidate selection fails", async () => { mocks.query.mockRejectedValue(new Error("test secret")); expect((await dispatchAdminAlerts(ENV,fakeFetch)).status).toBe("infrastructure_error"); expect(mocks.claim).not.toHaveBeenCalled(); expect(mocks.send).not.toHaveBeenCalled(); });
});
