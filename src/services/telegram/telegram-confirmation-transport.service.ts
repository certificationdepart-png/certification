import {
  claimConfirmationDelivery,
  finishConfirmationDelivery,
  readConfirmationDelivery,
  type DeliveryKey,
  type DeliveryOutcome,
} from "@/services/notification-delivery.service";

export type ConfirmationMessageBody = {
  chat_id: string | number;
  text: string;
  [key: string]: unknown;
};

export type ConfirmationSendResult =
  | "sent" | "already_sent" | "sending" | "retryable"
  | "review_required" | "not_eligible_or_missing";

const REQUEST_TIMEOUT_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** A single POST. Never retry an ambiguous delivery or expose its raw error. */
export async function sendTelegramConfirmationRequest(
  botToken: string,
  body: ConfirmationMessageBody,
  fetchImpl: typeof fetch = fetch,
): Promise<DeliveryOutcome> {
  try {
    const response = await fetchImpl(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    const data: unknown = await response.json();
    if (!isRecord(data)) return { kind: "unknown" };
    if (response.ok && data.ok === true && isRecord(data.result) &&
        typeof data.result.message_id === "number" &&
        Number.isSafeInteger(data.result.message_id)) {
      return { kind: "sent" };
    }
    // Only a consistent, structured rate-limit rejection is retried here.
    if (response.status === 429 && data.ok === false && data.error_code === 429) {
      const seconds = isRecord(data.parameters) ? data.parameters.retry_after : undefined;
      if (typeof seconds === "number" && Number.isSafeInteger(seconds) &&
          seconds >= 0 && seconds <= 1_000_000_000) {
        return { kind: "confirmed_rejection", retryAt: new Date(Date.now() + Math.max(60, seconds) * 1000) };
      }
    }
    return { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
  }
}

/** Reserve before sending; persist the result before any optional history write. */
export async function deliverConfirmationOnce(
  key: DeliveryKey,
  botToken: string,
  body: ConfirmationMessageBody,
  fetchImpl: typeof fetch = fetch,
): Promise<ConfirmationSendResult> {
  if (!botToken.trim() || !String(body.chat_id).trim() || !body.text.trim()) {
    throw new Error("INVALID_CONFIRMATION_MESSAGE");
  }
  const claim = await claimConfirmationDelivery(key);
  if (!claim) {
    const state = await readConfirmationDelivery(key);
    if (!state) return "not_eligible_or_missing";
    return state.status === "sent" ? "already_sent" : state.status;
  }
  const outcome = await sendTelegramConfirmationRequest(botToken, body, fetchImpl);
  // Outside the transport catch: a DB failure cannot become a resend authorization.
  const state = await finishConfirmationDelivery(claim, outcome);
  if (!state) throw new Error("NOTIFICATION_OWNERSHIP_LOST");
  return state.status;
}
