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
  requestSyncJob,
  requestSyncJobs,
} from "@/services/sync-job-enqueue.service";

type Candidate = {
  id: string;
  applicationId: string;
};

const SCHOOL = "school-1";

describe("Atomic versioned sync enqueue", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("01 | creates one new active job", async () => {
    mocks.queryRaw.mockImplementation(
      async (
        _sql: unknown,
        payload: string,
        schoolId: string,
      ) => {
        const candidates =
          JSON.parse(payload) as Candidate[];

        return candidates.map((candidate) => ({
          ...candidate,
          schoolId,
          requestedVersion: 1,
        }));
      },
    );

    const result = await requestSyncJobs(
      SCHOOL,
      ["app-1"],
    );

    expect(result.newJobs).toBe(1);
    expect(result.alreadyActive).toBe(0);
    expect(result.jobs[0].requestedVersion).toBe(1);

    expect(mocks.queryRaw)
      .toHaveBeenCalledTimes(1);

    const sql = mocks.queryRaw.mock.calls[0][0]
      .join("?");

    expect(sql).toContain(
      'ON CONFLICT ("activeKey")',
    );

    expect(sql).toContain("DO UPDATE SET");
    expect(sql).toContain(
      'j."requestedVersion" + 1',
    );
  });

  it("02 | returns the existing active job ID", async () => {
    mocks.queryRaw.mockResolvedValue([
      {
        id: "existing-job",
        schoolId: SCHOOL,
        applicationId: "app-1",
        requestedVersion: 4,
      },
    ]);

    expect(
      await requestSyncJob(SCHOOL, "app-1"),
    ).toBe("existing-job");

    expect(mocks.queryRaw)
      .toHaveBeenCalledTimes(1);
  });

  it("03 | supports mixed new and existing jobs in one query", async () => {
    mocks.queryRaw.mockImplementation(
      async (
        _sql: unknown,
        payload: string,
        schoolId: string,
      ) => {
        const candidates =
          JSON.parse(payload) as Candidate[];

        expect(
          candidates.map((item) => item.applicationId),
        ).toEqual(["app-1", "app-2", "app-3"]);

        return candidates.map((candidate) => ({
          ...candidate,
          schoolId,
          ...(candidate.applicationId === "app-2"
            ? {
                id: "existing-job-2",
                requestedVersion: 7,
              }
            : {
                requestedVersion: 1,
              }),
        }));
      },
    );

    const result = await requestSyncJobs(
      SCHOOL,
      ["app-3", "app-1", "app-2", "app-2"],
    );

    expect(result.newJobs).toBe(2);
    expect(result.alreadyActive).toBe(1);
    expect(result.jobs).toHaveLength(3);

    expect(mocks.queryRaw)
      .toHaveBeenCalledTimes(1);
  });

  it("04 | skips DB access for an empty batch", async () => {
    expect(
      await requestSyncJobs(SCHOOL, []),
    ).toEqual({
      jobs: [],
      newJobs: 0,
      alreadyActive: 0,
    });

    expect(mocks.queryRaw)
      .not.toHaveBeenCalled();
  });

  it("05 | rejects invalid IDs and oversized batches", async () => {
    await expect(
      requestSyncJobs(SCHOOL, [""]),
    ).rejects.toThrow("Invalid sync application ID");

    await expect(
      requestSyncJobs("", ["app-1"]),
    ).rejects.toThrow("Invalid sync school ID");

    await expect(
      requestSyncJobs(
        SCHOOL,
        Array.from(
          { length: 10_001 },
          (_, i) => `app-${i}`,
        ),
      ),
    ).rejects.toThrow(
      "Sync enqueue batch limit exceeded",
    );

    expect(mocks.queryRaw)
      .not.toHaveBeenCalled();
  });

  it("06 | rejects missing or foreign-school results", async () => {
    mocks.queryRaw.mockResolvedValueOnce([]);

    await expect(
      requestSyncJob(SCHOOL, "app-1"),
    ).rejects.toThrow("result_count_mismatch");

    mocks.queryRaw.mockResolvedValueOnce([
      {
        id: "job-1",
        schoolId: "foreign-school",
        applicationId: "app-1",
        requestedVersion: 1,
      },
    ]);

    await expect(
      requestSyncJob(SCHOOL, "app-1"),
    ).rejects.toThrow("invalid_result");
  });

  it("07 | propagates DB failures without unsafe fallback", async () => {
    mocks.queryRaw.mockRejectedValue(
      new Error("Mock database failure"),
    );

    await expect(
      requestSyncJob(SCHOOL, "app-1"),
    ).rejects.toThrow("Mock database failure");

    expect(mocks.queryRaw)
      .toHaveBeenCalledTimes(1);
  });
});
