BEGIN;
CREATE TABLE public."SystemLog" (
    "id" TEXT PRIMARY KEY,
    "runId" TEXT NOT NULL,
    "component" TEXT NOT NULL,
    "level" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "schoolId" TEXT,
    "durationMs" INTEGER,
    "processed" INTEGER,
    "pending" INTEGER,
    "apiReads" INTEGER,
    "apiWrites" INTEGER,
    "count" INTEGER,
    "errorCode" TEXT,
    "stopReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sheetExportedAt" TIMESTAMPTZ(3),
    CONSTRAINT "SystemLog_level_check" CHECK ("level" IN ('info','warning','error','critical')),
    CONSTRAINT "SystemLog_component_check" CHECK ("component" IN ('sync','outbox','sheets','telegram','nova_poshta','system')),
    CONSTRAINT "SystemLog_metrics_check" CHECK (
      "durationMs" >= 0 AND "processed" >= 0 AND "pending" >= 0
      AND "apiReads" >= 0 AND "apiWrites" >= 0 AND "count" >= 0
    )
);
CREATE INDEX "SystemLog_createdAt_id_idx" ON public."SystemLog" ("createdAt", "id");
CREATE INDEX "SystemLog_runId_idx" ON public."SystemLog" ("runId");
CREATE INDEX "SystemLog_schoolId_createdAt_idx" ON public."SystemLog" ("schoolId", "createdAt");
CREATE INDEX "SystemLog_level_createdAt_idx" ON public."SystemLog" ("level", "createdAt");
CREATE INDEX "SystemLog_sheetExportedAt_createdAt_id_idx" ON public."SystemLog" ("sheetExportedAt", "createdAt", "id");
ALTER TABLE public."SystemLog" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public."SystemLog" FROM PUBLIC, anon, authenticated;
COMMIT;
