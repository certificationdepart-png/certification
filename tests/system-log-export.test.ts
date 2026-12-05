import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ claim: vi.fn(), finish: vi.fn(), school: vi.fn(), find: vi.fn(), mark: vi.fn(), log: vi.fn(), get: vi.fn(), append: vi.fn(), quota: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: {
  $queryRaw: (sql: TemplateStringsArray, ...args: unknown[]) => {
    const text = sql.join("?");
    if (text.includes('INSERT INTO public."SystemLogExportState"')) return mocks.claim(sql, ...args);
    if (text.includes('FROM public."SystemLog" AS l')) return mocks.find(sql, ...args);
    throw new Error("UNEXPECTED_QUERY");
  },
  $executeRaw: (sql: TemplateStringsArray, ...args: unknown[]) => {
    const text = sql.join("?");
    if (text.includes('UPDATE public."SystemLogExportState"')) return mocks.finish(sql, ...args);
    if (text.includes('UPDATE public."SystemLog"')) return mocks.mark(sql, ...args);
    throw new Error("UNEXPECTED_EXECUTE");
  },
  school: { findFirst: mocks.school },
} }));
vi.mock("@/services/system-log.service", () => ({ tryWriteSystemLog: mocks.log }));
vi.mock("@/services/google-sheets-sync.service", () => ({ getSheetsClient: () => ({ spreadsheets: { values: { get: mocks.get, append: mocks.append } } }), withSheetsQuota: mocks.quota }));
import { exportSystemLogBatch } from "@/services/system-log-export.service";
import { formatSystemLogExportRow, SYSTEM_LOG_EXPORT_HEADER } from "@/services/system-log-export-plan";
import type { ExportLog } from "@/services/system-log-export-plan";
const ID = "dedicated-system-log-sheet-123456789";
const entry: ExportLog = { id: "10000000-0000-4000-8000-000000000001", runId: "20000000-0000-4000-8000-000000000001", createdAt: new Date("2026-12-04T12:00:00Z"), component: "sync", level: "info", event: "SYNC_BATCH_COMPLETED", schoolId: null, durationMs: 10, processed: 2, pending: null, apiReads: null, apiWrites: null, count: 0, errorCode: null, stopReason: null };
const H = [...SYSTEM_LOG_EXPORT_HEADER];
const R = formatSystemLogExportRow(entry);
const ready = () => ({ data: { values: [H, R] } });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.claim.mockResolvedValue([{ id: "system-log" }]);
  mocks.finish.mockResolvedValue(1);
  mocks.school.mockResolvedValue(null);
  mocks.find.mockResolvedValue([entry]);
  mocks.mark.mockResolvedValue(1);
  mocks.log.mockResolvedValue(true);
  mocks.quota.mockImplementation((_kind: string, request: () => Promise<unknown>) => request());
  mocks.get.mockResolvedValue(ready());
  mocks.append.mockResolvedValue({});
});
function expectFinish(status: string, review: boolean) {
  expect(mocks.finish).toHaveBeenCalledWith(expect.any(Array), status, review, review, "system-log", ID, expect.any(String));
  const text = (mocks.finish.mock.calls[0][0] as string[]).join("?");
  expect(text).toContain('"claimToken" = CASE WHEN ?::boolean THEN "claimToken" ELSE NULL END');
  expect(text).toContain('"acquiredAt" = CASE WHEN ?::boolean THEN "acquiredAt" ELSE NULL END');
  expect(text).toContain("AND \"claimToken\" = ? AND status = 'held'");
  expect(text).toContain('"updatedAt" = clock_timestamp()');
}
function review() { expectFinish("review_required", true); }
function idle() { expectFinish("idle", false); }
describe("system log export coordinator", () => {
  it("rejects invalid target before database or API access", async () => { expect((await exportSystemLogBatch("bad")).status).toBe("failed"); expect(mocks.claim).not.toHaveBeenCalled(); });
  it("does not access Sheets when claim is blocked", async () => { mocks.claim.mockResolvedValue([]); expect((await exportSystemLogBatch(ID)).status).toBe("blocked"); expect(mocks.get).not.toHaveBeenCalled(); });
  it("uses a target-scoped durable claim with school collision fence", async () => { await exportSystemLogBatch(ID); const sql = (mocks.claim.mock.calls[0][0] as string[]).join("?"); expect(sql).toContain('"School"'); expect(sql).toContain("s.status = 'idle'"); expect(sql).toContain('s."spreadsheetId" = EXCLUDED."spreadsheetId"'); });
  it("rejects a school target detected after claim", async () => { mocks.school.mockResolvedValue({id:"school-1"}); expect((await exportSystemLogBatch(ID)).status).toBe("review_required"); review(); expect(mocks.get).not.toHaveBeenCalled(); });
  it("releases empty queue without API requests", async () => { mocks.find.mockResolvedValue([]); expect((await exportSystemLogBatch(ID)).status).toBe("empty"); idle(); expect(mocks.get).not.toHaveBeenCalled(); });
  it("reconciles an already present ID without an append", async () => { expect(await exportSystemLogBatch(ID)).toEqual({status:"completed",exported:1}); expect(mocks.append).not.toHaveBeenCalled(); idle();
    expect((mocks.find.mock.calls[0][0] as string[]).join("?")).toContain("AT TIME ZONE 'UTC'");
    expect((mocks.mark.mock.calls[0][0] as string[]).join("?")).toContain('"sheetExportedAt" = clock_timestamp()');
    expect(mocks.mark.mock.calls[0].slice(1)).toEqual([JSON.stringify([entry.id])]);
  });
  it("appends header and rows once, verifies, then marks and releases", async () => { mocks.get.mockResolvedValueOnce({data:{values:[]}}); expect((await exportSystemLogBatch(ID)).status).toBe("completed"); expect(mocks.append).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({spreadsheetId:ID,valueInputOption:"RAW",insertDataOption:"INSERT_ROWS",requestBody:{values:[H,R]}}),{retry:false,timeout:20000}); expect(mocks.get).toHaveBeenCalledTimes(2); expect(mocks.get.mock.invocationCallOrder[1]).toBeLessThan(mocks.mark.mock.invocationCallOrder[0]); expect(mocks.mark.mock.invocationCallOrder[0]).toBeLessThan(mocks.finish.mock.invocationCallOrder[0]); expect(mocks.quota.mock.calls.map(c=>c[0])).toEqual(["read","write","read"]); });
  it("quarantines mismatching existing record without writes", async () => { mocks.get.mockResolvedValue({data:{values:[H,[...R.slice(0,5),"DIFFERENT",...R.slice(6)]]}}); expect((await exportSystemLogBatch(ID)).status).toBe("review_required"); review(); expect(mocks.append).not.toHaveBeenCalled(); expect(mocks.mark).not.toHaveBeenCalled(); });
  it("quarantines unknown append outcome", async () => { mocks.get.mockResolvedValueOnce({data:{values:[H]}}); mocks.append.mockRejectedValue(new Error("timeout")); expect((await exportSystemLogBatch(ID)).status).toBe("review_required"); review(); expect(mocks.mark).not.toHaveBeenCalled(); });
  it("defers known quota rejection before append", async () => { mocks.get.mockResolvedValueOnce({data:{values:[H]}}); mocks.quota.mockImplementation((kind:string, request:()=>Promise<unknown>) => kind === "write" ? Promise.reject(Object.assign(new Error("quota"),{code:"SHEETS_LOCAL_QUOTA_DEFERRED"})) : request()); expect((await exportSystemLogBatch(ID)).status).toBe("deferred"); idle(); expect(mocks.append).not.toHaveBeenCalled(); });
  it("quarantines missing rows after append", async () => { mocks.get.mockResolvedValue({data:{values:[H]}}); expect((await exportSystemLogBatch(ID)).status).toBe("review_required"); review(); expect(mocks.mark).not.toHaveBeenCalled(); });
  it("quarantines read quota after append", async () => { mocks.get.mockResolvedValueOnce({data:{values:[H]}}).mockRejectedValueOnce(Object.assign(new Error("quota"),{code:"SHEETS_LOCAL_QUOTA_DEFERRED"})); expect((await exportSystemLogBatch(ID)).status).toBe("review_required"); review(); expect(mocks.mark).not.toHaveBeenCalled(); });
  it("quarantines marking failure after verified rows", async () => { mocks.mark.mockRejectedValue(new Error("db")); expect((await exportSystemLogBatch(ID)).status).toBe("review_required"); review(); });
  it("reports release loss without a second append", async () => { mocks.finish.mockResolvedValue(0); expect((await exportSystemLogBatch(ID)).status).toBe("review_required"); expect(mocks.append).not.toHaveBeenCalled(); expect(mocks.log).toHaveBeenCalledWith(expect.objectContaining({event:"LOG_EXPORT_REVIEW_REQUIRED"})); });
});
