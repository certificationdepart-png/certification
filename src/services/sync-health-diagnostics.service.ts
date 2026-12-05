import { prisma } from "@/lib/db";
import { STALE_SYNC_CLAIM_MINUTES } from "@/services/sync-job-recovery.service";

const SAMPLE_LIMIT = 5;
const ISSUE_SEVERITY = {
  LOCK_REVIEW_REQUIRED: "critical",
  LOCK_ORPHANED: "critical",
  LOCK_OWNER_MISMATCH: "critical",
  LOCK_STALE_HELD: "critical",
  JOB_LEGACY_PROCESSING: "warning",
  JOB_INVALID_CLAIM: "critical",
  JOB_STALE_UNLOCKED: "warning",
} as const;

type IssueCode = keyof typeof ISSUE_SEVERITY;
type RawIssueGroup = {
  code: string;
  schoolId: string | null;
  count: number;
  oldestAt: Date;
  sampleJobIds: string[];
};

export type SyncHealthIssue = {
  code: IssueCode;
  severity: "critical" | "warning";
  schoolId: string | null;
  count: number;
  oldestAt: string;
  sampleJobIds: string[];
};

/**
 * Snapshot only: no recovery, no release, no external calls.
 * One category per lock/job. A recently completed job can still hold a
 * lock briefly while its worker releases it, so held-lock ownership
 * mismatch is reported only after the stale threshold.
 * Counts are complete; example job IDs are capped per school/category.
 */
export async function inspectSyncHealth(): Promise<SyncHealthIssue[]> {
  const rows = await prisma.$queryRaw<RawIssueGroup[]>`
    WITH settings AS (
      SELECT clock_timestamp() AS observed_at,
             make_interval(mins => ${STALE_SYNC_CLAIM_MINUTES}::integer) AS stale_after
    ), lock_issues AS (
      SELECT
        CASE
          WHEN l."state" = 'review_required' THEN 'LOCK_REVIEW_REQUIRED'
          WHEN j."id" IS NULL THEN 'LOCK_ORPHANED'
          WHEN l."acquiredAt" > t.observed_at - t.stale_after THEN NULL
          WHEN j."status" IS DISTINCT FROM 'processing'
            OR j."claimToken" IS DISTINCT FROM l."claimToken"
            OR j."claimedVersion" IS NULL
            OR j."activeKey" IS DISTINCT FROM j."applicationId"
            OR s."googleSheetId" IS DISTINCT FROM l."spreadsheetId"
            THEN 'LOCK_OWNER_MISMATCH'
          ELSE 'LOCK_STALE_HELD'
        END AS code,
        j."schoolId" AS "schoolId",
        l."jobId" AS "jobId",
        l."acquiredAt" AS occurred_at
      FROM public."SpreadsheetSyncLock" AS l
      LEFT JOIN public."SyncJob" AS j ON j."id" = l."jobId"
      LEFT JOIN public."School" AS s ON s."id" = j."schoolId"
      CROSS JOIN settings AS t
    ), job_issues AS (
      SELECT
        CASE
          WHEN j."claimToken" IS NULL AND j."claimedVersion" IS NULL
            THEN 'JOB_LEGACY_PROCESSING'
          WHEN j."claimToken" IS NULL OR j."claimedVersion" IS NULL
            OR j."processingStartedAt" IS NULL
            OR j."activeKey" IS DISTINCT FROM j."applicationId"
            THEN 'JOB_INVALID_CLAIM'
          WHEN (j."processingStartedAt" AT TIME ZONE 'UTC')
            <= t.observed_at - t.stale_after THEN 'JOB_STALE_UNLOCKED'
          ELSE NULL
        END AS code,
        j."schoolId",
        j."id" AS "jobId",
        COALESCE(j."processingStartedAt", j."updatedAt", j."createdAt")
          AT TIME ZONE 'UTC' AS occurred_at
      FROM public."SyncJob" AS j
      CROSS JOIN settings AS t
      WHERE j."status" = 'processing'
        AND NOT EXISTS (
          SELECT 1 FROM public."SpreadsheetSyncLock" AS l
          WHERE l."jobId" = j."id"
        )
    ), issues AS (
      SELECT * FROM lock_issues WHERE code IS NOT NULL
      UNION ALL
      SELECT * FROM job_issues WHERE code IS NOT NULL
    ), ranked AS (
      SELECT *, row_number() OVER (
        PARTITION BY code, "schoolId" ORDER BY occurred_at, "jobId"
      ) AS sample_rank
      FROM issues
    )
    SELECT code, "schoolId", count(*)::integer AS count,
      min(occurred_at) AS "oldestAt",
      array_agg("jobId" ORDER BY sample_rank)
        FILTER (WHERE sample_rank <= ${SAMPLE_LIMIT}::integer) AS "sampleJobIds"
    FROM ranked
    GROUP BY code, "schoolId"
    ORDER BY code, "schoolId" NULLS FIRST
  `;

  const seen = new Set<string>();
  return rows.map((row) => {
    if (!Object.prototype.hasOwnProperty.call(ISSUE_SEVERITY, row.code) ||
        (row.schoolId !== null && (typeof row.schoolId !== "string" || !row.schoolId)) ||
        !Number.isSafeInteger(row.count) || row.count < 1 ||
        !(row.oldestAt instanceof Date) || !Number.isFinite(row.oldestAt.getTime()) ||
        !Array.isArray(row.sampleJobIds) ||
        row.sampleJobIds.length !== Math.min(row.count, SAMPLE_LIMIT) ||
        row.sampleJobIds.some((id) => typeof id !== "string" || !id) ||
        new Set(row.sampleJobIds).size !== row.sampleJobIds.length) {
      throw new Error("Invalid sync health diagnostic result");
    }
    const key = JSON.stringify([row.code, row.schoolId]);
    if (seen.has(key)) throw new Error("Duplicate sync health diagnostic group");
    seen.add(key);
    const code = row.code as IssueCode;
    // Explicit projection: never spread database rows into logs.
    return {
      code,
      severity: ISSUE_SEVERITY[code],
      schoolId: row.schoolId,
      count: row.count,
      oldestAt: row.oldestAt.toISOString(),
      sampleJobIds: [...row.sampleJobIds],
    };
  });
}
