import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $queryRaw: mocks.query } }));
import { inspectSyncHealth } from "@/services/sync-health-diagnostics.service";

const issue = {
  code: "LOCK_REVIEW_REQUIRED",
  schoolId: "school-1",
  count: 1,
  oldestAt: new Date("2026-12-04T12:00:00Z"),
  sampleJobIds: ["job-1"],
};
function sql(): string { return mocks.query.mock.calls[0][0].join("?"); }

describe("Read-only sync health diagnostics", () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.query.mockResolvedValue([]); });
  it("01 | returns no issues for a healthy snapshot", async () => {
    expect(await inspectSyncHealth()).toEqual([]);
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });
  it("02 | reads one snapshot without mutating jobs or locks", async () => {
    await inspectSyncHealth();
    expect(sql()).toContain('FROM public."SpreadsheetSyncLock"');
    expect(sql()).toContain('FROM public."SyncJob"');
    expect(sql()).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|FOR UPDATE)\b/i);
    expect(mocks.query.mock.calls[0].slice(1)).toEqual([15, 5]);
  });
  it("03 | reports quarantined locks as critical without age gating", async () => {
    mocks.query.mockResolvedValue([issue]);
    expect(await inspectSyncHealth()).toEqual([{
      ...issue, severity: "critical", oldestAt: issue.oldestAt.toISOString(),
    }]);
    expect(sql().indexOf("'LOCK_REVIEW_REQUIRED'")).toBeLessThan(sql().indexOf('l."acquiredAt" >'));
  });
  it("04 | classifies stale held locks and owner mismatches separately", async () => {
    mocks.query.mockResolvedValue([
      { ...issue, code: "LOCK_STALE_HELD" },
      { ...issue, code: "LOCK_OWNER_MISMATCH" },
    ]);
    expect((await inspectSyncHealth()).map(r => r.severity)).toEqual(["critical", "critical"]);
    expect(sql()).toContain('j."claimToken" IS DISTINCT FROM l."claimToken"');
    expect(sql()).toContain('s."googleSheetId" IS DISTINCT FROM l."spreadsheetId"');
    expect(sql().indexOf('l."acquiredAt" >')).toBeLessThan(sql().indexOf("'LOCK_OWNER_MISMATCH'"));
  });
  it("05 | handles orphan locks without a school reference", async () => {
    mocks.query.mockResolvedValue([{ ...issue, code: "LOCK_ORPHANED", schoolId: null }]);
    expect(await inspectSyncHealth()).toMatchObject([{ code: "LOCK_ORPHANED", schoolId: null, severity: "critical" }]);
  });
  it("06 | distinguishes legacy, invalid and recoverable unlocked claims", async () => {
    mocks.query.mockResolvedValue([
      { ...issue, code: "JOB_LEGACY_PROCESSING" },
      { ...issue, code: "JOB_INVALID_CLAIM" },
      { ...issue, code: "JOB_STALE_UNLOCKED" },
    ]);
    expect((await inspectSyncHealth()).map(r => r.severity)).toEqual(["warning", "critical", "warning"]);
    expect(sql()).toContain("AND NOT EXISTS (");
    expect(sql()).toContain('WHERE l."jobId" = j."id"');
  });
  it("07 | keeps exact counts while limiting example IDs", async () => {
    mocks.query.mockResolvedValue([{ ...issue, count: 100, sampleJobIds: ["1", "2", "3", "4", "5"] }]);
    const [result] = await inspectSyncHealth();
    expect(result.count).toBe(100);
    expect(result.sampleJobIds).toHaveLength(5);
    expect(sql()).toContain('count(*)::integer');
    expect(sql()).toContain('FILTER (WHERE sample_rank <=');
  });
  it("08 | never exposes extra fields such as tokens or client data", async () => {
    mocks.query.mockResolvedValue([{ ...issue, claimToken: "secret", lockToken: "secret", email: "example@invalid.test" }]);
    expect(await inspectSyncHealth()).toEqual([{ ...issue, severity: "critical", oldestAt: issue.oldestAt.toISOString() }]);
  });
  it("09 | rejects malformed and duplicate diagnostic groups", async () => {
    mocks.query.mockResolvedValueOnce([{ ...issue, code: "unknown" }]);
    await expect(inspectSyncHealth()).rejects.toThrow("Invalid sync health");
    mocks.query.mockResolvedValueOnce([{ ...issue, count: 2 }]);
    await expect(inspectSyncHealth()).rejects.toThrow("Invalid sync health");
    mocks.query.mockResolvedValueOnce([issue, issue]);
    await expect(inspectSyncHealth()).rejects.toThrow("Duplicate sync health");
  });
  it("10 | propagates DB failure without reporting false health", async () => {
    mocks.query.mockRejectedValue(new Error("Mock database failure"));
    await expect(inspectSyncHealth()).rejects.toThrow("Mock database failure");
  });
});
