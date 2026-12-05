BEGIN;
CREATE TABLE public."SystemLogExportState" (
  id TEXT PRIMARY KEY CHECK (id = 'system-log'),
  "spreadsheetId" TEXT NOT NULL,
  status TEXT NOT NULL,
  "claimToken" TEXT,
  "acquiredAt" TIMESTAMPTZ(3),
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "SystemLogExportState_claim_check" CHECK (
    (status = 'idle' AND "claimToken" IS NULL AND "acquiredAt" IS NULL)
    OR (status IN ('held','review_required') AND "claimToken" IS NOT NULL AND "acquiredAt" IS NOT NULL)
  )
);
ALTER TABLE public."SystemLogExportState" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public."SystemLogExportState" FROM PUBLIC, anon, authenticated;
COMMIT;
