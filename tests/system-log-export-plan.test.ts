import { describe, expect, it } from "vitest";
import { formatSystemLogExportRow, planSystemLogExport, SYSTEM_LOG_EXPORT_HEADER as H,
  SYSTEM_LOG_EXPORT_ROW_LIMIT, type ExportLog } from "@/services/system-log-export-plan";
function entry(n = 1): ExportLog {
  return { id: `abcdef00-0000-4000-8000-${String(n).padStart(12,"0")}`,
    runId: "00000000-0000-4000-8000-000000000000", createdAt: new Date("2026-12-04T15:00:00Z"),
    component: "sync", level: "info", event: "SYNC_BATCH_COMPLETED", schoolId: "school-1",
    durationMs: 500, processed: 0, pending: null, apiReads: null, apiWrites: null,
    count: null, errorCode: null, stopReason: null };
}
describe("system log export planner", () => {
  it("formats 15 cells, preserves zero and null, and uses UTC", () => {
    const row = formatSystemLogExportRow(entry());
    expect(row).toHaveLength(15); expect(row[2]).toBe("2026-12-04T15:00:00.000Z");
    expect(row[4]).toBe("INFO"); expect(row[8]).toBe(0); expect(row[9]).toBe("");
  });
  it("plans a header and append for an empty sheet", () => {
    expect(planSystemLogExport([entry()], [])).toEqual({ needsHeader:true, alreadyPresentIds:[], appendIds:[entry().id], appendRows:[formatSystemLogExportRow(entry())] });
  });
  it("does not rewrite an existing header", () => {
    expect(planSystemLogExport([entry()], [H]).needsHeader).toBe(false);
  });
  it("reconciles an exact existing row with omitted trailing blanks", () => {
    const p = planSystemLogExport([entry()], [H, formatSystemLogExportRow(entry()).slice(0,9)]);
    expect(p.alreadyPresentIds).toEqual([entry().id]); expect(p.appendRows).toEqual([]);
  });
  it("appends only missing IDs regardless of sheet order", () => {
    const p = planSystemLogExport([entry(),entry(2),entry(3)], [H,formatSystemLogExportRow(entry(3)),formatSystemLogExportRow(entry())]);
    expect(p.alreadyPresentIds).toEqual([entry().id,entry(3).id]); expect(p.appendIds).toEqual([entry(2).id]);
  });
  it("blocks on a mismatched header", () => {
    expect(() => planSystemLogExport([entry()], [["other"]])).toThrow("LOG_EXPORT_HEADER_MISMATCH");
  });
  it("blocks on duplicate existing IDs including different casing", () => {
    const row = formatSystemLogExportRow(entry(111));
    const upper = [...row]; upper[0] = String(upper[0]).toUpperCase();
    expect(() => planSystemLogExport([entry()], [H,row,upper])).toThrow("LOG_EXPORT_DUPLICATE_SHEET_ID");
  });
  it("blocks on duplicate source IDs", () => {
    expect(() => planSystemLogExport([entry(),entry()], [H])).toThrow("LOG_EXPORT_DUPLICATE_SOURCE_ID");
  });
  it("blocks an entire batch when existing contents differ", () => {
    const row = formatSystemLogExportRow(entry()); row[8] = 1;
    expect(() => planSystemLogExport([entry(2),entry()], [H,row])).toThrow("LOG_EXPORT_ROW_MISMATCH");
  });
  it("rejects rows without identity and extra cells", () => {
    expect(() => planSystemLogExport([], [H,[]])).toThrow("LOG_EXPORT_INVALID_SHEET_ROW");
    expect(() => planSystemLogExport([], [H,[...formatSystemLogExportRow(entry()),"extra"]])).toThrow("LOG_EXPORT_INVALID_SHEET_ROW");
  });
  it("rejects unsafe codes and invalid metrics", () => {
    expect(() => formatSystemLogExportRow({...entry(),event:"=SECRET()"})).toThrow("LOG_EXPORT_INVALID_RECORD");
    expect(() => formatSystemLogExportRow({...entry(),processed:-1})).toThrow("LOG_EXPORT_INVALID_METRIC");
  });
  it("bounds batch and total sheet size without removing rows", () => {
    expect(() => planSystemLogExport(Array.from({length:101},(_,i)=>entry(i)), [H])).toThrow("LOG_EXPORT_BATCH_LIMIT");
    const full = [H,...Array.from({length:SYSTEM_LOG_EXPORT_ROW_LIMIT},(_,i)=>formatSystemLogExportRow(entry(i)))];
    expect(() => planSystemLogExport([entry(SYSTEM_LOG_EXPORT_ROW_LIMIT)], full)).toThrow("LOG_EXPORT_ROW_LIMIT");
    expect(planSystemLogExport([entry(1)], full).alreadyPresentIds).toEqual([entry(1).id]);
  });
});
