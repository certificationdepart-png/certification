import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $queryRaw: mocks.query } }));
import { claimConfirmationDelivery, finishConfirmationDelivery, readConfirmationDelivery, type DeliveryClaim, type DeliveryKey } from "@/services/notification-delivery.service";
const KEY: DeliveryKey = { schoolId: "school-1", applicationId: "app-1", kind: "after_confirmation" };
const CLAIM: DeliveryClaim = { ...KEY, claimToken: "token-1", attemptCount: 1 };
const RETRY = new Date("2026-12-04T16:30:00Z");
const sql = () => mocks.query.mock.calls[0][0].join("?");
describe("Durable notification delivery contracts", () => {
  beforeEach(() => vi.resetAllMocks());
  it("01 | atomically reserves one message", async () => {
    mocks.query.mockImplementation(async (_sql: unknown, kind: string, claimToken: string) => [{ ...KEY, kind, claimToken, attemptCount: 1 }]);
    const claim = await claimConfirmationDelivery(KEY);
    expect(claim).toMatchObject({ ...KEY, attemptCount: 1 });
    expect(claim?.claimToken).toBeTruthy();
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(sql()).toContain('ON CONFLICT ("applicationId", "kind", "occurrenceKey")');
    expect(sql()).toContain('a."confirmationNotifiedAt" IS NULL');
    expect(sql()).toContain('a."schoolId" = ?');
  });
  it("02 | no reservation when already sent, in flight or not eligible", async () => {
    mocks.query.mockResolvedValue([]);
    expect(await claimConfirmationDelivery(KEY)).toBeNull();
    expect(sql()).toContain(`d."status" = 'retryable'`);
    expect(sql()).toContain('d."nextAttemptAt" <=');
    expect(sql()).not.toContain('sending\' AND d."updatedAt"');
  });
  it("03 | warning uses distinct key and domestic-delivery eligibility", async () => {
    mocks.query.mockResolvedValue([]);
    await claimConfirmationDelivery({ ...KEY, kind: "nova_poshta_warning" });
    expect(mocks.query.mock.calls[0].slice(1)).toContain("nova_poshta_warning");
    expect(sql()).toContain(`a."deliveryMode" = 'ua'`);
  });
  it("04 | refuses malformed ownership response", async () => {
    mocks.query.mockResolvedValue([{ ...CLAIM, schoolId: "wrong" }]);
    await expect(claimConfirmationDelivery(KEY)).rejects.toThrow("INVALID_NOTIFICATION_CLAIM_RESPONSE");
  });
  it("05 | records confirmed send with token guard", async () => {
    mocks.query.mockResolvedValue([{ status: "sent", attemptCount: 1, nextAttemptAt: null }]);
    expect(await finishConfirmationDelivery(CLAIM, { kind: "sent" })).toEqual({ status: "sent", attemptCount: 1, nextAttemptAt: null });
    expect(sql()).toContain('d."claimToken" = ?');
    expect(mocks.query.mock.calls[0].slice(1)).toContain(CLAIM.claimToken);
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });
  it("06 | unknown outcome requires review, never schedules retry", async () => {
    mocks.query.mockResolvedValue([{ status: "review_required", attemptCount: 1, nextAttemptAt: null }]);
    expect((await finishConfirmationDelivery(CLAIM, { kind: "unknown" }))?.status).toBe("review_required");
    expect(sql()).toContain("TELEGRAM_OUTCOME_UNKNOWN");
  });
  it("07 | confirmed rejection preserves retry time", async () => {
    mocks.query.mockResolvedValue([{ status: "retryable", attemptCount: 1, nextAttemptAt: RETRY }]);
    expect((await finishConfirmationDelivery(CLAIM, { kind: "confirmed_rejection", retryAt: RETRY }))?.nextAttemptAt).toEqual(RETRY);
    expect(mocks.query.mock.calls[0].slice(1)).toContain(RETRY.toISOString());
  });
  it("08 | fifth confirmed rejection requires review", async () => {
    mocks.query.mockResolvedValue([{ status: "review_required", attemptCount: 5, nextAttemptAt: null }]);
    expect((await finishConfirmationDelivery({ ...CLAIM, attemptCount: 5 }, { kind: "confirmed_rejection", retryAt: RETRY }))?.status).toBe("review_required");
    expect(sql()).toContain("TELEGRAM_RETRY_LIMIT");
  });
  it("09 | stale claim cannot finalize", async () => {
    mocks.query.mockResolvedValue([]);
    expect(await finishConfirmationDelivery(CLAIM, { kind: "sent" })).toBeNull();
  });
  it("10 | read state excludes tokens and does not equate absent with sent", async () => {
    mocks.query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ status: "sending", attemptCount: 1, nextAttemptAt: null, claimToken: "secret" }]);
    expect(await readConfirmationDelivery(KEY)).toBeNull();
    expect(await readConfirmationDelivery(KEY)).toEqual({ status: "sending", attemptCount: 1, nextAttemptAt: null });
  });
  it("11 | invalid inputs fail before database access", async () => {
    await expect(claimConfirmationDelivery({ ...KEY, schoolId: "" })).rejects.toThrow("INVALID_NOTIFICATION_KEY");
    await expect(finishConfirmationDelivery(CLAIM, { kind: "confirmed_rejection", retryAt: new Date("invalid") })).rejects.toThrow("INVALID_NOTIFICATION_RETRY_TIME");
    expect(mocks.query).not.toHaveBeenCalled();
  });
  it("12 | persistence error propagates without another claim or finish", async () => {
    mocks.query.mockRejectedValue(new Error("Mock storage failure"));
    await expect(finishConfirmationDelivery(CLAIM, { kind: "sent" })).rejects.toThrow("Mock storage failure");
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });
});
