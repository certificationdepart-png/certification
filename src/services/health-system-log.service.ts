import { prisma } from "@/lib/db";
import { inspectSyncHealth } from "@/services/sync-health-diagnostics.service";
import { recoverStaleUnlockedSyncJobs } from "@/services/sync-job-recovery.service";
import { createSystemLogRunId, tryWriteSystemLog, type SystemLogInput } from "@/services/system-log.service";

export const STALE_NOTIFICATION_MINUTES = 15;
const NOTIFICATION_CODES = ["TELEGRAM_DELIVERY_REVIEW", "TELEGRAM_STALE_SENDING", "TELEGRAM_DELIVERY_FAILED"] as const;
type NotificationCode = typeof NOTIFICATION_CODES[number];
type NotificationIssue = { code: NotificationCode; schoolId: string; count: number };

/** Read-only counts; no customer data, payloads, message bodies or tokens. */
export async function inspectNotificationHealth(): Promise<NotificationIssue[]> {
  const rows = await prisma.$queryRaw<NotificationIssue[]>`
    WITH settings AS (
      SELECT (clock_timestamp() AT TIME ZONE 'UTC')
        - make_interval(mins => ${STALE_NOTIFICATION_MINUTES}::integer) AS stale_before
    ), issues AS (
      SELECT CASE WHEN d."status" = 'review_required' THEN 'TELEGRAM_DELIVERY_REVIEW'
                  ELSE 'TELEGRAM_STALE_SENDING' END AS code, d."schoolId"
      FROM public."NotificationDelivery" d CROSS JOIN settings t
      WHERE d."status" = 'review_required'
         OR (d."status" = 'sending' AND d."updatedAt" <= t.stale_before)
      UNION ALL
      SELECT CASE WHEN e."status" = 'needs_review' THEN 'TELEGRAM_DELIVERY_REVIEW'
                  WHEN e."status" = 'failed' THEN 'TELEGRAM_DELIVERY_FAILED'
                  ELSE 'TELEGRAM_STALE_SENDING' END AS code, e."schoolId"
      FROM public."OutboxEvent" e CROSS JOIN settings t
      WHERE e."eventType" IN ('application.rejection_notification', 'delayed_certificate_followup')
        AND (e."status" IN ('needs_review', 'failed')
          OR (e."status" = 'processing' AND e."updatedAt" <= t.stale_before))
    )
    SELECT code, "schoolId", count(*)::integer AS count
    FROM issues GROUP BY code, "schoolId" ORDER BY code, "schoolId"
  `;
  const seen = new Set<string>();
  return rows.map(row => {
    if (!NOTIFICATION_CODES.includes(row.code) || typeof row.schoolId !== "string" || !row.schoolId ||
        !Number.isInteger(row.count) || row.count < 1 || row.count > 2_147_483_647) {
      throw new Error("INVALID_NOTIFICATION_HEALTH_RESULT");
    }
    const key = JSON.stringify([row.code, row.schoolId]);
    if (seen.has(key)) throw new Error("DUPLICATE_NOTIFICATION_HEALTH_GROUP");
    seen.add(key);
    return { code: row.code, schoolId: row.schoolId, count: row.count };
  });
}

async function record(input: SystemLogInput): Promise<boolean> {
  try { return await tryWriteSystemLog(input); }
  catch { console.error("CERTIFICATION_HEALTH_LOG_FAILED"); return false; }
}

/** Explicit maintenance entry point. No recovery or external API calls. */
export async function logSystemHealth(runId = createSystemLogRunId()) {
  const result = { runId, syncInspectionOk: false, notificationInspectionOk: false,
    syncIssueCount: 0, notificationIssueCount: 0, logged: 0, logFailures: 0 };
  const emit = async (input: SystemLogInput) => {
    if (await record(input)) result.logged++; else result.logFailures++;
  };
  try {
    const issues = await inspectSyncHealth();
    result.syncInspectionOk = true;
    for (const issue of issues) {
      result.syncIssueCount += issue.count;
      await emit({ runId, event: issue.code, schoolId: issue.schoolId, count: issue.count });
    }
  } catch {
    await emit({ runId, event: "QUEUE_INFRASTRUCTURE_ERROR", errorCode: "UNEXPECTED_ERROR" });
  }
  // An unavailable sync snapshot must not suppress independent Telegram diagnostics.
  try {
    const issues = await inspectNotificationHealth();
    result.notificationInspectionOk = true;
    for (const issue of issues) {
      result.notificationIssueCount += issue.count;
      await emit({ runId, event: issue.code, schoolId: issue.schoolId, count: issue.count });
    }
  } catch {
    await emit({ runId, event: "QUEUE_INFRASTRUCTURE_ERROR", errorCode: "UNEXPECTED_ERROR" });
  }
  return result;
}

/** Explicit opt-in recovery; caller must verify rollout and PostgreSQL safety first. */
export async function recoverAndLogUnlockedJobs(runId = createSystemLogRunId()) {
  // Let a failed recovery propagate. Never claim a failed transaction recovered jobs.
  const recovered = await recoverStaleUnlockedSyncJobs();
  const counts = new Map<string, number>();
  for (const job of recovered) counts.set(job.schoolId, (counts.get(job.schoolId) ?? 0) + 1);
  let logFailures = 0;
  for (const [schoolId, count] of counts) {
    if (!await record({ runId, event: "SYNC_JOB_RECOVERED", schoolId, count })) logFailures++;
  }
  return { runId, recovered: recovered.length, logFailures };
}
