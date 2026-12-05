import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $executeRaw: mocks.create } }));
import { createSystemLogRunId, writeSystemLog, tryWriteSystemLog, type SystemLogInput } from "@/services/system-log.service";

const INPUT: SystemLogInput = { runId: "00000000-0000-4000-8000-000000000001", event: "SYNC_BATCH_COMPLETED" };

describe("Permanent structured system log", () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.create.mockResolvedValue(1); });
  it("01 | generates distinct run IDs", () => {
    const a = createSystemLogRunId();
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(a).not.toBe(createSystemLogRunId());
  });
  it("02 | writes one structured event with numeric metrics", async () => {
    const id = await writeSystemLog({ ...INPUT, schoolId: "school-1", durationMs: 10, processed: 2, pending: 0, apiReads: 3, apiWrites: 1, count: 2, stopReason: "job_limit" });
    expect(mocks.create).toHaveBeenCalledTimes(1);
    const [sql, ...args] = mocks.create.mock.calls[0];
    expect((sql as string[]).join("?")).toContain('INSERT INTO public."SystemLog"');
    expect((sql as string[]).join("?")).toContain('clock_timestamp()');
    expect(args).toEqual([id, INPUT.runId, INPUT.event, "sync", "info", "school-1", 10, 2, 0, 3, 1, 2, null, "job_limit"]);
  });
  it("03 | assigns critical severity from the event allowlist", async () => {
    await writeSystemLog({ ...INPUT, event: "LOCK_REVIEW_REQUIRED", errorCode: "UNKNOWN_OUTCOME" });
    expect(mocks.create.mock.calls[0].slice(1)).toEqual([expect.any(String), INPUT.runId, "LOCK_REVIEW_REQUIRED", "sheets", "critical", null, null, null, null, null, null, null, "UNKNOWN_OUTCOME", null]);
  });
  it("04 | supports global events and distinguishes absent metrics from zero", async () => {
    await writeSystemLog({ ...INPUT, processed: 0 });
    expect(mocks.create.mock.calls[0].slice(1)).toEqual([expect.any(String), INPUT.runId, INPUT.event, "sync", "info", null, null, 0, null, null, null, null, null, null]);
  });
  it("05 | rejects unrecognized fields including raw error and payload", async () => {
    for (const field of ["message", "token", "details", "payload", "email", "level"]) {
      await expect(writeSystemLog({ ...INPUT, [field]: "private" })).rejects.toThrow("INVALID_SYSTEM_LOG_INPUT");
    }
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it("06 | rejects arbitrary and inherited event names", async () => {
    for (const event of ["arbitrary", "toString", "__proto__"]) {
      await expect(writeSystemLog({ ...INPUT, event } as SystemLogInput)).rejects.toThrow("INVALID_SYSTEM_LOG_IDENTITY");
    }
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it("07 | rejects invalid run and school identifiers", async () => {
    await expect(writeSystemLog({ ...INPUT, runId: "invalid" })).rejects.toThrow("INVALID_SYSTEM_LOG_IDENTITY");
    await expect(writeSystemLog({ ...INPUT, schoolId: "private@example.invalid" })).rejects.toThrow("INVALID_SYSTEM_LOG_SCHOOL");
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it("08 | rejects invalid metrics before database access", async () => {
    for (const value of [-1, NaN, Infinity, 1.5, 2_147_483_648]) {
      await expect(writeSystemLog({ ...INPUT, apiReads: value })).rejects.toThrow("INVALID_SYSTEM_LOG_METRIC");
    }
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it("09 | accepts only enumerated error and stop codes", async () => {
    await expect(writeSystemLog({ ...INPUT, errorCode: "private" } as unknown as SystemLogInput)).rejects.toThrow("INVALID_SYSTEM_LOG_ERROR_CODE");
    await expect(writeSystemLog({ ...INPUT, stopReason: "private" } as unknown as SystemLogInput)).rejects.toThrow("INVALID_SYSTEM_LOG_STOP_REASON");
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it("10 | strict writer propagates storage failure without repeating the write", async () => {
    mocks.create.mockRejectedValueOnce(new Error("storage failed"));
    await expect(writeSystemLog(INPUT)).rejects.toThrow("storage failed");
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });
  it("11 | best effort reports sanitized failure and does not retry", async () => {
    mocks.create.mockRejectedValueOnce(new Error("private credentials"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await tryWriteSystemLog(INPUT)).toBe(false);
      expect(spy).toHaveBeenCalledExactlyOnceWith("CERTIFICATION_SYSTEM_LOG_WRITE_FAILED");
      expect(mocks.create).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });
  it("12 | best effort returns true only when stored", async () => {
    expect(await tryWriteSystemLog(INPUT)).toBe(true);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });
});
