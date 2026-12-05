import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";

// Explicit list: never send arbitrary messages from the system log.
export const CRITICAL_ALERT_EVENTS = [
  "LOCK_REVIEW_REQUIRED", "LOCK_ORPHANED", "LOCK_OWNER_MISMATCH", "LOCK_STALE_HELD",
  "JOB_INVALID_CLAIM", "TELEGRAM_DELIVERY_REVIEW", "TELEGRAM_STALE_SENDING",
  "NOVA_POSHTA_KEY_REJECTED", "LOG_EXPORT_REVIEW_REQUIRED",
] as const;
export type CriticalAlertEvent = typeof CRITICAL_ALERT_EVENTS[number];
export const MAX_ADMIN_ALERT_ATTEMPTS = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCOPE = /^[A-Za-z0-9_-]{0,128}$/;
export type AdminAlertClaim = {
  event: CriticalAlertEvent; schoolScope: string; incidentId: string;
  claimToken: string; attemptCount: number; firstLogId: string;
};
export type AdminAlertOutcome = { kind: "sent" } | { kind: "unknown" } | { kind: "rate_limited"; retryAt: Date };
export type AdminAlertState = { status: "sent" | "review_required" | "retryable"; attemptCount: number; nextAttemptAt: Date | null };
function validClaim(c: AdminAlertClaim) {
  return CRITICAL_ALERT_EVENTS.includes(c.event) && SCOPE.test(c.schoolScope) && UUID.test(c.incidentId) &&
    UUID.test(c.claimToken) && UUID.test(c.firstLogId) && Number.isInteger(c.attemptCount) && c.attemptCount >= 1 && c.attemptCount <= MAX_ADMIN_ALERT_ATTEMPTS;
}

/** Reserve a critical event from the persistent log. A resolved incident may be reopened only by a later observation. */
export async function claimAdminAlert(logId: string): Promise<AdminAlertClaim | null> {
  if (typeof logId !== "string" || !UUID.test(logId)) throw new Error("INVALID_ADMIN_ALERT_LOG_ID");
  const incidentId = randomUUID();
  const claimToken = randomUUID();
  const rows = await prisma.$queryRaw<AdminAlertClaim[]>`
    INSERT INTO public."AdminAlertIncident" AS a (
      "event", "schoolScope", "incidentId", "firstLogId", "firstObservedAt", "status",
      "claimToken", "attemptCount", "createdAt", "updatedAt"
    )
    SELECT l.event, COALESCE(l."schoolId", ''), ${incidentId}, l.id, l."createdAt", 'sending',
      ${claimToken}, 1, clock_timestamp(), clock_timestamp()
    FROM public."SystemLog" l
    WHERE l.id = ${logId} AND l.level = 'critical'
      AND l.event IN (SELECT jsonb_array_elements_text(${JSON.stringify(CRITICAL_ALERT_EVENTS)}::jsonb))
      AND (l."schoolId" IS NULL OR l."schoolId" ~ '^[A-Za-z0-9_-]{1,128}$')
    ON CONFLICT ("event", "schoolScope") DO UPDATE SET
      "incidentId" = CASE WHEN a.status = 'resolved' THEN EXCLUDED."incidentId" ELSE a."incidentId" END,
      "firstLogId" = CASE WHEN a.status = 'resolved' THEN EXCLUDED."firstLogId" ELSE a."firstLogId" END,
      "firstObservedAt" = CASE WHEN a.status = 'resolved' THEN EXCLUDED."firstObservedAt" ELSE a."firstObservedAt" END,
      status = 'sending', "claimToken" = EXCLUDED."claimToken",
      "attemptCount" = CASE WHEN a.status = 'resolved' THEN 1 ELSE a."attemptCount" + 1 END,
      "nextAttemptAt" = NULL, "sentAt" = NULL, "resolvedAt" = NULL, "updatedAt" = clock_timestamp()
    WHERE (a.status = 'retryable' AND a."attemptCount" < ${MAX_ADMIN_ALERT_ATTEMPTS}
          AND a."nextAttemptAt" <= clock_timestamp())
       OR (a.status = 'resolved' AND EXCLUDED."firstObservedAt" > a."resolvedAt")
    RETURNING a.event, a."schoolScope", a."incidentId", a."claimToken", a."attemptCount", a."firstLogId"
  `;
  if (!rows.length) return null;
  const row = rows[0];
  if (rows.length !== 1 || !validClaim(row) || row.claimToken !== claimToken) throw new Error("INVALID_ADMIN_ALERT_CLAIM");
  return row;
}

