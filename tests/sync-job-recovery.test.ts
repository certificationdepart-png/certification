import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ transaction: vi.fn(), query: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $transaction: mocks.transaction } }));

import { recoverStaleUnlockedSyncJobs } from "@/services/sync-job-recovery.service";

const CANDIDATE = { id: "job-1", schoolId: "school-1", claimToken: "old-token" };
const RECOVERED = { id: "job-1", schoolId: "school-1" };
function sql(index: number): string { return mocks.query.mock.calls[index][0].join("?"); }

describe("Stale unlocked sync job recovery", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.transaction.mockImplementation(async (work: (tx: { $queryRaw: typeof mocks.query }) => Promise<unknown>) => work({ $queryRaw: mocks.query }));
    mocks.query.mockResolvedValueOnce([CANDIDATE]).mockResolvedValueOnce([RECOVERED]);
  });

  it("01 | locks candidates before checking locks again in a fresh snapshot", async () => {
    expect(await recoverStaleUnlockedSyncJobs()).toEqual([RECOVERED]);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "ReadCommitted", maxWait: 5_000, timeout: 10_000 });
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(sql(0)).toContain("FOR UPDATE OF j SKIP LOCKED");
    expect(sql(0)).toContain('j."status" = \'processing\'');
    expect(sql(0)).toContain('j."claimToken" IS NOT NULL');
    expect(sql(0)).toContain('j."claimedVersion" IS NOT NULL');
    expect(sql(0)).toContain('"processingStartedAt" <=');
    expect(mocks.query.mock.calls[0].slice(1)).toEqual([15, 20]);
    for (const i of [0, 1]) {
      expect(sql(i)).toContain("NOT EXISTS");
      expect(sql(i)).toContain('public."SpreadsheetSyncLock"');
      expect(sql(i)).toContain('l."jobId" = j."id"');
    }
    expect(sql(1)).toContain('j."claimToken" = c."claimToken"');
    expect(mocks.query.mock.calls[1][1]).toBe(JSON.stringify([CANDIDATE]));
  });

  it("02 | performs no update if no eligible candidate exists", async () => {
    mocks.query.mockReset().mockResolvedValueOnce([]);
    expect(await recoverStaleUnlockedSyncJobs()).toEqual([]);
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });

  it("03 | preserves a job when a lock appears between statements", async () => {
    mocks.query.mockReset().mockResolvedValueOnce([CANDIDATE]).mockResolvedValueOnce([]);
    expect(await recoverStaleUnlockedSyncJobs()).toEqual([]);
    expect(sql(1)).toContain('FROM public."SpreadsheetSyncLock"');
    expect(mocks.query).toHaveBeenCalledTimes(2);
  });

  it("04 | clears the stale execution without changing attempts, version or active key", async () => {
    await recoverStaleUnlockedSyncJobs(5);
    const update = sql(1);
    const assignments = update.slice(update.indexOf('SET "status"'), update.indexOf('FROM candidates AS c'));
    expect(assignments).toContain('"status" = \'pending\'');
    expect(assignments).toContain('"claimToken" = NULL');
    expect(assignments).toContain('"claimedVersion" = NULL');
    expect(assignments).toContain('"processingStartedAt" = NULL');
    expect(assignments).toContain('"completedAt" = NULL');
    expect(assignments).toContain('GREATEST(j."nextAttemptAt"');
    expect(assignments).not.toContain('"attemptCount"');
    expect(assignments).not.toContain('"requestedVersion"');
    expect(assignments).not.toContain('"activeKey"');
    expect(update).not.toContain("DELETE");
    expect(mocks.query.mock.calls[0].slice(1)).toEqual([15, 5]);
  });

  it("05 | rejects invalid batch limits before DB access", async () => {
    for (const limit of [0, 21, 1.5, NaN]) {
      await expect(recoverStaleUnlockedSyncJobs(limit)).rejects.toThrow("Invalid sync recovery batch limit");
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("06 | rejects invalid candidates before the update", async () => {
    mocks.query.mockReset().mockResolvedValueOnce([{ ...CANDIDATE, claimToken: null }]);
    await expect(recoverStaleUnlockedSyncJobs()).rejects.toThrow("Invalid sync recovery candidates");
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });

  it("07 | rejects an unexpected result inside the transaction", async () => {
    mocks.query.mockReset().mockResolvedValueOnce([CANDIDATE]).mockResolvedValueOnce([{ ...RECOVERED, id: "other-job" }]);
    await expect(recoverStaleUnlockedSyncJobs()).rejects.toThrow("Invalid sync recovery result");
  });

  it("08 | propagates DB failures without fallback or unlock", async () => {
    mocks.query.mockReset().mockResolvedValueOnce([CANDIDATE]).mockRejectedValueOnce(new Error("Mock database failure"));
    await expect(recoverStaleUnlockedSyncJobs()).rejects.toThrow("Mock database failure");
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.query).toHaveBeenCalledTimes(2);
  });
});
