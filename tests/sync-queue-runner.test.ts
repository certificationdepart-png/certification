import { describe, expect, it, vi } from "vitest";

import {
  processSyncQueues,
  processQueueBatch,
} from "@/services/sync-queue-runner.service";

import {
  QueueAttemptRecordedError,
} from "@/services/sync-queue-errors";

describe("sync queue runner", () => {
  it("processes outbox-created sync jobs in the same run", async () => {
    const calls: string[] = [];
    let outboxCalls = 0;
    let syncCalls = 0;

    const result = await processSyncQueues({
      maxJobs: 20,
      processOneOutboxEvent: vi.fn(async () => {
        if (outboxCalls > 0) return false;
        outboxCalls += 1;
        calls.push("outbox");
        return true;
      }),
      processOneSyncJob: vi.fn(async () => {
        if (!calls.includes("outbox") || syncCalls > 0) return false;
        syncCalls += 1;
        calls.push("sync");
        return true;
      }),
    });

    expect(calls).toEqual(["outbox", "sync"]);
    expect(result).toEqual({ processed: 1, processedOutbox: 1 });
  });

  it("respects maxJobs independently for outbox and sync queues", async () => {
    const processOneOutboxEvent = vi.fn(async () => true);
    const processOneSyncJob = vi.fn(async () => true);

    const result = await processSyncQueues({
      maxJobs: 3,
      processOneOutboxEvent,
      processOneSyncJob,
    });

    expect(processOneOutboxEvent).toHaveBeenCalledTimes(3);
    expect(processOneSyncJob).toHaveBeenCalledTimes(3);
    expect(result).toEqual({ processed: 3, processedOutbox: 3 });
  });

  it("still drains existing sync jobs when outbox processing throws", async () => {
    const calls: string[] = [];
    let syncCalls = 0;

    const result = await processSyncQueues({
      maxJobs: 20,
      processOneOutboxEvent: vi.fn(async () => {
        calls.push("outbox-error");
        throw new Error("temporary outbox failure");
      }),
      processOneSyncJob: vi.fn(async () => {
        if (syncCalls > 0) return false;
        syncCalls += 1;
        calls.push("sync");
        return true;
      }),
    });

    expect(calls).toEqual(["outbox-error", "sync"]);
    expect(result).toEqual({ processed: 1, processedOutbox: 0 });
  });

  it("does not process sync when both queues are empty", async () => {
    const processOneOutboxEvent = vi.fn(async () => false);
    const processOneSyncJob = vi.fn(async () => false);

    const result = await processSyncQueues({
      processOneOutboxEvent,
      processOneSyncJob,
    });

    expect(processOneOutboxEvent).toHaveBeenCalledTimes(1);
    expect(processOneSyncJob).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ processed: 0, processedOutbox: 0 });
  });
});

describe("bounded queue batch", () => {
  it("continues after a recorded individual failure", async () => {
    const processOne = vi.fn()
      .mockRejectedValueOnce(
        new QueueAttemptRecordedError(
          new Error("Mock row conflict"),
        ),
      )
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    const result = await processQueueBatch({
      processOne,
      maxJobs: 5,
      deadlineAt: 30_000,
      now: () => 0,
    });

    expect(result).toEqual({
      processed: 1,
      attempted: 3,
      recordedFailures: 1,
      stopReason: "empty_or_unavailable",
    });
  });

  it("stops immediately when quota is deferred", async () => {
    const error = Object.assign(
      new Error("Mock quota deferral"),
      { code: "SHEETS_LOCAL_QUOTA_DEFERRED" },
    );

    const processOne = vi.fn()
      .mockRejectedValueOnce(error);

    const result = await processQueueBatch({
      processOne,
      maxJobs: 20,
      deadlineAt: 30_000,
      now: () => 0,
    });

    expect(result.stopReason).toBe("quota_deferred");
    expect(result.attempted).toBe(1);
    expect(result.recordedFailures).toBe(0);
    expect(processOne).toHaveBeenCalledTimes(1);
  });

  it("stops on unknown infrastructure failure", async () => {
    const processOne = vi.fn()
      .mockRejectedValueOnce(
        new Error("Mock database failure"),
      );

    const result = await processQueueBatch({
      processOne,
      maxJobs: 20,
      deadlineAt: 30_000,
      now: () => 0,
    });

    expect(result.stopReason)
      .toBe("infrastructure_error");

    expect(result.processed).toBe(0);
    expect(processOne).toHaveBeenCalledTimes(1);
  });

  it("does not start a job after the time budget", async () => {
    const processOne = vi.fn()
      .mockResolvedValue(true);

    const result = await processQueueBatch({
      processOne,
      maxJobs: 20,
      deadlineAt: 30_000,
      now: () => 30_000,
    });

    expect(result.stopReason).toBe("time_budget");
    expect(result.attempted).toBe(0);
    expect(processOne).not.toHaveBeenCalled();
  });

  it("finishes a running operation but starts no further job", async () => {
    let clock = 0;

    const processOne = vi.fn(async () => {
      clock += 31_000;
      return true;
    });

    const result = await processQueueBatch({
      processOne,
      maxJobs: 20,
      deadlineAt: 30_000,
      now: () => clock,
    });

    expect(result.processed).toBe(1);
    expect(result.attempted).toBe(1);
    expect(result.stopReason).toBe("time_budget");
  });

  it("counts failed attempts against the batch limit", async () => {
    const processOne = vi.fn()
      .mockRejectedValue(
        new QueueAttemptRecordedError(
          new Error("Mock recorded failure"),
        ),
      );

    const result = await processQueueBatch({
      processOne,
      maxJobs: 3,
      deadlineAt: 30_000,
      now: () => 0,
    });

    expect(result).toEqual({
      processed: 0,
      attempted: 3,
      recordedFailures: 3,
      stopReason: "job_limit",
    });
  });

  it("rejects an excessive batch limit", async () => {
    const processOne = vi.fn();

    await expect(
      processQueueBatch({
        processOne,
        maxJobs: 1000,
        deadlineAt: 30_000,
        now: () => 0,
      }),
    ).rejects.toThrow("Invalid queue batch limits");

    expect(processOne).not.toHaveBeenCalled();
  });

  it("continues sync when the Outbox time budget expires", async () => {
    vi.useFakeTimers();

    try {
      vi.setSystemTime(0);

      const processOneOutboxEvent = vi.fn(async () => {
        vi.setSystemTime(11_000);
        return true;
      });

      const processOneSyncJob = vi.fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      const result = await processSyncQueues({
        maxJobs: 20,
        processOneOutboxEvent,
        processOneSyncJob,
      });

      expect(result).toEqual({
        processed: 1,
        processedOutbox: 1,
      });

      expect(processOneOutboxEvent)
        .toHaveBeenCalledTimes(1);

      expect(processOneSyncJob)
        .toHaveBeenCalledTimes(2);

    } finally {
      vi.useRealTimers();
    }
  });
});


it("continues the queue after a durable spreadsheet busy deferral", async () => {
  const { processQueueBatch } = await import("@/services/sync-queue-runner.service");
  const { QueueJobDeferredError } = await import("@/services/sync-queue-errors");
  const processOne = vi.fn().mockRejectedValueOnce(new QueueJobDeferredError()).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const result = await processQueueBatch({ processOne, maxJobs: 5, deadlineAt: 100, now: () => 0 });
  expect(result).toMatchObject({ attempted: 3, processed: 1, recordedFailures: 0, stopReason: "empty_or_unavailable" });
});

vi.mock("@/services/system-log.service", () => ({ tryWriteSystemLog: vi.fn().mockResolvedValue(true) }));
