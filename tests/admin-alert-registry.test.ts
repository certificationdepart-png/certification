import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ query: vi.fn(), update: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $queryRaw: mocks.query, adminAlertIncident: { updateMany: mocks.update } } }));
import { claimAdminAlert, finishAdminAlert, resolveSentAdminAlert, CRITICAL_ALERT_EVENTS, type AdminAlertClaim } from "@/services/admin-alert-registry.service";
const ID = "10000000-0000-4000-8000-000000000001";
const CLAIM: AdminAlertClaim = { event: "LOCK_REVIEW_REQUIRED", schoolScope: "school-1", incidentId: "20000000-0000-4000-8000-000000000001", claimToken: "30000000-0000-4000-8000-000000000001", attemptCount: 1, firstLogId: ID };
const sql = () => (mocks.query.mock.calls[0][0] as string[]).join("?");
beforeEach(() => vi.resetAllMocks());
describe("durable admin alert incident", () => {
  it("claims one critical stored log with a unique owner", async () => {
    mocks.query.mockImplementation(async (_s: unknown, incidentId: string, claimToken: string) => [{ ...CLAIM, incidentId, claimToken }]);
    expect(await claimAdminAlert(ID)).toMatchObject({ event: CLAIM.event, firstLogId: ID, attemptCount: 1 });
    expect(sql()).toContain("l.level = 'critical'"); expect(sql()).toContain('ON CONFLICT ("event", "schoolScope")');
    expect(mocks.query.mock.calls[0].slice(1)).toContain(JSON.stringify(CRITICAL_ALERT_EVENTS));
  });
  it("rejects invalid log identity before database call", async () => { await expect(claimAdminAlert("invalid")).rejects.toThrow("INVALID_ADMIN_ALERT_LOG_ID"); expect(mocks.query).not.toHaveBeenCalled(); });
  it("blocks existing sending, sent and review incidents", async () => { mocks.query.mockResolvedValue([]); expect(await claimAdminAlert(ID)).toBeNull(); expect(sql()).toContain("a.status = 'retryable'"); expect(sql()).not.toContain("a.status = 'sending' AND"); });
  it("only reopens resolved incident from newer observations", async () => { mocks.query.mockResolvedValue([]); await claimAdminAlert(ID); expect(sql()).toContain('EXCLUDED."firstObservedAt" > a."resolvedAt"'); });
  it("groups global incidents without null uniqueness loophole", async () => { mocks.query.mockResolvedValue([]); await claimAdminAlert(ID); expect(sql()).toContain(`COALESCE(l."schoolId", '')`); });
  it("rejects mismatched claim token", async () => { mocks.query.mockResolvedValue([CLAIM]); await expect(claimAdminAlert(ID)).rejects.toThrow("INVALID_ADMIN_ALERT_CLAIM"); });
  it("records sent result with incident and owner fence", async () => { mocks.query.mockResolvedValue([{ status:"sent", attemptCount:1, nextAttemptAt:null }]); expect((await finishAdminAlert(CLAIM,{kind:"sent"}))?.status).toBe("sent"); expect(sql()).toContain('a."incidentId" = ?'); expect(sql()).toContain('a."claimToken" = ?'); });
  it("quarantines unknown outcome without retry", async () => { mocks.query.mockResolvedValue([{status:"review_required",attemptCount:1,nextAttemptAt:null}]); expect((await finishAdminAlert(CLAIM,{kind:"unknown"}))?.status).toBe("review_required"); });
  it("honors confirmed rate limit with future retry", async () => { const retryAt = new Date(Date.now()+60000); mocks.query.mockResolvedValue([{status:"retryable",attemptCount:1,nextAttemptAt:retryAt}]); expect(await finishAdminAlert(CLAIM,{kind:"rate_limited",retryAt})).toEqual({status:"retryable",attemptCount:1,nextAttemptAt:retryAt}); expect(mocks.query.mock.calls[0].slice(1)).toContain(retryAt.toISOString()); });
  it("stops on fifth rejected attempt", async () => { mocks.query.mockResolvedValue([{status:"review_required",attemptCount:5,nextAttemptAt:null}]); expect((await finishAdminAlert({...CLAIM,attemptCount:5},{kind:"rate_limited",retryAt:new Date(Date.now()+60000)}))?.status).toBe("review_required"); });
  it("does not retry or finalize if ownership lost", async () => { mocks.query.mockResolvedValue([]); expect(await finishAdminAlert(CLAIM,{kind:"sent"})).toBeNull(); expect(mocks.query).toHaveBeenCalledTimes(1); });
  it("explicit resolution only closes the exact sent incident", async () => { mocks.update.mockResolvedValue({count:1}); expect(await resolveSentAdminAlert(CLAIM)).toBe(true); expect(mocks.update).toHaveBeenCalledWith({where:{event:CLAIM.event,schoolScope:CLAIM.schoolScope,incidentId:CLAIM.incidentId,status:"sent"},data:{status:"resolved",resolvedAt:expect.any(Date)}}); });
});
