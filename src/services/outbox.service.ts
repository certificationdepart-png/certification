import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { observability } from "@/lib/observability";
import { enqueueSyncJob } from "@/services/google-sheets-sync.service";
import { QueueAttemptRecordedError, QueueJobDeferredError } from "@/services/sync-queue-errors";
import { ConfirmationDeliveryDeferredError, ConfirmationDeliveryReviewError } from "@/services/telegram/confirmation-delivery-errors";
import { sendConfirmationNotifications } from "@/services/telegram/telegram-notification.service";
import { REJECTION_EVENT_TYPE, processClaimedRejectionNotification } from "@/services/telegram/rejection-delivery.service";

const MAX_OUTBOX_ATTEMPTS = 5;
const outboxEvent = prisma.outboxEvent;

type ApplicationStatusChangedPayload = {
  applicationId: string;
  schoolId: string;
  newStatus: string;
  syncJobId?: string;
};

type DelayedCertFollowupPayload = {
  applicationId: string;
  schoolId: string;
  courseId: string;
  messageText: string;
  chatId: string;
};

function isMissingOutboxTable(error: unknown) {
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes("TableDoesNotExist") ||
    error.message.includes('OutboxEvent') ||
    error.message.includes('outboxEvent')
  );
}

/** Only schedules NEW events after the explicitly configured activation timestamp. */
export async function enqueueDelayedCertFollowup(payload: DelayedCertFollowupPayload, delayDays: number) {
  const activation = process.env.DELAYED_FOLLOWUPS_START_AT;
  if (process.env.DELAYED_FOLLOWUPS_ENABLED !== "true" || !activation || Date.now() < Date.parse(activation)) return;
  if (!Number.isInteger(delayDays) || delayDays < 1 || delayDays > 365) {
    throw new Error("Invalid delayed follow-up days");
  }
  // Deterministic ID enforces one follow-up per application and course without a schema migration.
  const eventId = `followup:${payload.applicationId}:${payload.courseId}`;
  try {
    await outboxEvent.create({
      data: {
        id: eventId,
        schoolId: payload.schoolId,
        applicationId: payload.applicationId,
        eventType: "delayed_certificate_followup",
        payload,
        status: "pending",
        nextAttemptAt: new Date(Date.now() + delayDays * 86_400_000),
      },
    });
  } catch (error) {
    // A second click on Confirm cannot schedule the same follow-up twice.
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") return;
    throw error;
  }
}

export async function enqueueApplicationStatusChangedEvent(payload: ApplicationStatusChangedPayload) {
  try {
    await outboxEvent.create({
      data: {
        schoolId: payload.schoolId,
        applicationId: payload.applicationId,
        eventType: "application.status_changed",
        payload,
        status: "pending",
      },
    });
  } catch (error) {
    // In dev/prod rollout, the code might deploy before migrations. Avoid hard-failing.
    if (!isMissingOutboxTable(error)) throw error;

    if (!payload.syncJobId) {
      await enqueueSyncJob(
        payload.schoolId,
        payload.applicationId,
      );
    }
    if (payload.newStatus === "approved") {
      await sendConfirmationNotifications(payload.applicationId);
    }
  }
}

async function claimPendingOutboxEvent() {
  const event = await outboxEvent.findFirst({
    where: {
      status: "pending",
      eventType: { in: ["application.status_changed", REJECTION_EVENT_TYPE] },
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }],
    },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  if (!event) return null;

  const claimed = await outboxEvent.updateMany({
    where: {
      id: event.id, status: "pending",
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }],
    },
    data: { status: "processing" },
  });
  if (claimed.count === 0) return null;

  return outboxEvent.findUnique({
    where: { id: event.id },
  });
}

async function processApplicationStatusChanged(eventId: string, payload: ApplicationStatusChangedPayload) {
  // Legacy events still use the original fallback.
  // New events already have their own durable sync job.
  if (!payload.syncJobId) {
    const syncJobId = await enqueueSyncJob(
      payload.schoolId,
      payload.applicationId,
    );
    // Persist the reference before notification retries, avoiding repeated enqueues.
    await outboxEvent.update({ where: { id: eventId }, data: { payload: { ...payload, syncJobId } } });
  }

  if (payload.newStatus === "approved") {
    await sendConfirmationNotifications(payload.applicationId);
  }

  await outboxEvent.update({
    where: { id: eventId },
    data: {
      status: "completed",
      processedAt: new Date(),
      lastError: null,
    },
  });
  observability.increment("outbox.processed.total");
}

async function markOutboxFailure(eventId: string, attempt: number, message: string) {
  const shouldFail = attempt >= MAX_OUTBOX_ATTEMPTS;
  await outboxEvent.update({
    where: { id: eventId },
    data: {
      attemptCount: attempt,
      status: shouldFail ? "failed" : "pending",
      lastError: message,
      nextAttemptAt: shouldFail ? null : new Date(Date.now() + attempt * 30_000),
    },
  });
  if (shouldFail) {
    observability.increment("outbox.failed.total");
  }
}

export async function processOneOutboxEvent(): Promise<boolean> {
  let event;
  try {
    event = await claimPendingOutboxEvent();
  } catch (error) {
    if (isMissingOutboxTable(error)) return false;
    throw error;
  }
  if (!event) {
    return false;
  }

  // Rejection events have their own single-shot completion protocol.
  // A persistence error must not be handled by the generic retry path.
  if (event.eventType === REJECTION_EVENT_TYPE) {
    return processClaimedRejectionNotification(event);
  }

  const attempt = event.attemptCount + 1;
  try {
    if (event.eventType === "application.status_changed") {
      await processApplicationStatusChanged(event.id, event.payload as ApplicationStatusChangedPayload);
      return true;
    }

    await outboxEvent.update({
      where: { id: event.id },
      data: {
        status: "failed",
        lastError: `Unsupported event type: ${event.eventType}`,
        attemptCount: attempt,
      },
    });
    return false;
  } catch (error) {
    if (error instanceof ConfirmationDeliveryDeferredError) {
      await outboxEvent.update({ where: { id: event.id }, data: {
        status: "pending", nextAttemptAt: error.retryAt, lastError: error.message,
      } });
      throw new QueueJobDeferredError(error.message);
    }
    if (error instanceof ConfirmationDeliveryReviewError) {
      await outboxEvent.update({ where: { id: event.id }, data: {
        status: "failed", nextAttemptAt: null, lastError: error.message,
      } });
      logger.warn("Confirmation delivery requires review", { eventId: event.id });
      observability.increment("outbox.failed.total");
      throw new QueueAttemptRecordedError(error);
    }
    const message = error instanceof Error ? error.message : String(error);
    logger.error("Failed to process outbox event", { eventId: event.id, message });
    await markOutboxFailure(event.id, attempt, message);
    throw new QueueAttemptRecordedError(error);
  }
}
