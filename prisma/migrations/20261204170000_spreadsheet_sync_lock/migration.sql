BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE public."SpreadsheetSyncLock" (
    "spreadsheetId" TEXT PRIMARY KEY,
    "jobId" TEXT NOT NULL,
    "claimToken" TEXT NOT NULL,
    "lockToken" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'held',
    "acquiredAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewReason" TEXT,
    "reviewRequiredAt" TIMESTAMPTZ(6),
    CONSTRAINT "SpreadsheetSyncLock_state_check" CHECK (
        ("state" = 'held' AND "reviewReason" IS NULL AND "reviewRequiredAt" IS NULL)
        OR
        ("state" = 'review_required'
         AND "reviewReason" IS NOT NULL
         AND "reviewReason" IN ('write_outcome_unknown', 'completion_persistence_failed', 'ownership_lost', 'manual_review')
         AND "reviewRequiredAt" IS NOT NULL)
    )
);
CREATE UNIQUE INDEX "SpreadsheetSyncLock_jobId_key"
    ON public."SpreadsheetSyncLock" ("jobId");

-- No cascade deletion, expiration or automatic takeover.
-- A job disappearing must not silently unlock an in-flight remote write.
ALTER TABLE public."SpreadsheetSyncLock" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public."SpreadsheetSyncLock" FROM PUBLIC;
DO $permissions$
DECLARE
    role_name TEXT;
BEGIN
    FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
            EXECUTE format('REVOKE ALL ON TABLE public."SpreadsheetSyncLock" FROM %I', role_name);
        END IF;
    END LOOP;
END;
$permissions$;
COMMIT;
