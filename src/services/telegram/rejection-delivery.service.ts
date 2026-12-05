import { prisma } from "@/lib/db";
import { decryptSecret } from "@/lib/crypto";
import { logger } from "@/lib/logger";
import { QueueJobDeferredError } from "@/services/sync-queue-errors";
import { sendTelegramConfirmationRequest } from "@/services/telegram/telegram-confirmation-transport.service";

export const REJECTION_EVENT_TYPE = "application.rejection_notification";
export const MAX_REJECTION_ATTEMPTS = 5;

type RejectionPayload = {
  applicationId: string;
  schoolId: string;
  historyId: string;
  rejectionReasonId: string;
  messageText: string;
};

type ClaimedRejectionEvent = {
  id: string;
  schoolId: string;
  applicationId: string | null;
  eventType: string;
  status: string;
  payload: unknown;
  attemptCount: number;
};

export function rejectionEventId(historyId: string): string {
  return `rejection:${historyId}`;
}

/** Create this row in the same transaction as the status and history. */
export function buildRejectionEvent(payload: RejectionPayload) {
  return {
    id: rejectionEventId(payload.historyId),
    applicationId: payload.applicationId,
    schoolId: payload.schoolId,
    eventType: REJECTION_EVENT_TYPE,
    payload: { ...payload },
    status: "pending",
  };
}

function validPayload(value: unknown): value is RejectionPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  return ["applicationId", "schoolId", "historyId", "rejectionReasonId", "messageText"].every(
    k => typeof p[k] === "string" && (p[k] as string).trim().length > 0,
  );
}

async function settle(event: ClaimedRejectionEvent, status: "completed" | "cancelled" | "pending" | "needs_review", code: string | null, attemptCount: number, retryAt: Date | null = null) {
  const result = await prisma.outboxEvent.updateMany({
    where: { id: event.id, eventType: REJECTION_EVENT_TYPE, status: "processing", attemptCount: event.attemptCount },
    data: {
      status, attemptCount, lastError: code, nextAttemptAt: retryAt,
      processedAt: status === "completed" || status === "cancelled" ? new Date() : null,
    },
  });
  if (result.count !== 1) throw new Error("REJECTION_EVENT_OWNERSHIP_LOST");
}

/** No automatic reclaim of processing: a crashed sender may have sent. */
export async function processClaimedRejectionNotification(event: ClaimedRejectionEvent): Promise<boolean> {
  if (event.eventType !== REJECTION_EVENT_TYPE || event.status !== "processing") {
    throw new Error("REJECTION_EVENT_NOT_CLAIMED");
  }
  const p = event.payload;
  if (!validPayload(p) || event.id !== rejectionEventId(p.historyId) || event.schoolId !== p.schoolId || event.applicationId !== p.applicationId) {
    await settle(event, "needs_review", "REJECTION_INVALID_PAYLOAD", event.attemptCount);
    return true;
  }
  if (!Number.isInteger(event.attemptCount) || event.attemptCount < 0 || event.attemptCount >= MAX_REJECTION_ATTEMPTS || p.messageText.length > 4096) {
    await settle(event, "needs_review", "REJECTION_INVALID_OR_EXHAUSTED", event.attemptCount);
    return true;
  }
  const history = await prisma.applicationStatusHistory.findFirst({
    where: { id: p.historyId, applicationId: p.applicationId, toStatus: "rejected" },
    select: { id: true },
  });
  if (!history) {
    await settle(event, "needs_review", "REJECTION_HISTORY_MISSING", event.attemptCount);
    return true;
  }
  const application = await prisma.application.findFirst({
    where: { id: p.applicationId, schoolId: p.schoolId },
    select: { status: true, rejectionReasonId: true, chatId: true, school: { select: { telegramBotTokenEnc: true } } },
  });
  if (!application || application.status !== "rejected" || application.rejectionReasonId !== p.rejectionReasonId) {
    await settle(event, "cancelled", "REJECTION_NO_LONGER_CURRENT", event.attemptCount);
    return true;
  }
  const token = decryptSecret(application.school.telegramBotTokenEnc);
  if (!token.trim() || !application.chatId.trim()) {
    await settle(event, "needs_review", "REJECTION_INVALID_DESTINATION", event.attemptCount);
    return true;
  }
  const outcome = await sendTelegramConfirmationRequest(token, { chat_id: application.chatId, text: p.messageText });
  const attempt = event.attemptCount + 1;
  // Persist outcome once. Never turn a failed DB write into permission to resend.
  if (outcome.kind === "sent") {
    await settle(event, "completed", null, attempt);
    try {
      await prisma.outgoingMessageLog.create({ data: { schoolId: p.schoolId, chatId: application.chatId, text: p.messageText } });
    } catch {
      logger.warn("Rejection sent but outgoing-message log failed", { eventId: event.id });
    }
    return true;
  }
  if (outcome.kind === "confirmed_rejection" && attempt < MAX_REJECTION_ATTEMPTS) {
    await settle(event, "pending", "REJECTION_RATE_LIMITED", attempt, outcome.retryAt);
    throw new QueueJobDeferredError("REJECTION_RATE_LIMITED");
  }
  await settle(event, "needs_review", outcome.kind === "confirmed_rejection" ? "REJECTION_RETRY_LIMIT" : "REJECTION_OUTCOME_UNKNOWN", attempt);
  return true;
}

/** The immediate sender and Cron compete for the same durable event. */
export async function processRejectionNotificationById(eventId: string): Promise<boolean> {
  const claimed = await prisma.outboxEvent.updateMany({
    where: {
      id: eventId, eventType: REJECTION_EVENT_TYPE, status: "pending",
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }],
    },
    data: { status: "processing" },
  });
  if (claimed.count === 0) return false;
  if (claimed.count !== 1) throw new Error("REJECTION_EVENT_CLAIM_INVALID");
  const event = await prisma.outboxEvent.findUnique({ where: { id: eventId } });
  if (!event) throw new Error("REJECTION_EVENT_MISSING");
  return processClaimedRejectionNotification(event);
}
