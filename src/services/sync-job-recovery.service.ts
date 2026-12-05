import { prisma } from "@/lib/db";

export const STALE_SYNC_CLAIM_MINUTES = 15;
export const MAX_STALE_SYNC_RECOVERY_JOBS = 20;

type LockedCandidate = {
  id: string;
  schoolId: string;
  claimToken: string;
};

export type RecoveredSyncJob = {
  id: string;
  schoolId: string;
};

/**
 * Recover only tokenized, stale claims with no persistent spreadsheet lock.
 * Do not invoke until all writers use the spreadsheet lock protocol.
 * The first statement locks candidate jobs. The second statement observes a
 * fresh READ COMMITTED snapshot, after those job locks have been acquired.
 * Spreadsheet lock acquisition also takes FOR UPDATE on the same job row.
 * No external I/O, lock deletion or legacy-job recovery occurs here.
 */
export async function recoverStaleUnlockedSyncJobs(
  maxJobs = MAX_STALE_SYNC_RECOVERY_JOBS,
): Promise<RecoveredSyncJob[]> {
  if (!Number.isSafeInteger(maxJobs) || maxJobs < 1 || maxJobs > MAX_STALE_SYNC_RECOVERY_JOBS) {
    throw new Error("Invalid sync recovery batch limit");
  }

  return prisma.$transaction(async (tx) => {
    const candidates = await tx.$queryRaw<LockedCandidate[]>`
      SELECT j."id", j."schoolId", j."claimToken"
      FROM public."SyncJob" AS j
      WHERE j."status" = 'processing'
        AND j."activeKey" = j."applicationId"
        AND j."claimToken" IS NOT NULL
        AND j."claimedVersion" IS NOT NULL
        AND j."processingStartedAt" IS NOT NULL
        AND j."processingStartedAt" <=
          (clock_timestamp() AT TIME ZONE 'UTC')
          - make_interval(mins => ${STALE_SYNC_CLAIM_MINUTES}::integer)
        AND NOT EXISTS (
          SELECT 1 FROM public."SpreadsheetSyncLock" AS l
          WHERE l."jobId" = j."id"
        )
      ORDER BY j."processingStartedAt", j."id"
      LIMIT ${maxJobs}::integer
      FOR UPDATE OF j SKIP LOCKED
    `;

    if (candidates.length === 0) return [];

    const ids = new Map<string, string>();
    for (const c of candidates) {
      if (!c.id || !c.schoolId || !c.claimToken || ids.has(c.id)) {
        throw new Error("Invalid sync recovery candidates");
      }
      ids.set(c.id, c.schoolId);
    }
    if (candidates.length > maxJobs) throw new Error("Invalid sync recovery candidate count");

    // IMPORTANT: separate SQL statement under READ COMMITTED.
    // A lock inserted while the first statement was taking its snapshot
    // must be visible here. Never merge these statements into one CTE.
    const recovered = await tx.$queryRaw<RecoveredSyncJob[]>`
      WITH candidates AS (
        SELECT c.id, c."schoolId", c."claimToken"
        FROM jsonb_to_recordset(${JSON.stringify(candidates)}::jsonb)
          AS c(id text, "schoolId" text, "claimToken" text)
      )
      UPDATE public."SyncJob" AS j
      SET "status" = 'pending',
          "claimToken" = NULL,
          "claimedVersion" = NULL,
          "processingStartedAt" = NULL,
          "completedAt" = NULL,
          "nextAttemptAt" = GREATEST(j."nextAttemptAt", clock_timestamp() AT TIME ZONE 'UTC'),
          "lastError" = 'SYNC_STALE_CLAIM_RECOVERED',
          "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
      FROM candidates AS c
      WHERE j."id" = c.id
        AND j."schoolId" = c."schoolId"
        AND j."claimToken" = c."claimToken"
        AND j."status" = 'processing'
        AND j."activeKey" = j."applicationId"
        AND j."claimedVersion" IS NOT NULL
        AND j."processingStartedAt" <=
          (clock_timestamp() AT TIME ZONE 'UTC')
          - make_interval(mins => ${STALE_SYNC_CLAIM_MINUTES}::integer)
        AND NOT EXISTS (
          SELECT 1 FROM public."SpreadsheetSyncLock" AS l
          WHERE l."jobId" = j."id"
        )
      RETURNING j."id", j."schoolId"
    `;

    const seen = new Set<string>();
    for (const r of recovered) {
      if (!ids.has(r.id) || ids.get(r.id) !== r.schoolId || seen.has(r.id)) {
        throw new Error("Invalid sync recovery result");
      }
      seen.add(r.id);
    }
    return recovered;
  }, { isolationLevel: "ReadCommitted", maxWait: 5_000, timeout: 10_000 });
}
