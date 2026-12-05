import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ claim: vi.fn(), read: vi.fn(), finish: vi.fn(), fetch: vi.fn() }));
vi.mock("@/services/notification-delivery.service", () => ({
  claimConfirmationDelivery: mocks.claim,
  readConfirmationDelivery: mocks.read,
  finishConfirmationDelivery: mocks.finish,
}));
import { deliverConfirmationOnce, sendTelegramConfirmationRequest } from "@/services/telegram/telegram-confirmation-transport.service";
const KEY = { schoolId: "school-1", applicationId: "app-1", kind: "after_confirmation" } as const;
const CLAIM = { ...KEY, claimToken: "mock-claim", attemptCount: 1 };
const BODY = { chat_id: "123", text: "Mock message", parse_mode: "HTML" };
const TOKEN = "mock-token";
const state = (status: string) => ({ status, attemptCount: 1, nextAttemptAt: null });
const fetchMock = mocks.fetch as unknown as typeof fetch;
const success = () => new Response(JSON.stringify({ ok: true, result: { message_id: 123 } }), { status: 200 });
const rateLimit = () => new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 120 } }), { status: 429 });
describe("Single-shot confirmation transport", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.claim.mockResolvedValue(CLAIM);
    mocks.fetch.mockImplementation(async () => success());
    mocks.finish.mockResolvedValue(state("sent"));
  });
  it("01 | reserves before a single POST and finalizes after acknowledgement", async () => {
    expect(await deliverConfirmationOnce(KEY, TOKEN, BODY, fetchMock)).toBe("sent");
    expect(mocks.claim).toHaveBeenCalledWith(KEY);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledWith(expect.stringContaining("/sendMessage"), expect.objectContaining({ method: "POST", redirect: "error", body: JSON.stringify(BODY), signal: expect.any(AbortSignal) }));
    expect(mocks.finish).toHaveBeenCalledWith(CLAIM, { kind: "sent" });
    expect(mocks.claim.mock.invocationCallOrder[0]).toBeLessThan(mocks.fetch.mock.invocationCallOrder[0]);
    expect(mocks.fetch.mock.invocationCallOrder[0]).toBeLessThan(mocks.finish.mock.invocationCallOrder[0]);
  });
  it.each(["sent", "sending", "retryable", "review_required"])("02 | no POST when reservation declined: %s", async status => {
    mocks.claim.mockResolvedValue(null);
    mocks.read.mockResolvedValue(state(status));
    expect(await deliverConfirmationOnce(KEY, TOKEN, BODY, fetchMock)).toBe(status === "sent" ? "already_sent" : status);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.finish).not.toHaveBeenCalled();
  });
  it("03 | does not infer delivery when registry row is missing", async () => {
    mocks.claim.mockResolvedValue(null);
    mocks.read.mockResolvedValue(null);
    expect(await deliverConfirmationOnce(KEY, TOKEN, BODY, fetchMock)).toBe("not_eligible_or_missing");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("04 | respects a structured 429 without immediate retry", async () => {
    mocks.fetch.mockImplementation(async () => rateLimit());
    const before = Date.now();
    const result = await sendTelegramConfirmationRequest(TOKEN, BODY, fetchMock);
    expect(result.kind).toBe("confirmed_rejection");
    if (result.kind === "confirmed_rejection") expect(result.retryAt.getTime()).toBeGreaterThanOrEqual(before + 120_000);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
  it("05 | records confirmed rate limit in registry", async () => {
    mocks.fetch.mockImplementation(async () => rateLimit());
    mocks.finish.mockResolvedValue(state("retryable"));
    expect(await deliverConfirmationOnce(KEY, TOKEN, BODY, fetchMock)).toBe("retryable");
    expect(mocks.finish).toHaveBeenCalledWith(CLAIM, { kind: "confirmed_rejection", retryAt: expect.any(Date) });
  });
  it.each([
    [500, { ok: false, error_code: 500 }],
    [429, { ok: false, error_code: 429 }],
    [200, { ok: true }],
    [403, { ok: false, error_code: 403 }],
  ] as const)("06 | quarantines untrusted or non-retryable response %s", async (status, data) => {
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify(data), { status }));
    expect(await sendTelegramConfirmationRequest(TOKEN, BODY, fetchMock)).toEqual({ kind: "unknown" });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
  it("07 | network exception is sanitized and quarantined", async () => {
    mocks.fetch.mockRejectedValue(new Error("private mock token in URL"));
    mocks.finish.mockResolvedValue(state("review_required"));
    expect(await deliverConfirmationOnce(KEY, TOKEN, BODY, fetchMock)).toBe("review_required");
    expect(mocks.finish).toHaveBeenCalledWith(CLAIM, { kind: "unknown" });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
  it("08 | invalid JSON cannot authorize a resend", async () => {
    mocks.fetch.mockResolvedValue(new Response("not-json", { status: 200 }));
    expect(await sendTelegramConfirmationRequest(TOKEN, BODY, fetchMock)).toEqual({ kind: "unknown" });
  });
  it("09 | persistence failure after send does not finalize twice", async () => {
    mocks.finish.mockRejectedValue(new Error("mock DB failure"));
    await expect(deliverConfirmationOnce(KEY, TOKEN, BODY, fetchMock)).rejects.toThrow("mock DB failure");
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.finish).toHaveBeenCalledTimes(1);
  });
  it("10 | lost ownership after send is not success", async () => {
    mocks.finish.mockResolvedValue(null);
    await expect(deliverConfirmationOnce(KEY, TOKEN, BODY, fetchMock)).rejects.toThrow("NOTIFICATION_OWNERSHIP_LOST");
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.finish).toHaveBeenCalledTimes(1);
  });
  it("11 | registry unavailable prevents sending", async () => {
    mocks.claim.mockRejectedValue(new Error("mock DB failure"));
    await expect(deliverConfirmationOnce(KEY, TOKEN, BODY, fetchMock)).rejects.toThrow("mock DB failure");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("12 | empty message is rejected before reserving", async () => {
    await expect(deliverConfirmationOnce(KEY, TOKEN, { ...BODY, text: "" }, fetchMock)).rejects.toThrow("INVALID_CONFIRMATION_MESSAGE");
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
