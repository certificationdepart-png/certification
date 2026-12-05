import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ update: vi.fn(), find: vi.fn(), history: vi.fn(), app: vi.fn(), send: vi.fn(), log: vi.fn(), warn: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { outboxEvent: { updateMany: m.update, findUnique: m.find }, applicationStatusHistory: { findFirst: m.history }, application: { findFirst: m.app }, outgoingMessageLog: { create: m.log } } }));
vi.mock("@/lib/crypto", () => ({ decryptSecret: () => "mock-token" }));
vi.mock("@/lib/logger", () => ({ logger: { warn: m.warn } }));
vi.mock("@/services/telegram/telegram-confirmation-transport.service", () => ({ sendTelegramConfirmationRequest: m.send }));
import { buildRejectionEvent, processClaimedRejectionNotification, processRejectionNotificationById, REJECTION_EVENT_TYPE } from "@/services/telegram/rejection-delivery.service";
const P = { applicationId: "app-1", schoolId: "school-1", historyId: "history-1", rejectionReasonId: "reason-1", messageText: "Mock reason" };
const EVENT = { ...buildRejectionEvent(P), status: "processing", attemptCount: 0 };
const APP = { status: "rejected", rejectionReasonId: P.rejectionReasonId, chatId: "123", school: { telegramBotTokenEnc: "mock" } };
describe("Durable rejection notification", () => {
  beforeEach(() => {
    vi.resetAllMocks(); m.update.mockResolvedValue({ count: 1 }); m.find.mockResolvedValue(EVENT); m.history.mockResolvedValue({ id: P.historyId }); m.app.mockResolvedValue(APP); m.send.mockResolvedValue({ kind: "sent" }); m.log.mockResolvedValue({});
  });
  it("01 | distinct actions have distinct durable IDs", () => {
    expect(buildRejectionEvent(P).id).toBe("rejection:history-1");
    expect(buildRejectionEvent({ ...P, historyId: "history-2" }).id).not.toBe(EVENT.id);
    expect(buildRejectionEvent(P)).toMatchObject({ status: "pending", payload: P, eventType: REJECTION_EVENT_TYPE });
  });
  it("02 | atomically claims before sending and completes before logging", async () => {
    expect(await processRejectionNotificationById(EVENT.id)).toBe(true);
    expect(m.update).toHaveBeenNthCalledWith(1, { where: { id: EVENT.id, eventType: REJECTION_EVENT_TYPE, status: "pending", OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: expect.any(Date) } }] }, data: { status: "processing" } });
    expect(m.send).toHaveBeenCalledExactlyOnceWith("mock-token", { chat_id: "123", text: P.messageText });
    expect(m.update).toHaveBeenNthCalledWith(2, expect.objectContaining({ data: expect.objectContaining({ status: "completed", attemptCount: 1 }) }));
    expect(m.update.mock.invocationCallOrder[1]).toBeLessThan(m.log.mock.invocationCallOrder[0]);
  });
  it("03 | claimed elsewhere or not due means no send", async () => {
    m.update.mockResolvedValueOnce({ count: 0 });
    expect(await processRejectionNotificationById(EVENT.id)).toBe(false); expect(m.find).not.toHaveBeenCalled(); expect(m.send).not.toHaveBeenCalled();
  });
  it("04 | malformed or mismatched payload requires review", async () => {
    await processClaimedRejectionNotification({ ...EVENT, schoolId: "other-school" });
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "needs_review", lastError: "REJECTION_INVALID_PAYLOAD" }) })); expect(m.send).not.toHaveBeenCalled();
  });
  it("05 | validates history ownership", async () => {
    m.history.mockResolvedValue(null); await processClaimedRejectionNotification(EVENT);
    expect(m.history).toHaveBeenCalledWith({ where: { id: P.historyId, applicationId: P.applicationId, toStatus: "rejected" }, select: { id: true } }); expect(m.send).not.toHaveBeenCalled();
  });
  it.each([{ ...APP, status: "approved" }, { ...APP, rejectionReasonId: "other" }, null])("06 | cancels no longer current rejection %j", async app => {
    m.app.mockResolvedValue(app); await processClaimedRejectionNotification(EVENT);
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "cancelled" }) })); expect(m.send).not.toHaveBeenCalled();
  });
  it("07 | respects durable rate limit", async () => {
    const retryAt = new Date(Date.now() + 600_000); m.send.mockResolvedValue({ kind: "confirmed_rejection", retryAt });
    await expect(processClaimedRejectionNotification(EVENT)).rejects.toThrow("REJECTION_RATE_LIMITED");
    expect(m.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ data: expect.objectContaining({ status: "pending", attemptCount: 1, nextAttemptAt: retryAt }) }));
  });
  it("08 | fifth rejected attempt requires review", async () => {
    m.send.mockResolvedValue({ kind: "confirmed_rejection", retryAt: new Date() }); await processClaimedRejectionNotification({ ...EVENT, attemptCount: 4 });
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "needs_review", attemptCount: 5, lastError: "REJECTION_RETRY_LIMIT" }) }));
  });
  it("09 | unknown result is never automatically retried", async () => {
    m.send.mockResolvedValue({ kind: "unknown" }); await processClaimedRejectionNotification(EVENT);
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "needs_review", lastError: "REJECTION_OUTCOME_UNKNOWN", nextAttemptAt: null }) })); expect(m.log).not.toHaveBeenCalled();
  });
  it("10 | completion failure cannot authorize resend", async () => {
    m.update.mockRejectedValue(new Error("mock DB failure")); await expect(processClaimedRejectionNotification(EVENT)).rejects.toThrow("mock DB failure"); expect(m.send).toHaveBeenCalledTimes(1); expect(m.update).toHaveBeenCalledTimes(1); expect(m.log).not.toHaveBeenCalled();
  });
  it("11 | log failure does not change successful result", async () => {
    m.log.mockRejectedValue(new Error("mock log failure")); expect(await processClaimedRejectionNotification(EVENT)).toBe(true); expect(m.update).toHaveBeenCalledTimes(1); expect(m.warn).toHaveBeenCalledTimes(1);
  });
  it("12 | never sends unclaimed event", async () => {
    await expect(processClaimedRejectionNotification({ ...EVENT, status: "pending" })).rejects.toThrow("REJECTION_EVENT_NOT_CLAIMED"); expect(m.send).not.toHaveBeenCalled();
  });
});
