import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    $queryRaw: mocks.queryRaw,
  },
}));

import {
  claimVersionedSyncJob,
  finishVersionedSyncJob,
  type ClaimedSyncJob,
} from "@/services/sync-job-lifecycle.service";

const JOB: ClaimedSyncJob = {
  id: "job-1",
  schoolId: "school-1",
  applicationId: "app-1",
  attemptCount: 0,
  claimedVersion: 1,
  claimToken: "worker-token-1",
};

const RETRY_AT = new Date(
  "2026-12-04T16:00:00Z",
);

describe("Atomic versioned job lifecycle", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("01 | claims a job in one atomic query", async () => {
    mocks.queryRaw.mockImplementation(
      async (
        _sql: unknown,
        jobId: string,
        schoolId: string,
        claimToken: string,
      ) => [{
        ...JOB,
        id: jobId,
        schoolId,
        claimToken,
      }],
    );

    const result = await claimVersionedSyncJob({
      jobId: JOB.id,
      schoolId: JOB.schoolId,
    });

    expect(result).toMatchObject({
      id: JOB.id,
      schoolId: JOB.schoolId,
      claimedVersion: 1,
    });

    expect(result?.claimToken)
      .not.toBe(JOB.claimToken);

    expect(mocks.queryRaw)
      .toHaveBeenCalledTimes(1);

    const sql =
      mocks.queryRaw.mock.calls[0][0].join("?");

    expect(sql).toContain("SKIP LOCKED");
    expect(sql).toContain(
      '"claimedVersion" = j."requestedVersion"',
    );
    expect(sql).toContain('"nextAttemptAt"');
  });

  it("02 | returns null when no job can be claimed", async () => {
    mocks.queryRaw.mockResolvedValue([]);

    expect(await claimVersionedSyncJob())
      .toBeNull();

    expect(mocks.queryRaw)
      .toHaveBeenCalledTimes(1);
  });

  it("03 | rejects a claim with an unexpected token", async () => {
    mocks.queryRaw.mockResolvedValue([JOB]);

    await expect(
      claimVersionedSyncJob({
        jobId: JOB.id,
      }),
    ).rejects.toThrow("Invalid sync claim response");
  });

  it("04 | accepts completion of the current version", async () => {
    mocks.queryRaw.mockResolvedValue([{
      id: JOB.id,
      status: "completed",
      requestedVersion: 1,
      attemptCount: 1,
    }]);

    const result = await finishVersionedSyncJob(
      JOB,
      { kind: "success" },
    );

    expect(result?.status).toBe("completed");

    const sql =
      mocks.queryRaw.mock.calls[0][0].join("?");

    expect(sql).toContain(
      'j."claimToken" = ?',
    );

    expect(sql).toContain(
      'j."requestedVersion" <> j."claimedVersion"',
    );

    expect(
      mocks.queryRaw.mock.calls[0].slice(1),
    ).toContain(JOB.claimToken);

    expect(mocks.queryRaw)
      .toHaveBeenCalledTimes(1);
  });

  it("05 | keeps a newer requested version pending", async () => {
    mocks.queryRaw.mockResolvedValue([{
      id: JOB.id,
      status: "pending",
      requestedVersion: 2,
      attemptCount: 0,
    }]);

    const result = await finishVersionedSyncJob(
      JOB,
      { kind: "success" },
    );

    expect(result).toMatchObject({
      status: "pending",
      requestedVersion: 2,
      attemptCount: 0,
    });
  });

  it("06 | rejects terminal status for a superseded version", async () => {
    mocks.queryRaw.mockResolvedValue([{
      id: JOB.id,
      status: "completed",
      requestedVersion: 2,
      attemptCount: 1,
    }]);

    await expect(
      finishVersionedSyncJob(
        JOB,
        { kind: "success" },
      ),
    ).rejects.toThrow(
      "Invalid sync completion response",
    );
  });

  it("07 | defers quota without consuming an attempt", async () => {
    mocks.queryRaw.mockResolvedValue([{
      id: JOB.id,
      status: "pending",
      requestedVersion: 1,
      attemptCount: 3,
    }]);

    const result = await finishVersionedSyncJob(
      { ...JOB, attemptCount: 3 },
      {
        kind: "deferred",
        retryAt: RETRY_AT,
      },
    );

    expect(result).toMatchObject({
      status: "pending",
      attemptCount: 3,
    });

    const args =
      mocks.queryRaw.mock.calls[0].slice(1);

    expect(args).toContain("deferred");
    expect(args).toContain(RETRY_AT.toISOString());

    expect(args).toContain(
      "SHEETS_LOCAL_QUOTA_DEFERRED",
    );
  });

  it("08 | does not complete a job after ownership is lost", async () => {
    mocks.queryRaw.mockResolvedValue([]);

    const result = await finishVersionedSyncJob(
      JOB,
      { kind: "success" },
    );

    expect(result).toBeNull();

    expect(mocks.queryRaw)
      .toHaveBeenCalledTimes(1);
  });

  it("09 | records terminal failures in the same SQL operation", async () => {
    mocks.queryRaw.mockResolvedValue([{
      id: JOB.id,
      status: "failed",
      requestedVersion: 1,
      attemptCount: 5,
    }]);

    const result = await finishVersionedSyncJob(
      { ...JOB, attemptCount: 4 },
      {
        kind: "failure",
        message: "Mock sync failure",
        retryAt: RETRY_AT,
      },
    );

    expect(result?.status).toBe("failed");

    const sql =
      mocks.queryRaw.mock.calls[0][0].join("?");

    expect(sql).toContain(
      'INSERT INTO public."SyncError"',
    );

    expect(sql).toContain(
      `WHERE u."status" = 'failed'`,
    );

    expect(mocks.queryRaw)
      .toHaveBeenCalledTimes(1);
  });

  it("10 | rejects an invalid retry time before DB access", async () => {
    await expect(
      finishVersionedSyncJob(
        JOB,
        {
          kind: "deferred",
          retryAt: new Date("invalid"),
        },
      ),
    ).rejects.toThrow("Invalid sync retry time");

    expect(mocks.queryRaw)
      .not.toHaveBeenCalled();
  });

  it("11 | propagates database failure without unsafe fallback", async () => {
    mocks.queryRaw.mockRejectedValue(
      new Error("Mock database failure"),
    );

    await expect(
      finishVersionedSyncJob(
        JOB,
        { kind: "success" },
      ),
    ).rejects.toThrow("Mock database failure");

    expect(mocks.queryRaw)
      .toHaveBeenCalledTimes(1);
  });
});
