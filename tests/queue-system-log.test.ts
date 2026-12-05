import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock("@/services/system-log.service", () => ({ tryWriteSystemLog: mocks.write }));
import { createQueueLogRunId, recordQueueBatch } from "@/services/queue-system-log.service";
import type { QueueBatchResult } from "@/services/sync-queue-runner.service";
const runId = "12345678-1234-1234-1234-123456789abc";
const result: QueueBatchResult = { processed: 4, attempted: 6, recordedFailures: 1, stopReason: "empty_or_unavailable" };
const base = { runId, queue: "sync" as const, result, durationMs: 123 };
describe("Persistent queue summaries", () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.write.mockResolvedValue(true); });
  it("01 | uses unique run identifiers", () => {
    const a = createQueueLogRunId();
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(createQueueLogRunId()).not.toBe(a);
  });
  it("02 | logs one aggregate with actual results", async () => {
    await recordQueueBatch(base);
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(mocks.write).toHaveBeenCalledWith({ runId, schoolId: undefined, event: "SYNC_BATCH_COMPLETED", stopReason: "empty_or_unavailable", durationMs: 123, processed: 4, count: 1 });
  });
  it("03 | identifies outbox and manual school", async () => {
    await recordQueueBatch({ ...base, queue: "outbox" });
    await recordQueueBatch({ ...base, schoolId: "school-1" });
    expect(mocks.write).toHaveBeenNthCalledWith(1, expect.objectContaining({ event: "OUTBOX_BATCH_COMPLETED", runId }));
    expect(mocks.write).toHaveBeenNthCalledWith(2, expect.objectContaining({ event: "SYNC_BATCH_COMPLETED", runId, schoolId: "school-1" }));
  });
  it("04 | records quota deferral without declaring job failure", async () => {
    await recordQueueBatch({ ...base, result: { ...result, recordedFailures: 0, stopReason: "quota_deferred" } });
    expect(mocks.write).toHaveBeenCalledTimes(2);
    expect(mocks.write).toHaveBeenNthCalledWith(2, expect.objectContaining({ event: "SHEETS_QUOTA_DEFERRED" }));
  });
  it("05 | records infrastructure error using fixed code", async () => {
    await recordQueueBatch({ ...base, result: { ...result, stopReason: "infrastructure_error" } });
    expect(mocks.write).toHaveBeenNthCalledWith(2, expect.objectContaining({ event: "QUEUE_INFRASTRUCTURE_ERROR", errorCode: "UNEXPECTED_ERROR" }));
  });
  it("06 | never guesses pending or API counts", async () => {
    await recordQueueBatch({ ...base, result: { ...result, stopReason: "job_limit" } });
    const event = mocks.write.mock.calls[0][0];
    for (const name of ["pending", "apiReads", "apiWrites", "attempted"]) expect(event).not.toHaveProperty(name);
  });
  it("07 | a failed log never prevents another log or throws", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mocks.write.mockRejectedValueOnce(new Error("SECRET_MUST_NOT_BE_LOGGED"));
      await expect(recordQueueBatch({ ...base, result: { ...result, stopReason: "infrastructure_error" } })).resolves.toBeUndefined();
      expect(mocks.write).toHaveBeenCalledTimes(2);
      expect(spy).toHaveBeenCalledWith("CERTIFICATION_QUEUE_LOG_FAILED");
      expect(JSON.stringify(spy.mock.calls)).not.toContain("SECRET_MUST_NOT_BE_LOGGED");
    } finally { spy.mockRestore(); }
  });
  it("08 | false from the best effort writer never changes the batch", async () => {
    mocks.write.mockResolvedValue(false);
    await expect(recordQueueBatch(base)).resolves.toBeUndefined();
    expect(mocks.write).toHaveBeenCalledTimes(1);
  });
});
