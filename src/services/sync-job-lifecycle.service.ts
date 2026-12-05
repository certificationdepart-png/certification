import { randomUUID } from "node:crypto";

import { prisma } from "@/lib/db";

export const MAX_VERSIONED_SYNC_ATTEMPTS = 5;

export type ClaimedSyncJob = {
  id: string;
  schoolId: string;
  applicationId: string;
  attemptCount: number;
  claimedVersion: number;
  claimToken: string;
};

type ClaimScope = {
  jobId?: string;
  schoolId?: string;
};

export type SyncJobOutcome =
  | {
      kind: "success";
    }
  | {
      kind: "deferred";
      reason?: "spreadsheet_busy";
      retryAt: Date;
    }
  | {
      kind: "failure";
      retryAt: Date;
      message: string;
    };

export type FinishedSyncJob = {
  id: string;
  status: "pending" | "completed" | "failed";
  requestedVersion: number;
  attemptCount: number;
};

function validDate(value: unknown): value is Date {
  return (
    value instanceof Date &&
    Number.isFinite(value.getTime())
  );
}

/**
 * Claim an eligible job atomically.
 * The row lock exists only during this SQL operation.
 * Never keep a DB transaction open during Google API calls.
 */
export async function claimVersionedSyncJob(
  scope: ClaimScope = {},
): Promise<ClaimedSyncJob | null> {
  const jobId = scope.jobId ?? null;
  const schoolId = scope.schoolId ?? null;

  if (
    (jobId !== null && jobId.trim().length === 0) ||
    (schoolId !== null && schoolId.trim().length === 0)
  ) {
    throw new Error("Invalid sync claim scope");
  }

  const token = randomUUID();

  const rows = await prisma.$queryRaw<ClaimedSyncJob[]>`
    WITH scope AS (
      SELECT
        ${jobId}::text AS job_id,
        ${schoolId}::text AS school_id
    ),
    candidate AS (
      SELECT j."id"
      FROM public."SyncJob" AS j
      CROSS JOIN scope AS s
      WHERE
        j."status" = 'pending'
        AND j."activeKey" = j."applicationId"
        AND j."claimToken" IS NULL
        AND (
          j."nextAttemptAt" IS NULL
          OR j."nextAttemptAt" <=
            (clock_timestamp() AT TIME ZONE 'UTC')
        )
        AND (
          s.job_id IS NULL
          OR j."id" = s.job_id
        )
        AND (
          s.school_id IS NULL
          OR j."schoolId" = s.school_id
        )
      ORDER BY j."createdAt", j."id"
      LIMIT 1
      FOR UPDATE OF j SKIP LOCKED
    )
    UPDATE public."SyncJob" AS j
    SET
      "status" = 'processing',
      "claimedVersion" = j."requestedVersion",
      "claimToken" = ${token},
      "processingStartedAt" =
        clock_timestamp() AT TIME ZONE 'UTC',
      "updatedAt" =
        clock_timestamp() AT TIME ZONE 'UTC'
    FROM candidate AS c
    WHERE j."id" = c."id"
    RETURNING
      j."id",
      j."schoolId",
      j."applicationId",
      j."attemptCount",
      j."claimedVersion",
      j."claimToken"
  `;

  if (rows.length === 0) return null;

  if (
    rows.length !== 1 ||
    rows[0].claimToken !== token ||
    !Number.isSafeInteger(rows[0].claimedVersion) ||
    rows[0].claimedVersion < 1 ||
    !Number.isSafeInteger(rows[0].attemptCount) ||
    rows[0].attemptCount < 0 ||
    (jobId !== null && rows[0].id !== jobId) ||
    (schoolId !== null && rows[0].schoolId !== schoolId)
  ) {
    throw new Error("Invalid sync claim response");
  }

  return rows[0];
}

/**
 * Finalize only the exact execution that owns the job.
 *
 * SQL checks the latest requestedVersion while updating
 * the row, so a concurrent enqueue cannot be lost.
 */
