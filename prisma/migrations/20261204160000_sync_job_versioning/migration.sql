BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE public."SyncJob"
IN ACCESS EXCLUSIVE MODE;

-- Refuse to migrate ambiguous active jobs.
-- Never silently delete or complete existing jobs.

DO $preflight$
DECLARE
    v_duplicate_groups BIGINT;
    v_invalid_school BIGINT;
BEGIN
    SELECT COUNT(*)
    INTO v_duplicate_groups
    FROM (
        SELECT "applicationId"
        FROM public."SyncJob"
        WHERE "status" IN ('pending', 'processing')
        GROUP BY "applicationId"
        HAVING COUNT(*) > 1
    ) AS duplicates;

    IF v_duplicate_groups > 0 THEN
        RAISE EXCEPTION
            'SYNC_JOB_VERSIONING_PREFLIGHT: % duplicate active groups',
            v_duplicate_groups;
    END IF;

    SELECT COUNT(*)
    INTO v_invalid_school
    FROM public."SyncJob" AS j
    LEFT JOIN public."Application" AS a
        ON a."id" = j."applicationId"
    WHERE j."status" IN ('pending', 'processing')
      AND (
          a."id" IS NULL
          OR a."schoolId" IS DISTINCT FROM j."schoolId"
      );

    IF v_invalid_school > 0 THEN
        RAISE EXCEPTION
            'SYNC_JOB_VERSIONING_PREFLIGHT: % invalid school references',
            v_invalid_school;
    END IF;
END;
$preflight$;

ALTER TABLE public."SyncJob"
    ADD COLUMN "activeKey" TEXT,
    ADD COLUMN "requestedVersion" INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN "claimedVersion" INTEGER;

-- Preserve existing IDs, statuses, attempt counts,
-- retry times and historical records.

UPDATE public."SyncJob"
SET "activeKey" = "applicationId"
WHERE "status" IN ('pending', 'processing');

CREATE UNIQUE INDEX "SyncJob_activeKey_key"
ON public."SyncJob" ("activeKey");

-- Exactly one active job can exist for an application.
-- Historical jobs must not occupy an active key.

ALTER TABLE public."SyncJob"
ADD CONSTRAINT "SyncJob_active_key_status_check"
CHECK (
    (
        "status" IN ('pending', 'processing')
        AND "activeKey" IS NOT NULL
        AND "activeKey" = "applicationId"
    )
    OR
    (
        "status" NOT IN ('pending', 'processing')
        AND "activeKey" IS NULL
    )
);

-- A worker cannot claim a future or invalid version.

ALTER TABLE public."SyncJob"
ADD CONSTRAINT "SyncJob_version_check"
CHECK (
    "requestedVersion" >= 1
    AND (
        "claimedVersion" IS NULL
        OR (
            "claimedVersion" >= 1
            AND "claimedVersion" <= "requestedVersion"
        )
    )
);

ALTER TABLE public."SyncJob"
    ADD COLUMN "claimToken" TEXT;

ALTER TABLE public."SyncJob"
ADD CONSTRAINT "SyncJob_claim_token_check"
CHECK (
    "claimToken" IS NULL
    OR (
        "status" = 'processing'
        AND "claimedVersion" IS NOT NULL
    )
);

COMMIT;
