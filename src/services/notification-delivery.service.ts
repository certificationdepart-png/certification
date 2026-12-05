import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";

export const MAX_NOTIFICATION_ATTEMPTS = 5;
export type ConfirmationKind = "after_confirmation" | "nova_poshta_warning";
export type DeliveryStatus = "sending" | "sent" | "retryable" | "review_required";
export type DeliveryKey = { schoolId: string; applicationId: string; kind: ConfirmationKind };
export type DeliveryClaim = DeliveryKey & { claimToken: string; attemptCount: number };
export type DeliveryOutcome =
  | { kind: "sent" }
  | { kind: "confirmed_rejection"; retryAt: Date }
  | { kind: "unknown" };

type DeliveryState = { status: DeliveryStatus; attemptCount: number; nextAttemptAt: Date | null };

function validateKey(key: DeliveryKey): void {
  if (!key.schoolId?.trim() || !key.applicationId?.trim() ||
      !["after_confirmation", "nova_poshta_warning"].includes(key.kind)) {
    throw new Error("INVALID_NOTIFICATION_KEY");
  }
}

/** Reserve one message. No automatic expiry: sending may mean already delivered. */
export async function claimConfirmationDelivery(key: DeliveryKey): Promise<DeliveryClaim | null> {
  validateKey(key);
  const token = randomUUID();
  const rows = await prisma.$queryRaw<DeliveryClaim[]>`
    INSERT INTO public."NotificationDelivery" AS d (
      "applicationId", "schoolId", "kind", "occurrenceKey", "status",
      "claimToken", "attemptCount", "createdAt", "updatedAt"
    )
    SELECT a."id", a."schoolId", ${key.kind}, 'initial', 'sending',
      ${token}, 1, clock_timestamp() AT TIME ZONE 'UTC', clock_timestamp() AT TIME ZONE 'UTC'
    FROM public."Application" AS a
    WHERE a."id" = ${key.applicationId}
      AND a."schoolId" = ${key.schoolId}
      AND a."status" = 'approved'
      AND a."confirmationNotifiedAt" IS NULL
      AND (${key.kind}::text <> 'nova_poshta_warning' OR a."deliveryMode" = 'ua')
    ON CONFLICT ("applicationId", "kind", "occurrenceKey") DO UPDATE
    SET "status" = 'sending', "claimToken" = EXCLUDED."claimToken",
        "attemptCount" = d."attemptCount" + 1, "nextAttemptAt" = NULL,
        "lastErrorCode" = NULL, "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
    WHERE d."schoolId" = EXCLUDED."schoolId"
      AND d."status" = 'retryable'
      AND d."attemptCount" < ${MAX_NOTIFICATION_ATTEMPTS}
      AND d."nextAttemptAt" <= (clock_timestamp() AT TIME ZONE 'UTC')
    RETURNING d."applicationId", d."schoolId", d."kind", d."claimToken", d."attemptCount"
  `;
  if (!rows.length) return null;
  const row = rows[0];
  if (rows.length !== 1 || row.applicationId !== key.applicationId || row.schoolId !== key.schoolId ||
      row.kind !== key.kind || row.claimToken !== token || !Number.isInteger(row.attemptCount) ||
      row.attemptCount < 1 || row.attemptCount > MAX_NOTIFICATION_ATTEMPTS) {
    throw new Error("INVALID_NOTIFICATION_CLAIM_RESPONSE");
  }
  return { ...key, claimToken: token, attemptCount: row.attemptCount };
}

/** Read state after a claim was declined. Never infer that null means sent. */
export async function readConfirmationDelivery(key: DeliveryKey): Promise<DeliveryState | null> {
  validateKey(key);
  const rows = await prisma.$queryRaw<DeliveryState[]>`
    SELECT "status", "attemptCount", "nextAttemptAt"
    FROM public."NotificationDelivery"
    WHERE "applicationId" = ${key.applicationId} AND "schoolId" = ${key.schoolId}
      AND "kind" = ${key.kind} AND "occurrenceKey" = 'initial'
  `;
  if (!rows.length) return null;
  if (rows.length !== 1) throw new Error("INVALID_NOTIFICATION_STATE");
  return validateState(rows[0]);
}

