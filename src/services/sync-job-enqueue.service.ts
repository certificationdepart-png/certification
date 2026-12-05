import { randomUUID } from "node:crypto";

import { prisma } from "@/lib/db";

export const MAX_SYNC_ENQUEUE_APPLICATIONS = 10_000;

type RequestedJob = {
  id: string;
  applicationId: string;
};

type EnqueuedJob = {
  id: string;
  schoolId: string;
  applicationId: string;
  requestedVersion: number;
};

export type SyncEnqueueResult = {
  jobs: EnqueuedJob[];
  newJobs: number;
  alreadyActive: number;
};

/**
 * Atomically enqueue one or more applications.
 *
 * New applications receive a new active job.
 * Existing active jobs receive a new requested version.
 *
 * Never reset existing processing state, attempts,
 * retry schedules or claimed versions.
 */
export async function requestSyncJobs(
  schoolId: string,
  applicationIds: readonly string[],
): Promise<SyncEnqueueResult> {
  if (
    typeof schoolId !== "string" ||
    schoolId.trim().length === 0
  ) {
    throw new Error("Invalid sync school ID");
  }

  if (
    applicationIds.some(
      (id) =>
        typeof id !== "string" ||
        id.trim().length === 0,
    )
  ) {
    throw new Error("Invalid sync application ID");
  }

  const uniqueIds = [...new Set(applicationIds)].sort();

  if (
    uniqueIds.length > MAX_SYNC_ENQUEUE_APPLICATIONS
  ) {
    throw new Error("Sync enqueue batch limit exceeded");
  }

  if (uniqueIds.length === 0) {
    return {
      jobs: [],
      newJobs: 0,
      alreadyActive: 0,
    };
  }

  const requested: RequestedJob[] =
    uniqueIds.map((applicationId) => ({
      id: randomUUID(),
      applicationId,
    }));

  const jobs = await prisma.$queryRaw<EnqueuedJob[]>`
    WITH requested AS (
      SELECT
        r.id,
        r."applicationId"
      FROM jsonb_to_recordset(
        ${JSON.stringify(requested)}::jsonb
      ) AS r(
        id TEXT,
        "applicationId" TEXT
      )
    ),
    eligible AS (
      SELECT
        r.id,
        a."id" AS "applicationId",
        a."schoolId"
      FROM requested AS r
      JOIN public."Application" AS a
        ON a."id" = r."applicationId"
      WHERE a."schoolId" = ${schoolId}
    )
    INSERT INTO public."SyncJob" AS j (
      "id",
      "schoolId",
      "applicationId",
      "activeKey",
      "status",
      "requestedVersion",
      "attemptCount",
      "createdAt",
      "updatedAt"
    )
    SELECT
      e.id,
      e."schoolId",
      e."applicationId",
      e."applicationId",
      'pending',
      1,
      0,
      CURRENT_TIMESTAMP,
      CURRENT_TIMESTAMP
    FROM eligible AS e
    WHERE
      (SELECT COUNT(*) FROM eligible) =
      (SELECT COUNT(*) FROM requested)
    ORDER BY e."applicationId"
    ON CONFLICT ("activeKey")
    DO UPDATE SET
      "requestedVersion" =
        j."requestedVersion" + 1,
      "updatedAt" = CURRENT_TIMESTAMP
    WHERE
      j."schoolId" = EXCLUDED."schoolId"
      AND
      j."applicationId" =
        EXCLUDED."applicationId"
      AND
      j."status" IN ('pending', 'processing')
    RETURNING
      j."id",
      j."schoolId",
      j."applicationId",
      j."requestedVersion"
  `;

  const requestedByApplication = new Map(
    requested.map((job) => [
      job.applicationId,
      job.id,
    ]),
  );

  const seen = new Set<string>();
  let newJobs = 0;

  if (jobs.length !== uniqueIds.length) {
    throw new Error(
      "SYNC_ENQUEUE_REVIEW_REQUIRED: result_count_mismatch",
    );
  }

  for (const job of jobs) {
    const requestedId =
      requestedByApplication.get(job.applicationId);

    if (
      !requestedId ||
      seen.has(job.applicationId) ||
      job.schoolId !== schoolId ||
      typeof job.id !== "string" ||
      job.id.length === 0 ||
      !Number.isSafeInteger(job.requestedVersion) ||
      job.requestedVersion < 1
    ) {
      throw new Error(
        "SYNC_ENQUEUE_REVIEW_REQUIRED: invalid_result",
      );
    }

    seen.add(job.applicationId);

    if (job.id === requestedId) {
      newJobs++;
    }
  }

  return {
    jobs,
    newJobs,
    alreadyActive: jobs.length - newJobs,
  };
}

/**
 * Single-application enqueue uses the same atomic path.
 */
export async function requestSyncJob(
  schoolId: string,
  applicationId: string,
): Promise<string> {
  const result = await requestSyncJobs(
    schoolId,
    [applicationId],
  );

  return result.jobs[0].id;
}