export async function finishVersionedSyncJob(
  job: ClaimedSyncJob,
  outcome: SyncJobOutcome,
): Promise<FinishedSyncJob | null> {
  if (
    !job.id ||
    !job.claimToken ||
    !Number.isSafeInteger(job.claimedVersion) ||
    job.claimedVersion < 1
  ) {
    throw new Error("Invalid sync completion token");
  }

  if (
    outcome.kind !== "success" &&
    !validDate(outcome.retryAt)
  ) {
    throw new Error("Invalid sync retry time");
  }

  const retryAt =
    outcome.kind === "success"
      ? null
      : outcome.retryAt;

  const message =
    outcome.kind === "success"
      ? null
      : outcome.kind === "deferred"
        ? (outcome.reason === "spreadsheet_busy"
          ? "SPREADSHEET_SYNC_BUSY"
          : "SHEETS_LOCAL_QUOTA_DEFERRED")
        : outcome.message.slice(0, 1000);

  const errorId = randomUUID();

  const rows = await prisma.$queryRaw<FinishedSyncJob[]>`
    WITH input AS (
      SELECT
        ${outcome.kind}::text AS outcome,
        ${retryAt?.toISOString() ?? null}::timestamptz
          AT TIME ZONE 'UTC' AS retry_at,
        ${message}::text AS message,
        ${MAX_VERSIONED_SYNC_ATTEMPTS}::integer
          AS max_attempts
    ),
    updated AS (
      UPDATE public."SyncJob" AS j
      SET
        "status" = CASE
          WHEN
            j."requestedVersion" <> j."claimedVersion"
          THEN 'pending'

          WHEN i.outcome = 'success'
          THEN 'completed'

          WHEN
            i.outcome = 'failure'
            AND j."attemptCount" + 1 >= i.max_attempts
          THEN 'failed'

          ELSE 'pending'
        END,

        "activeKey" = CASE
          WHEN
            j."requestedVersion" = j."claimedVersion"
            AND (
              i.outcome = 'success'
              OR (
                i.outcome = 'failure'
                AND j."attemptCount" + 1 >= i.max_attempts
              )
            )
          THEN NULL
          ELSE j."activeKey"
        END,

        "attemptCount" = CASE
          WHEN i.outcome = 'deferred'
          THEN j."attemptCount"

          WHEN
            j."requestedVersion" <> j."claimedVersion"
          THEN 0

          ELSE j."attemptCount" + 1
        END,

        "lastError" = i.message,

        "nextAttemptAt" = CASE
          WHEN i.outcome = 'success'
          THEN NULL

          WHEN
            i.outcome = 'failure'
            AND j."requestedVersion" = j."claimedVersion"
            AND j."attemptCount" + 1 >= i.max_attempts
          THEN NULL

          ELSE i.retry_at
        END,

        "completedAt" = CASE
          WHEN
            j."requestedVersion" = j."claimedVersion"
            AND (
              i.outcome = 'success'
              OR (
                i.outcome = 'failure'
                AND j."attemptCount" + 1 >= i.max_attempts
              )
            )
          THEN clock_timestamp() AT TIME ZONE 'UTC'

          ELSE NULL
        END,

        "claimedVersion" = NULL,
        "claimToken" = NULL,
        "processingStartedAt" = NULL,
        "updatedAt" =
          clock_timestamp() AT TIME ZONE 'UTC'

      FROM input AS i
      WHERE
        j."id" = ${job.id}
        AND j."status" = 'processing'
        AND j."activeKey" = j."applicationId"
        AND j."claimToken" = ${job.claimToken}
        AND j."claimedVersion" = ${job.claimedVersion}
        AND j."schoolId" = ${job.schoolId}
        AND j."applicationId" = ${job.applicationId}

      RETURNING
        j."id",
        j."status",
        j."requestedVersion",
        j."attemptCount",
        j."applicationId",
        j."lastError"
    ),
    recorded AS (
      INSERT INTO public."SyncError" (
        "id",
        "syncJobId",
        "message",
        "payload",
        "createdAt"
      )
      SELECT
        ${errorId},
        u."id",
        COALESCE(u."lastError", 'Sync failure'),
        jsonb_build_object(
          'applicationId', u."applicationId",
          'attempt', u."attemptCount",
          'requestedVersion', u."requestedVersion"
        ),
        clock_timestamp() AT TIME ZONE 'UTC'
      FROM updated AS u
      WHERE u."status" = 'failed'
      RETURNING "syncJobId"
    )
    SELECT
      u."id",
      u."status",
      u."requestedVersion",
      u."attemptCount"
    FROM updated AS u
    LEFT JOIN recorded AS r
      ON r."syncJobId" = u."id"
  `;

  // Lost ownership must never be treated as success.
  if (rows.length === 0) return null;

  if (
    rows.length !== 1 ||
    rows[0].id !== job.id ||
    !["pending", "completed", "failed"]
      .includes(rows[0].status) ||
    !Number.isSafeInteger(rows[0].requestedVersion) ||
    rows[0].requestedVersion < job.claimedVersion ||
    !Number.isSafeInteger(rows[0].attemptCount) ||
    rows[0].attemptCount < 0 ||
    (
      rows[0].requestedVersion > job.claimedVersion &&
      rows[0].status !== "pending"
    ) ||
    (
      outcome.kind === "deferred" &&
      rows[0].status !== "pending"
    )
  ) {
    throw new Error("Invalid sync completion response");
  }

  return rows[0];
}