/** Only a confirmed structured rate-limit rejection allows retry. No lease expiry. */
export async function finishAdminAlert(claim: AdminAlertClaim, outcome: AdminAlertOutcome): Promise<AdminAlertState | null> {
  if (!validClaim(claim) || !["sent", "unknown", "rate_limited"].includes(outcome.kind)) throw new Error("INVALID_ADMIN_ALERT_FINISH");
  const retryAt = outcome.kind === "rate_limited" ? outcome.retryAt : null;
  if (outcome.kind === "rate_limited" && (!(retryAt instanceof Date) || !Number.isFinite(retryAt.getTime()) || retryAt.getTime() <= Date.now())) throw new Error("INVALID_ADMIN_ALERT_RETRY");
  const status = outcome.kind === "sent" ? "sent" : outcome.kind === "rate_limited" && claim.attemptCount < MAX_ADMIN_ALERT_ATTEMPTS ? "retryable" : "review_required";
  const nextAttemptAt = status === "retryable" ? retryAt : null;
  const rows = await prisma.$queryRaw<AdminAlertState[]>`
    UPDATE public."AdminAlertIncident" AS a SET status = ${status}, "claimToken" = NULL,
      "nextAttemptAt" = ${nextAttemptAt?.toISOString() ?? null}::timestamptz,
      "sentAt" = CASE WHEN ${status}::text = 'sent' THEN clock_timestamp() ELSE NULL END,
      "updatedAt" = clock_timestamp()
    WHERE a.event = ${claim.event} AND a."schoolScope" = ${claim.schoolScope}
      AND a."incidentId" = ${claim.incidentId} AND a."claimToken" = ${claim.claimToken}
      AND a."attemptCount" = ${claim.attemptCount} AND a.status = 'sending'
    RETURNING a.status, a."attemptCount", a."nextAttemptAt" AT TIME ZONE 'UTC' AS "nextAttemptAt"
  `;
  if (!rows.length) return null;
  if (rows.length !== 1 || rows[0].status !== status || rows[0].attemptCount !== claim.attemptCount ||
      (nextAttemptAt ? !(rows[0].nextAttemptAt instanceof Date) || rows[0].nextAttemptAt.getTime() !== nextAttemptAt.getTime() : rows[0].nextAttemptAt !== null)) throw new Error("INVALID_ADMIN_ALERT_STATE");
  return rows[0];
}

/** Explicit verified closure only. Never close sending/unknown/retryable automatically.
 * No route or Cron calls this function until controlled recovery is implemented.
 */
export async function resolveSentAdminAlert(key: Pick<AdminAlertClaim, "event" | "schoolScope" | "incidentId">): Promise<boolean> {
  if (!CRITICAL_ALERT_EVENTS.includes(key.event) || !SCOPE.test(key.schoolScope) || !UUID.test(key.incidentId)) throw new Error("INVALID_ADMIN_ALERT_RESOLUTION");
  const result = await prisma.adminAlertIncident.updateMany({
    where: { event: key.event, schoolScope: key.schoolScope, incidentId: key.incidentId, status: "sent" },
    data: { status: "resolved", resolvedAt: new Date() },
  });
  if (result.count > 1) throw new Error("INVALID_ADMIN_ALERT_RESOLUTION_COUNT");
  return result.count === 1;
}