function validateState(row: DeliveryState): DeliveryState {
  if (!["sending", "sent", "retryable", "review_required"].includes(row.status) ||
      !Number.isInteger(row.attemptCount) || row.attemptCount < 1 || row.attemptCount > MAX_NOTIFICATION_ATTEMPTS ||
      (row.status === "retryable" ? !(row.nextAttemptAt instanceof Date && Number.isFinite(row.nextAttemptAt.getTime())) : row.nextAttemptAt !== null)) {
    throw new Error("INVALID_NOTIFICATION_STATE");
  }
  return { status: row.status, attemptCount: row.attemptCount, nextAttemptAt: row.nextAttemptAt };
}

/** Only a definitive Telegram rejection may schedule another send. Caller must classify it. */
export async function finishConfirmationDelivery(claim: DeliveryClaim, outcome: DeliveryOutcome): Promise<DeliveryState | null> {
  validateKey(claim);
  if (!claim.claimToken?.trim() || !Number.isInteger(claim.attemptCount) || claim.attemptCount < 1 || claim.attemptCount > MAX_NOTIFICATION_ATTEMPTS ||
      !["sent", "confirmed_rejection", "unknown"].includes(outcome.kind)) {
    throw new Error("INVALID_NOTIFICATION_FINISH");
  }
  const retryAt = outcome.kind === "confirmed_rejection" ? outcome.retryAt : null;
  if (outcome.kind === "confirmed_rejection" && (!(retryAt instanceof Date) || !Number.isFinite(retryAt.getTime()))) {
    throw new Error("INVALID_NOTIFICATION_RETRY_TIME");
  }
  const rows = await prisma.$queryRaw<DeliveryState[]>`
    WITH input AS (
      SELECT ${outcome.kind}::text AS outcome,
        ${retryAt?.toISOString() ?? null}::timestamptz AT TIME ZONE 'UTC' AS retry_at,
        ${MAX_NOTIFICATION_ATTEMPTS}::integer AS max_attempts
    )
    UPDATE public."NotificationDelivery" AS d SET
      "status" = CASE WHEN i.outcome = 'sent' THEN 'sent'
        WHEN i.outcome = 'confirmed_rejection' AND d."attemptCount" < i.max_attempts THEN 'retryable'
        ELSE 'review_required' END,
      "claimToken" = NULL,
      "sentAt" = CASE WHEN i.outcome = 'sent' THEN clock_timestamp() AT TIME ZONE 'UTC' ELSE NULL END,
      "nextAttemptAt" = CASE WHEN i.outcome = 'confirmed_rejection' AND d."attemptCount" < i.max_attempts THEN i.retry_at ELSE NULL END,
      "lastErrorCode" = CASE WHEN i.outcome = 'sent' THEN NULL
        WHEN i.outcome = 'unknown' THEN 'TELEGRAM_OUTCOME_UNKNOWN'
        WHEN d."attemptCount" >= i.max_attempts THEN 'TELEGRAM_RETRY_LIMIT'
        ELSE 'TELEGRAM_REJECTED' END,
      "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
    FROM input AS i
    WHERE d."applicationId" = ${claim.applicationId} AND d."schoolId" = ${claim.schoolId}
      AND d."kind" = ${claim.kind} AND d."occurrenceKey" = 'initial'
      AND d."status" = 'sending' AND d."claimToken" = ${claim.claimToken}
      AND d."attemptCount" = ${claim.attemptCount}
    RETURNING d."status", d."attemptCount", d."nextAttemptAt"
  `;
  if (!rows.length) return null;
  if (rows.length !== 1) throw new Error("INVALID_NOTIFICATION_STATE");
  const state = validateState(rows[0]);
  const expected = outcome.kind === "sent" ? "sent" : outcome.kind === "confirmed_rejection" && claim.attemptCount < MAX_NOTIFICATION_ATTEMPTS ? "retryable" : "review_required";
  if (state.status !== expected || state.attemptCount !== claim.attemptCount) throw new Error("INVALID_NOTIFICATION_STATE");
  return state;
}
