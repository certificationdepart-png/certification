BEGIN;
CREATE TABLE public."AdminAlertIncident" (
  "event" TEXT NOT NULL,
  "schoolScope" TEXT NOT NULL,
  "incidentId" TEXT NOT NULL,
  "firstLogId" TEXT NOT NULL,
  "firstObservedAt" TIMESTAMPTZ(3) NOT NULL,
  "status" TEXT NOT NULL,
  "claimToken" TEXT,
  "attemptCount" INTEGER NOT NULL DEFAULT 1,
  "nextAttemptAt" TIMESTAMPTZ(3),
  "sentAt" TIMESTAMPTZ(3),
  "resolvedAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  PRIMARY KEY ("event", "schoolScope"),
  CONSTRAINT "AdminAlertIncident_scope_check" CHECK ("schoolScope" ~ '^[A-Za-z0-9_-]{0,128}$'),
  CONSTRAINT "AdminAlertIncident_attempt_check" CHECK ("attemptCount" BETWEEN 1 AND 5),
  CONSTRAINT "AdminAlertIncident_state_check" CHECK (
    (status = 'sending' AND "claimToken" IS NOT NULL AND "nextAttemptAt" IS NULL AND "sentAt" IS NULL AND "resolvedAt" IS NULL)
    OR (status = 'sent' AND "claimToken" IS NULL AND "nextAttemptAt" IS NULL AND "sentAt" IS NOT NULL AND "resolvedAt" IS NULL)
    OR (status = 'retryable' AND "claimToken" IS NULL AND "nextAttemptAt" IS NOT NULL AND "attemptCount" < 5 AND "sentAt" IS NULL AND "resolvedAt" IS NULL)
    OR (status = 'review_required' AND "claimToken" IS NULL AND "nextAttemptAt" IS NULL AND "sentAt" IS NULL AND "resolvedAt" IS NULL)
    OR (status = 'resolved' AND "claimToken" IS NULL AND "nextAttemptAt" IS NULL AND "sentAt" IS NOT NULL AND "resolvedAt" IS NOT NULL)
  )
);
CREATE UNIQUE INDEX "AdminAlertIncident_incidentId_key" ON public."AdminAlertIncident" ("incidentId");
CREATE INDEX "AdminAlertIncident_status_nextAttemptAt_idx" ON public."AdminAlertIncident" (status, "nextAttemptAt");
ALTER TABLE public."AdminAlertIncident" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public."AdminAlertIncident" FROM PUBLIC, anon, authenticated;
COMMIT;
