// Pure export planner. No DB or network access. Caller must supply the entire
// managed A:O snapshot (FORMULA rendering), not a truncated page, and hold a
// durable exclusive export claim until the write outcome has been reconciled.
export const SYSTEM_LOG_EXPORT_HEADER = [
  "ID події", "ID запуску", "Дата і час (UTC)", "Компонент", "Рівень",
  "Подія", "ID школи", "Тривалість (мс)", "Оброблено", "У черзі",
  "Читання API", "Записи API", "Кількість", "Код помилки", "Причина зупинки",
] as const;
export const SYSTEM_LOG_EXPORT_BATCH_LIMIT = 100;
export const SYSTEM_LOG_EXPORT_ROW_LIMIT = 20_000;

type Cell = string | number;
export type ExportLog = {
  id: string; runId: string; createdAt: Date; component: string; level: string;
  event: string; schoolId: string | null; durationMs: number | null;
  processed: number | null; pending: number | null; apiReads: number | null;
  apiWrites: number | null; count: number | null; errorCode: string | null;
  stopReason: string | null;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const SCHOOL = /^[A-Za-z0-9_-]{1,128}$/;
const COMPONENTS = ["sync", "outbox", "sheets", "telegram", "nova_poshta", "system"];
const LEVELS = ["info", "warning", "error", "critical"];
const STOP_REASONS = ["empty_or_unavailable", "quota_deferred", "infrastructure_error", "time_budget", "job_limit"];
function metric(value: number | null): Cell {
  if (value === null) return "";
  if (!Number.isInteger(value) || value < 0 || value > 2_147_483_647) throw new Error("LOG_EXPORT_INVALID_METRIC");
  return value;
}
export function formatSystemLogExportRow(log: ExportLog): Cell[] {
  if (typeof log.id !== "string" || !UUID.test(log.id) || typeof log.runId !== "string" || !UUID.test(log.runId) ||
      !(log.createdAt instanceof Date) || !Number.isFinite(log.createdAt.getTime()) ||
      !COMPONENTS.includes(log.component) || !LEVELS.includes(log.level) ||
      typeof log.event !== "string" || !CODE.test(log.event) ||
      (log.schoolId !== null && (typeof log.schoolId !== "string" || !SCHOOL.test(log.schoolId))) ||
      (log.errorCode !== null && (typeof log.errorCode !== "string" || !CODE.test(log.errorCode))) ||
      (log.stopReason !== null && !STOP_REASONS.includes(log.stopReason))) {
    throw new Error("LOG_EXPORT_INVALID_RECORD");
  }
  return [log.id, log.runId, log.createdAt.toISOString(), log.component, log.level.toUpperCase(), log.event,
    log.schoolId ?? "", metric(log.durationMs), metric(log.processed), metric(log.pending),
    metric(log.apiReads), metric(log.apiWrites), metric(log.count), log.errorCode ?? "", log.stopReason ?? ""];
}
function equalRow(actual: readonly unknown[], expected: readonly Cell[]): boolean {
  return actual.length <= expected.length && expected.every((v, i) => (actual[i] ?? "") === v);
}
export type LogExportPlan = {
  needsHeader: boolean;
  alreadyPresentIds: string[];
  appendIds: string[];
  appendRows: Cell[][];
};
/** No mutations. A disagreement blocks the whole batch, never overwrites a row. */
export function planSystemLogExport(logs: readonly ExportLog[], snapshot: readonly (readonly unknown[])[]): LogExportPlan {
  if (logs.length > SYSTEM_LOG_EXPORT_BATCH_LIMIT) throw new Error("LOG_EXPORT_BATCH_LIMIT");
  if (snapshot.length > SYSTEM_LOG_EXPORT_ROW_LIMIT + 1) throw new Error("LOG_EXPORT_ROW_LIMIT");
  const needsHeader = snapshot.length === 0 || (snapshot.length === 1 && snapshot[0].every(cell => cell === "" || cell == null));
  if (!needsHeader && !equalRow(snapshot[0], SYSTEM_LOG_EXPORT_HEADER)) throw new Error("LOG_EXPORT_HEADER_MISMATCH");
  const existing = new Map<string, readonly unknown[]>();
  for (const row of snapshot.slice(1)) {
    const id = row[0];
    if (row.length > SYSTEM_LOG_EXPORT_HEADER.length || typeof id !== "string" || !UUID.test(id)) throw new Error("LOG_EXPORT_INVALID_SHEET_ROW");
    if (existing.has(id.toLowerCase())) throw new Error("LOG_EXPORT_DUPLICATE_SHEET_ID");
    existing.set(id.toLowerCase(), row);
  }
  const seen = new Set<string>();
  const plan: LogExportPlan = { needsHeader, alreadyPresentIds: [], appendIds: [], appendRows: [] };
  for (const log of logs) {
    const row = formatSystemLogExportRow(log);
    const key = log.id.toLowerCase();
    if (seen.has(key)) throw new Error("LOG_EXPORT_DUPLICATE_SOURCE_ID");
    seen.add(key);
    const found = existing.get(key);
    if (found) {
      if (!equalRow(found, row)) throw new Error("LOG_EXPORT_ROW_MISMATCH");
      plan.alreadyPresentIds.push(log.id);
    } else {
      plan.appendIds.push(log.id);
      plan.appendRows.push(row);
    }
  }
  if (existing.size + plan.appendRows.length > SYSTEM_LOG_EXPORT_ROW_LIMIT) throw new Error("LOG_EXPORT_ROW_LIMIT");
  return plan;
}
