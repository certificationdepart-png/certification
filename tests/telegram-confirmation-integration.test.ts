import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ find: vi.fn(), mark: vi.fn(), template: vi.fn(), history: vi.fn(), deliver: vi.fn(), read: vi.fn(), oldSend: vi.fn(), warn: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { application: { findUnique: m.find, updateMany: m.mark }, messageTemplate: { findUnique: m.template }, outgoingMessageLog: { create: m.history } } }));
vi.mock("@/lib/crypto", () => ({ decryptSecret: () => "mock-token" }));
vi.mock("@/lib/logger", () => ({ logger: { warn: m.warn } }));
vi.mock("@/services/notification-delivery.service", () => ({ readConfirmationDelivery: m.read }));
vi.mock("@/services/telegram/telegram-confirmation-transport.service", () => ({ deliverConfirmationOnce: m.deliver }));
vi.mock("@/services/telegram/telegram-client-with-logging", () => ({ createTelegramClientWithLogging: () => ({ sendMessage: m.oldSend }) }));
import { sendConfirmationNotifications } from "@/services/telegram/telegram-notification.service";
import { ConfirmationDeliveryDeferredError, ConfirmationDeliveryReviewError } from "@/services/telegram/confirmation-delivery-errors";
const APP = { id: "app-1", schoolId: "school-1", chatId: "123", status: "approved", confirmationNotifiedAt: null, studentNameUa: "Test", deliveryMode: "ua", school: { id: "school-1", telegramBotTokenEnc: "mock" }, courses: [{ course: { daysToSend: 5 } }, { course: { daysToSend: 12 } }] };
const key = (kind: string) => ({ applicationId: APP.id, schoolId: APP.schoolId, kind });
describe("Registered confirmation integration", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    m.find.mockResolvedValue(APP);
    m.mark.mockResolvedValue({ count: 1 });
    m.template.mockImplementation(async ({ where }) => ({ text: where.schoolId_code.code === "after_confirmation" ? "Hello {{name}}, {{days}} days" : "Delivery warning" }));
    m.deliver.mockResolvedValue("sent");
    m.history.mockResolvedValue({});
  });
  it("01 | sends two separately registered messages in order, then marks confirmation", async () => {
    await sendConfirmationNotifications(APP.id);
    expect(m.deliver).toHaveBeenNthCalledWith(1, key("after_confirmation"), "mock-token", { chat_id: APP.chatId, text: "Hello Test, 12 days" });
    expect(m.deliver).toHaveBeenNthCalledWith(2, key("nova_poshta_warning"), "mock-token", { chat_id: APP.chatId, text: "Delivery warning" });
    expect(m.history).toHaveBeenCalledTimes(2);
    expect(m.history.mock.invocationCallOrder[0]).toBeGreaterThan(m.deliver.mock.invocationCallOrder[0]);
    expect(m.mark.mock.invocationCallOrder[0]).toBeGreaterThan(m.deliver.mock.invocationCallOrder[1]);
    expect(m.mark).toHaveBeenCalledWith({ where: expect.objectContaining({ id: APP.id, status: "approved", confirmationNotifiedAt: null, chatId: APP.chatId, schoolId: APP.schoolId, deliveryMode: "ua" }), data: { confirmationNotifiedAt: expect.any(Date) } });
    expect(m.oldSend).not.toHaveBeenCalled();
  });
  it("02 | preserves historical confirmation marker", async () => {
    m.find.mockResolvedValue({ ...APP, confirmationNotifiedAt: new Date() });
    await sendConfirmationNotifications(APP.id);
    expect(m.deliver).not.toHaveBeenCalled(); expect(m.mark).not.toHaveBeenCalled();
  });
  it("03 | only sends confirmation for non-UA delivery", async () => {
    m.find.mockResolvedValue({ ...APP, deliveryMode: "none" });
    await sendConfirmationNotifications(APP.id);
    expect(m.deliver).toHaveBeenCalledTimes(1); expect(m.mark).toHaveBeenCalledTimes(1);
  });
  it("04 | resumes warning without re-logging already sent confirmation", async () => {
    m.deliver.mockResolvedValueOnce("already_sent").mockResolvedValueOnce("sent");
    await sendConfirmationNotifications(APP.id);
    expect(m.history).toHaveBeenCalledTimes(1);
    expect(m.history).toHaveBeenCalledWith({ data: { schoolId: APP.schoolId, chatId: APP.chatId, text: "Delivery warning" } });
    expect(m.mark).toHaveBeenCalledTimes(1);
  });
  it("05 | defers a busy confirmation without sending the warning or marking", async () => {
    m.deliver.mockResolvedValueOnce("sending");
    await expect(sendConfirmationNotifications(APP.id)).rejects.toBeInstanceOf(ConfirmationDeliveryDeferredError);
    expect(m.deliver).toHaveBeenCalledTimes(1); expect(m.mark).not.toHaveBeenCalled(); expect(m.history).not.toHaveBeenCalled();
  });
  it("06 | uses exact durable Retry-After for warning", async () => {
    const retryAt = new Date(Date.now() + 600_000);
    m.deliver.mockResolvedValueOnce("sent").mockResolvedValueOnce("retryable");
    m.read.mockResolvedValue({ status: "retryable", attemptCount: 1, nextAttemptAt: retryAt });
    await expect(sendConfirmationNotifications(APP.id)).rejects.toMatchObject({ retryAt });
    expect(m.read).toHaveBeenCalledWith(key("nova_poshta_warning")); expect(m.mark).not.toHaveBeenCalled(); expect(m.history).toHaveBeenCalledTimes(1);
  });
  it("07 | quarantined result cannot set aggregate confirmation marker", async () => {
    m.deliver.mockResolvedValueOnce("review_required");
    await expect(sendConfirmationNotifications(APP.id)).rejects.toBeInstanceOf(ConfirmationDeliveryReviewError);
    expect(m.mark).not.toHaveBeenCalled(); expect(m.deliver).toHaveBeenCalledTimes(1);
  });
  it("08 | history failure after sent cannot trigger repeat or block warning", async () => {
    m.history.mockRejectedValueOnce(new Error("mock failure"));
    await sendConfirmationNotifications(APP.id);
    expect(m.deliver).toHaveBeenCalledTimes(2); expect(m.mark).toHaveBeenCalledTimes(1); expect(m.warn).toHaveBeenCalledTimes(1);
  });
  it("09 | unknown registry result is not treated as sent", async () => {
    m.deliver.mockResolvedValueOnce("not_eligible_or_missing");
    await expect(sendConfirmationNotifications(APP.id)).rejects.toBeInstanceOf(ConfirmationDeliveryReviewError);
    expect(m.mark).not.toHaveBeenCalled();
  });
  it("10 | cancels when application is no longer approved", async () => {
    m.deliver.mockResolvedValueOnce("not_eligible_or_missing");
    m.find.mockResolvedValueOnce(APP).mockResolvedValueOnce({ ...APP, status: "rejected" });
    await sendConfirmationNotifications(APP.id);
    expect(m.mark).not.toHaveBeenCalled(); expect(m.deliver).toHaveBeenCalledTimes(1);
  });
  it("11 | failed aggregate marker write cannot restart HTTP delivery", async () => {
    m.mark.mockRejectedValueOnce(new Error("mock mark failed"));
    await expect(sendConfirmationNotifications(APP.id)).rejects.toThrow("mock mark failed");
    m.deliver.mockResolvedValue("already_sent");
    await sendConfirmationNotifications(APP.id);
    expect(m.history).toHaveBeenCalledTimes(2); expect(m.mark).toHaveBeenCalledTimes(2);
  });
  it("12 | rejected application does not initiate confirmation delivery", async () => {
    m.find.mockResolvedValue({ ...APP, status: "rejected" });
    await sendConfirmationNotifications(APP.id);
    expect(m.oldSend).not.toHaveBeenCalled();
    expect(m.deliver).not.toHaveBeenCalled();
  });
});
