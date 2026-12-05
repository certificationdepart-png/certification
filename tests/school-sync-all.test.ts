import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(), findSchool: vi.fn(), findApplications: vi.fn(), requestJobs: vi.fn(), processOne: vi.fn(),
}));
vi.mock("@/lib/api-auth", () => ({ requireApiSession: mocks.authorize }));
vi.mock("@/lib/api-response", () => ({ handleRouteError: () => Response.json({ error: "Mock route error" }, { status: 500 }) }));
vi.mock("@/lib/api-validation", () => ({ idParamSchema: { parse: (value: unknown) => value } }));
vi.mock("@/lib/db", () => ({ prisma: { school: { findUnique: mocks.findSchool }, application: { findMany: mocks.findApplications } } }));
vi.mock("@/services/google-sheets-sync.service", () => ({ processOneSyncJobForSchool: mocks.processOne }));
vi.mock("@/services/sync-job-enqueue.service", () => ({ requestSyncJobs: mocks.requestJobs, MAX_SYNC_ENQUEUE_APPLICATIONS: 10_000 }));

import { POST } from "@/app/api/schools/[id]/sync-all/route";
const SCHOOL = "school-1";
function requestSync() {
  return POST(new Request("https://example.invalid/api/schools/school-1/sync-all", { method: "POST" }), { params: Promise.resolve({ id: SCHOOL }) });
}
function apps(count: number) {
  return Array.from({ length: count }, (_, i) => ({ id: `app-${i + 1}` }));
}

describe("Safe school Sync All", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useRealTimers();
    mocks.authorize.mockResolvedValue({});
    mocks.findSchool.mockResolvedValue({ id: SCHOOL });
    mocks.findApplications.mockResolvedValue(apps(1));
    mocks.requestJobs.mockImplementation(async (_school: string, ids: string[]) => ({ newJobs: ids.length, alreadyActive: 0, jobs: [] }));
    mocks.processOne.mockResolvedValue(false);
  });

  it("01 | atomically requests all applications and reports new and existing jobs", async () => {
    mocks.findApplications.mockResolvedValue(apps(3));
    mocks.requestJobs.mockResolvedValue({ newJobs: 2, alreadyActive: 1, jobs: [] });
    const response = await requestSync();
    expect(response.status).toBe(200);
    expect(mocks.requestJobs).toHaveBeenCalledTimes(1);
    expect(mocks.requestJobs).toHaveBeenCalledWith(SCHOOL, ["app-1", "app-2", "app-3"]);
    expect(await response.json()).toMatchObject({ ok: true, enqueued: 3, newJobs: 2, alreadyActive: 1, alreadyPending: 1 });
  });

  it("02 | reuses active jobs rather than creating duplicates", async () => {
    mocks.findApplications.mockResolvedValue(apps(2));
    mocks.requestJobs.mockResolvedValue({ newJobs: 0, alreadyActive: 2, jobs: [] });
    const response = await requestSync();
    expect(mocks.requestJobs).toHaveBeenCalledTimes(1);
    expect(mocks.requestJobs).toHaveBeenCalledWith(SCHOOL, ["app-1", "app-2"]);
    expect(await response.json()).toMatchObject({ enqueued: 2, newJobs: 0, alreadyActive: 2 });
  });

  it("03 | queues all applications but processes only 20", async () => {
    mocks.findApplications.mockResolvedValue(apps(100));
    mocks.processOne.mockResolvedValue(true);
    const response = await requestSync();
    expect(mocks.requestJobs).toHaveBeenCalledWith(SCHOOL, apps(100).map(a => a.id));
    expect(mocks.processOne).toHaveBeenCalledTimes(20);
    expect(mocks.processOne).toHaveBeenCalledWith(SCHOOL);
    expect(await response.json()).toMatchObject({ enqueued: 100, newJobs: 100, processed: 20, attempted: 20, stopReason: "job_limit" });
  });

  it("04 | stops processing when quota is deferred", async () => {
    mocks.processOne.mockResolvedValueOnce(true).mockRejectedValueOnce(Object.assign(new Error("Mock quota deferral"), { code: "SHEETS_LOCAL_QUOTA_DEFERRED" }));
    const response = await requestSync();
    expect(response.status).toBe(200);
    expect(mocks.processOne).toHaveBeenCalledTimes(2);
    expect(await response.json()).toMatchObject({ ok: true, processed: 1, attempted: 2, stopReason: "quota_deferred" });
  });

  it("05 | does not start more work after the deadline", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      mocks.processOne.mockImplementation(async () => { vi.setSystemTime(31_000); return true; });
      const response = await requestSync();
      expect(mocks.processOne).toHaveBeenCalledTimes(1);
      expect(await response.json()).toMatchObject({ processed: 1, stopReason: "time_budget" });
    } finally { vi.useRealTimers(); }
  });

  it("06 | rejects oversized requests before creating jobs", async () => {
    mocks.findApplications.mockResolvedValue(apps(10_001));
    const response = await requestSync();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "SCHOOL_SYNC_BATCH_LIMIT", limit: 10_000 });
    expect(mocks.requestJobs).not.toHaveBeenCalled();
    expect(mocks.processOne).not.toHaveBeenCalled();
  });

  it("07 | performs no writes for a missing school", async () => {
    mocks.findSchool.mockResolvedValue(null);
    expect((await requestSync()).status).toBe(404);
    expect(mocks.findApplications).not.toHaveBeenCalled();
    expect(mocks.requestJobs).not.toHaveBeenCalled();
    expect(mocks.processOne).not.toHaveBeenCalled();
  });

  it("08 | checks authorization before database access", async () => {
    mocks.authorize.mockRejectedValue(new Error("Mock authorization failure"));
    await requestSync();
    expect(mocks.authorize).toHaveBeenCalledTimes(1);
    expect(mocks.findSchool).not.toHaveBeenCalled();
    expect(mocks.requestJobs).not.toHaveBeenCalled();
    expect(mocks.processOne).not.toHaveBeenCalled();
  });

  it("09 | stops safely if atomic job request fails", async () => {
    mocks.requestJobs.mockRejectedValue(new Error("Mock database write failure"));
    expect((await requestSync()).status).toBe(500);
    expect(mocks.processOne).not.toHaveBeenCalled();
  });

  it("10 | returns an explicit infrastructure stop reason", async () => {
    mocks.processOne.mockRejectedValue(new Error("Mock infrastructure failure"));
    const response = await requestSync();
    expect(mocks.processOne).toHaveBeenCalledTimes(1);
    expect(await response.json()).toMatchObject({ processed: 0, attempted: 1, stopReason: "infrastructure_error" });
  });
});

vi.mock("@/services/system-log.service", () => ({ tryWriteSystemLog: vi.fn().mockResolvedValue(true) }));

it("records the school summary without changing a successful response", async () => {
  const { tryWriteSystemLog } = await import("@/services/system-log.service");
  vi.mocked(tryWriteSystemLog).mockClear();
  vi.mocked(tryWriteSystemLog).mockResolvedValue(true);
  mocks.authorize.mockResolvedValue({});
  mocks.findSchool.mockResolvedValue({ id: SCHOOL });
  mocks.findApplications.mockResolvedValue(apps(1));
  mocks.requestJobs.mockResolvedValue({ newJobs: 1, alreadyActive: 0, jobs: [] });
  mocks.processOne.mockResolvedValue(false);
  expect((await requestSync()).status).toBe(200);
  expect(tryWriteSystemLog).toHaveBeenCalledWith(expect.objectContaining({ event: "SYNC_BATCH_COMPLETED", schoolId: SCHOOL, processed: 0 }));
});
