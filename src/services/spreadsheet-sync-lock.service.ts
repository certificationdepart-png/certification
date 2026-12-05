import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import type { ClaimedSyncJob } from "@/services/sync-job-lifecycle.service";

export type SpreadsheetLock = {
  spreadsheetId: string;
  jobId: string;
  claimToken: string;
  lockToken: string;
};

export type SpreadsheetLockResult =
  | { status: "acquired"; lock: SpreadsheetLock }
  | { status: "busy" | "not_eligible" };

const REVIEW_REASONS = [
  "write_outcome_unknown",
  "completion_persistence_failed",
  "ownership_lost",
  "manual_review",
] as const;

export type SpreadsheetLockReviewReason = typeof REVIEW_REASONS[number];

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validateLock(lock: SpreadsheetLock): void {
  if (![lock.spreadsheetId, lock.jobId, lock.claimToken, lock.lockToken].every(nonEmpty)) {
    throw new Error("Invalid spreadsheet lock handle");
  }
}

/**
 * Atomically reserve an entire spreadsheet for one claimed job.
 * No remote I/O inside a DB transaction. No timeout-based takeover.
 * Caller must use the exact reserved spreadsheet ID for all remote work.
 */
export async function acquireSpreadsheetLock(
  job: ClaimedSyncJob,
  spreadsheetId: string,
): Promise<SpreadsheetLockResult> {
  if (![spreadsheetId, job.id, job.schoolId, job.applicationId, job.claimToken].every(nonEmpty) ||
      !Number.isSafeInteger(job.claimedVersion) || job.claimedVersion < 1) {
    throw new Error("Invalid spreadsheet lock request");
  }

  const lock: SpreadsheetLock = {
    spreadsheetId,
    jobId: job.id,
    claimToken: job.claimToken,
    lockToken: randomUUID(),
  };

  const rows = await prisma.$queryRaw<Array<{ status: string }>>`
    WITH eligible AS MATERIALIZED (
      SELECT j."id"
      FROM public."SyncJob" AS j
      JOIN public."School" AS s ON s."id" = j."schoolId"
      WHERE j."id" = ${job.id}
        AND j."schoolId" = ${job.schoolId}
        AND j."applicationId" = ${job.applicationId}
        AND j."status" = 'processing'
        AND j."activeKey" = j."applicationId"
        AND j."claimToken" = ${job.claimToken}
        AND j."claimedVersion" = ${job.claimedVersion}
        AND s."googleSheetId" = ${spreadsheetId}
      FOR UPDATE OF j
    ), inserted AS (
      INSERT INTO public."SpreadsheetSyncLock" (
        "spreadsheetId", "jobId", "claimToken", "lockToken", "state", "acquiredAt"
      )
      SELECT ${lock.spreadsheetId}, e."id", ${lock.claimToken}, ${lock.lockToken}, 'held', clock_timestamp()
      FROM eligible AS e
      ON CONFLICT DO NOTHING
      RETURNING "spreadsheetId"
    )
    SELECT CASE
      WHEN EXISTS (SELECT 1 FROM inserted) THEN 'acquired'
      WHEN EXISTS (SELECT 1 FROM eligible) THEN 'busy'
      ELSE 'not_eligible'
    END AS status
  `;

  if (rows.length !== 1) throw new Error("Invalid spreadsheet lock response");
  const status = rows[0].status;
  if (status === "acquired") return { status, lock };
  if (status === "busy" || status === "not_eligible") return { status };
  throw new Error("Invalid spreadsheet lock response");
}

/**
 * Release only the exact held lock. Never release a quarantined lock.
 * Caller must establish that no remote mutation is still in flight.
 */
export async function releaseSpreadsheetLock(lock: SpreadsheetLock): Promise<boolean> {
  validateLock(lock);
  const count = await prisma.$executeRaw`
    DELETE FROM public."SpreadsheetSyncLock"
    WHERE "spreadsheetId" = ${lock.spreadsheetId}
      AND "jobId" = ${lock.jobId}
      AND "claimToken" = ${lock.claimToken}
      AND "lockToken" = ${lock.lockToken}
      AND "state" = 'held'
  `;
  if (count !== 0 && count !== 1) throw new Error("Invalid spreadsheet unlock response");
  return count === 1;
}

/**
 * Preserve the lock when the remote mutation or worker ownership is uncertain.
 * A separate, explicitly authorized recovery workflow must resolve it.
 */
export async function markSpreadsheetLockForReview(
  lock: SpreadsheetLock,
  reason: SpreadsheetLockReviewReason,
): Promise<boolean> {
  validateLock(lock);
  if (!REVIEW_REASONS.includes(reason)) throw new Error("Invalid spreadsheet review reason");
  const count = await prisma.$executeRaw`
    UPDATE public."SpreadsheetSyncLock"
    SET "state" = 'review_required',
        "reviewReason" = ${reason},
        "reviewRequiredAt" = clock_timestamp()
    WHERE "spreadsheetId" = ${lock.spreadsheetId}
      AND "jobId" = ${lock.jobId}
      AND "claimToken" = ${lock.claimToken}
      AND "lockToken" = ${lock.lockToken}
      AND "state" = 'held'
  `;
  if (count !== 0 && count !== 1) throw new Error("Invalid spreadsheet review response");
  return count === 1;
}
