BEGIN;
CREATE TABLE public."NotificationDelivery" (
    "applicationId" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "occurrenceKey" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "claimToken" TEXT,
    "attemptCount" INTEGER NOT NULL DEFAULT 1,
    "nextAttemptAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "NotificationDelivery_pkey" PRIMARY KEY ("applicationId", "kind", "occurrenceKey"),
    CONSTRAINT "NotificationDelivery_attempt_check" CHECK ("attemptCount" BETWEEN 1 AND 5),
    CONSTRAINT "NotificationDelivery_state_check" CHECK (
      ("status" = 'sending' AND "claimToken" IS NOT NULL AND "nextAttemptAt" IS NULL AND "sentAt" IS NULL AND "lastErrorCode" IS NULL)
      OR ("status" = 'sent' AND "claimToken" IS NULL AND "nextAttemptAt" IS NULL AND "sentAt" IS NOT NULL AND "lastErrorCode" IS NULL)
      OR ("status" = 'retryable' AND "claimToken" IS NULL AND "nextAttemptAt" IS NOT NULL AND "sentAt" IS NULL AND "lastErrorCode" IS NOT NULL AND "lastErrorCode" = 'TELEGRAM_REJECTED' AND "attemptCount" < 5)
      OR ("status" = 'review_required' AND "claimToken" IS NULL AND "nextAttemptAt" IS NULL AND "sentAt" IS NULL AND "lastErrorCode" IS NOT NULL AND "lastErrorCode" IN ('TELEGRAM_OUTCOME_UNKNOWN', 'TELEGRAM_RETRY_LIMIT'))
    )
);
CREATE INDEX "NotificationDelivery_status_nextAttemptAt_idx" ON public."NotificationDelivery" ("status", "nextAttemptAt");
CREATE INDEX "NotificationDelivery_schoolId_status_idx" ON public."NotificationDelivery" ("schoolId", "status");
ALTER TABLE public."NotificationDelivery" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public."NotificationDelivery" FROM PUBLIC, anon, authenticated;
COMMIT;
