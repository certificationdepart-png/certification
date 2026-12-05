import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { getSheetsClient, withSheetsQuota } from "@/services/google-sheets-sync.service";
import { tryWriteSystemLog } from "@/services/system-log.service";
import { planSystemLogExport, SYSTEM_LOG_EXPORT_HEADER, SYSTEM_LOG_EXPORT_BATCH_LIMIT } from "@/services/system-log-export-plan";
import type { ExportLog } from "@/services/system-log-export-plan";

const STATE_ID = "system-log";
export const SYSTEM_LOG_WORKSHEET = "Системний журнал";
const RANGE = `'${SYSTEM_LOG_WORKSHEET}'!A:O`;
const OPTIONS = { retry: false, timeout: 20_000 } as const;
type Cell = string | number;
type ExportResult = { status: "completed" | "empty" | "blocked" | "deferred" | "failed" | "review_required"; exported: number };
type ExportTransport = {
  read: () => Promise<unknown[][]>;
  append: (rows: Cell[][]) => Promise<void>;
};

async function acquire(spreadsheetId: string, token: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    INSERT INTO public."SystemLogExportState" AS s
      (id, "spreadsheetId", status, "claimToken", "acquiredAt", "updatedAt")
    SELECT ${STATE_ID}, ${spreadsheetId}, 'held', ${token}, clock_timestamp(), clock_timestamp()
    WHERE NOT EXISTS (SELECT 1 FROM public."School" WHERE "googleSheetId" = ${spreadsheetId})
    ON CONFLICT (id) DO UPDATE
      SET status = 'held', "claimToken" = EXCLUDED."claimToken", "acquiredAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
    WHERE s.status = 'idle' AND s."spreadsheetId" = EXCLUDED."spreadsheetId"
    RETURNING id
  `;
  return rows.length === 1;
}

async function finish(spreadsheetId: string, token: string, review: boolean): Promise<void> {
  const status = review ? "review_required" : "idle";
  const result = await prisma.$executeRaw`
    UPDATE public."SystemLogExportState"
    SET status = ${status},
        "claimToken" = CASE WHEN ${review}::boolean THEN "claimToken" ELSE NULL END,
        "acquiredAt" = CASE WHEN ${review}::boolean THEN "acquiredAt" ELSE NULL END,
        "updatedAt" = clock_timestamp()
    WHERE id = ${STATE_ID} AND "spreadsheetId" = ${spreadsheetId}
      AND "claimToken" = ${token} AND status = 'held'
  `;
  if (result !== 1) throw new Error("LOG_EXPORT_OWNERSHIP_LOST");
}

function isQuotaDeferred(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "SHEETS_LOCAL_QUOTA_DEFERRED";
}

/** Never use a school spreadsheet as the export destination. No automatic lock expiry.
 * A dedicated worksheet must be created and protected from other writers before activation.
 */
export async function exportSystemLogBatch(
  spreadsheetId: string,
  makeTransport: () => ExportTransport = () => {
    const sheets = getSheetsClient();
    return {
      async read() {
        const response = await withSheetsQuota("read", () => sheets.spreadsheets.values.get({
          spreadsheetId, range: RANGE, valueRenderOption: "FORMULA", dateTimeRenderOption: "FORMATTED_STRING",
        }, OPTIONS));
        return response.data.values ?? [];
      },
      async append(rows) {
        await withSheetsQuota("write", () => sheets.spreadsheets.values.append({
          spreadsheetId, range: RANGE, valueInputOption: "RAW", insertDataOption: "INSERT_ROWS",
          requestBody: { values: rows },
        }, OPTIONS));
      },
    };
  },
): Promise<ExportResult> {
  if (typeof spreadsheetId !== "string" || !/^[A-Za-z0-9_-]{20,200}$/.test(spreadsheetId)) {
    return { status: "failed", exported: 0 };
  }
  const token = randomUUID();
  let acquired: boolean;
  try { acquired = await acquire(spreadsheetId, token); }
  catch { console.error("CERTIFICATION_LOG_EXPORT_CLAIM_FAILED"); return { status: "failed", exported: 0 }; }
  if (!acquired) return { status: "blocked", exported: 0 };
  let phase: "read" | "plan" | "append" | "verify" | "mark" | "release" = "read";
  let exported = 0;
  try {
    // Recheck after acquiring the durable claim; configuration must remain stable during export.
    const school = await prisma.school.findFirst({ where: { googleSheetId: spreadsheetId }, select: { id: true } });
    if (school) { phase = "plan"; throw new Error("LOG_EXPORT_SCHOOL_COLLISION"); }
    // Normalize the instant in SQL before Prisma decodes the timestamp.
    const logs = await prisma.$queryRaw<ExportLog[]>`
      SELECT id, "runId", "createdAt" AT TIME ZONE 'UTC' AS "createdAt",
        component, level, event, "schoolId", "durationMs", processed, pending,
        "apiReads", "apiWrites", count, "errorCode", "stopReason"
      FROM public."SystemLog" AS l
      WHERE "sheetExportedAt" IS NULL
      ORDER BY l."createdAt" ASC, l.id ASC
      LIMIT ${SYSTEM_LOG_EXPORT_BATCH_LIMIT}::integer
    `;
    if (!logs.length) {
      phase = "release";
      await finish(spreadsheetId, token, false);
      return { status: "empty", exported: 0 };
    }
    const transport = makeTransport();
    const snapshot = await transport.read();
    phase = "plan";
    const plan = planSystemLogExport(logs, snapshot);
    if (plan.appendRows.length) {
      phase = "append";
      await transport.append(plan.needsHeader ? [[...SYSTEM_LOG_EXPORT_HEADER], ...plan.appendRows] : plan.appendRows);
      phase = "verify";
      const verified = planSystemLogExport(logs, await transport.read());
      if (verified.needsHeader || verified.appendIds.length || verified.alreadyPresentIds.length !== logs.length) {
        throw new Error("LOG_EXPORT_VERIFICATION_FAILED");
      }
    }
    phase = "mark";
    exported = await prisma.$executeRaw`
      UPDATE public."SystemLog"
      SET "sheetExportedAt" = clock_timestamp()
      WHERE "sheetExportedAt" IS NULL AND id IN (
        SELECT jsonb_array_elements_text(${JSON.stringify(logs.map(log => log.id))}::jsonb)
      )
    `;
    if (exported !== logs.length) throw new Error("LOG_EXPORT_MARK_COUNT_MISMATCH");
    phase = "release";
    await finish(spreadsheetId, token, false);
    return { status: "completed", exported };
  } catch (error) {
    // Quota rejection before a mutation is safe. After a mutation even a read
    // quota error must leave the claim for reconciliation; never blindly append.
    const deferred = (phase === "read" || phase === "append") && isQuotaDeferred(error);
    const review = phase !== "read" && !deferred;
    let heldForReview = review;
    try { await finish(spreadsheetId, token, review); }
    catch { heldForReview = true; console.error("CERTIFICATION_LOG_EXPORT_FINALIZE_FAILED"); }
    if (!deferred || heldForReview) {
      try {
        await tryWriteSystemLog({ runId: token, event: heldForReview ? "LOG_EXPORT_REVIEW_REQUIRED" : "LOG_EXPORT_FAILED",
          errorCode: heldForReview ? "UNKNOWN_OUTCOME" : "UNEXPECTED_ERROR" });
      } catch { console.error("CERTIFICATION_LOG_EXPORT_LOG_FAILED"); }
    }
    return { status: heldForReview ? "review_required" : deferred ? "deferred" : "failed", exported };
  }
}
