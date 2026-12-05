import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ query: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $queryRaw: mocks.query, $executeRaw: mocks.execute } }));
import {
  acquireSpreadsheetLock,
  releaseSpreadsheetLock,
  markSpreadsheetLockForReview,
  type SpreadsheetLockReviewReason,
} from "@/services/spreadsheet-sync-lock.service";

const JOB = { id: "job-1", schoolId: "school-1", applicationId: "app-1", claimToken: "claim-1", claimedVersion: 2, attemptCount: 0 };
const LOCK = { spreadsheetId: "sheet-1", jobId: JOB.id, claimToken: JOB.claimToken, lockToken: "lock-1" };

describe("Persistent spreadsheet lock contract", () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it("01 | acquires a spreadsheet with a fresh lock token in one query", async () => {
    mocks.query.mockResolvedValue([{ status: "acquired" }]);
    const result = await acquireSpreadsheetLock(JOB, LOCK.spreadsheetId);
    expect(result).toMatchObject({ status: "acquired", lock: { spreadsheetId: LOCK.spreadsheetId, jobId: JOB.id, claimToken: JOB.claimToken, lockToken: expect.any(String) } });
    expect(mocks.query).toHaveBeenCalledTimes(1);
    const [template, ...params] = mocks.query.mock.calls[0];
    const sql = template.join("?");
    expect(sql).toContain('FOR UPDATE OF j');
    expect(sql).toContain('ON CONFLICT DO NOTHING');
    expect(sql).toContain('j."claimToken" = ?');
    expect(sql).toContain('j."claimedVersion" = ?');
    expect(sql).toContain('s."googleSheetId" = ?');
    expect(params).toContain(JOB.claimToken);
    expect(params).toContain(LOCK.spreadsheetId);
  });

  it("02 | returns busy without an unsafe second acquisition", async () => {
    mocks.query.mockResolvedValue([{ status: "busy" }]);
    expect(await acquireSpreadsheetLock(JOB, LOCK.spreadsheetId)).toEqual({ status: "busy" });
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("03 | rejects stale claim or changed sheet configuration", async () => {
    mocks.query.mockResolvedValue([{ status: "not_eligible" }]);
    expect(await acquireSpreadsheetLock(JOB, LOCK.spreadsheetId)).toEqual({ status: "not_eligible" });
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("04 | rejects malformed lock responses", async () => {
    mocks.query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ status: "unknown" }]);
    await expect(acquireSpreadsheetLock(JOB, LOCK.spreadsheetId)).rejects.toThrow("Invalid spreadsheet lock response");
    await expect(acquireSpreadsheetLock(JOB, LOCK.spreadsheetId)).rejects.toThrow("Invalid spreadsheet lock response");
  });

  it("05 | validates input before DB access", async () => {
    await expect(acquireSpreadsheetLock(JOB, "")).rejects.toThrow("Invalid spreadsheet lock request");
    await expect(acquireSpreadsheetLock({ ...JOB, claimedVersion: 0 }, LOCK.spreadsheetId)).rejects.toThrow("Invalid spreadsheet lock request");
    await expect(releaseSpreadsheetLock({ ...LOCK, lockToken: "" })).rejects.toThrow("Invalid spreadsheet lock handle");
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("06 | releases only the exact held lock", async () => {
    mocks.execute.mockResolvedValue(1);
    expect(await releaseSpreadsheetLock(LOCK)).toBe(true);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    const [template, ...params] = mocks.execute.mock.calls[0];
    expect(template.join("?")).toContain(`AND "state" = 'held'`);
    expect(params).toEqual([LOCK.spreadsheetId, LOCK.jobId, LOCK.claimToken, LOCK.lockToken]);
  });

  it("07 | stale or quarantined lock cannot be released normally", async () => {
    mocks.execute.mockResolvedValue(0);
    expect(await releaseSpreadsheetLock(LOCK)).toBe(false);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });

  it("08 | quarantines uncertain writes without deleting the lock", async () => {
    mocks.execute.mockResolvedValue(1);
    expect(await markSpreadsheetLockForReview(LOCK, "write_outcome_unknown")).toBe(true);
    const [template, ...params] = mocks.execute.mock.calls[0];
    expect(template.join("?")).toContain(`"state" = 'review_required'`);
    expect(template.join("?")).not.toContain("DELETE");
    expect(params).toEqual(["write_outcome_unknown", LOCK.spreadsheetId, LOCK.jobId, LOCK.claimToken, LOCK.lockToken]);
  });

  it("09 | rejects invalid review reasons and reports lost ownership", async () => {
    await expect(markSpreadsheetLockForReview(LOCK, "arbitrary" as SpreadsheetLockReviewReason)).rejects.toThrow("Invalid spreadsheet review reason");
    expect(mocks.execute).not.toHaveBeenCalled();
    mocks.execute.mockResolvedValue(0);
    expect(await markSpreadsheetLockForReview(LOCK, "ownership_lost")).toBe(false);
  });

  it("10 | database failures propagate without fallback or unlock", async () => {
    mocks.query.mockRejectedValue(new Error("Mock DB error"));
    await expect(acquireSpreadsheetLock(JOB, LOCK.spreadsheetId)).rejects.toThrow("Mock DB error");
    expect(mocks.execute).not.toHaveBeenCalled();
    mocks.execute.mockRejectedValue(new Error("Mock DB error"));
    await expect(markSpreadsheetLockForReview(LOCK, "completion_persistence_failed")).rejects.toThrow("Mock DB error");
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });
});
