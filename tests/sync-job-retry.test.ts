import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), find: vi.fn(), enqueue: vi.fn(), process: vi.fn(), update: vi.fn() }));
vi.mock("@/lib/api-auth", () => ({ requireApiSession: mocks.auth }));
vi.mock("@/lib/api-response", () => ({ handleRouteError: () => Response.json({ error: "Mock route error" }, { status: 500 }) }));
vi.mock("@/lib/db", () => ({ prisma: { syncJob: { findUnique: mocks.find, update: mocks.update } } }));
vi.mock("@/services/google-sheets-sync.service", () => ({ enqueueSyncJob: mocks.enqueue, processSyncJobById: mocks.process }));
import { POST } from "@/app/api/sync/jobs/[id]/retry/route";

const JOB = { id: "old-job", schoolId: "school-1", applicationId: "app-1", application: { schoolId: "school-1" } };
function run() {
  return POST(new Request("https://example.invalid/api/sync/jobs/old-job/retry", { method: "POST" }), { params: Promise.resolve({ id: JOB.id }) });
}

describe("Versioned manual retry", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.auth.mockResolvedValue({});
    mocks.find.mockResolvedValue({ ...JOB, status: "failed" });
    mocks.enqueue.mockResolvedValue("active-job");
    mocks.process.mockResolvedValue(true);
  });

  it.each(["failed", "completed"])("preserves historical %s jobs", async (status) => {
    mocks.find.mockResolvedValue({ ...JOB, status });
    const response = await run();
    expect(response.status).toBe(200);
    expect(mocks.enqueue).toHaveBeenCalledWith(JOB.schoolId, JOB.applicationId);
    expect(mocks.process).toHaveBeenCalledWith("active-job");
    expect(mocks.update).not.toHaveBeenCalled();
    expect(await response.json()).toEqual({ ok: true, processed: true, jobId: "active-job" });
  });

  it.each(["pending", "processing"])("does not reset %s jobs or bypass claim eligibility", async (status) => {
    mocks.find.mockResolvedValue({ ...JOB, status });
    mocks.process.mockResolvedValue(false);
    const response = await run();
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.process).toHaveBeenCalledWith(JOB.id);
    expect(await response.json()).toEqual({ ok: true, processed: false, jobId: JOB.id });
  });

  it("rejects missing jobs", async () => {
    mocks.find.mockResolvedValue(null);
    expect((await run()).status).toBe(404);
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.process).not.toHaveBeenCalled();
  });

  it("rejects inconsistent school ownership", async () => {
    mocks.find.mockResolvedValue({ ...JOB, status: "failed", application: { schoolId: "other" } });
    expect((await run()).status).toBe(409);
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.process).not.toHaveBeenCalled();
  });

  it("rejects unsupported states", async () => {
    mocks.find.mockResolvedValue({ ...JOB, status: "other" });
    expect((await run()).status).toBe(409);
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.process).not.toHaveBeenCalled();
  });

  it("checks authorization first", async () => {
    mocks.auth.mockRejectedValue(new Error("Mock authorization failure"));
    expect((await run()).status).toBe(500);
    expect(mocks.find).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("does not claim when enqueue fails", async () => {
    mocks.enqueue.mockRejectedValue(new Error("Mock enqueue failure"));
    expect((await run()).status).toBe(500);
    expect(mocks.process).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("returns active ID when immediate processing fails", async () => {
    mocks.process.mockRejectedValue(new Error("Mock processing failure"));
    const response = await run();
    expect(await response.json()).toEqual({ ok: true, processed: false, jobId: "active-job" });
    expect(mocks.update).not.toHaveBeenCalled();
  });
});
