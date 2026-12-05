import { createQueueLogRunId, recordQueueBatch } from "@/services/queue-system-log.service";
import {
  QueueAttemptRecordedError,
  QueueJobDeferredError,
  isSheetsQuotaDeferred,
} from "@/services/sync-queue-errors";

type QueueProcessor = () => Promise<boolean>;

export const MAX_QUEUE_JOBS = 20;
export const QUEUE_START_BUDGET_MS = 30_000;
export const OUTBOX_START_BUDGET_MS = 10_000;

export type QueueStopReason =
  | "empty_or_unavailable"
  | "quota_deferred"
  | "infrastructure_error"
  | "time_budget"
  | "job_limit";

type QueueBatchOptions = {
  processOne: QueueProcessor;
  maxJobs: number;
  deadlineAt: number;
  now?: () => number;
};

export type QueueBatchResult = {
  processed: number;
  attempted: number;
  recordedFailures: number;
  stopReason: QueueStopReason;
};

/**
 * Count all processor invocations, including failed attempts.
 * Never start a new operation after the deadline.
 * Do not interrupt an already running operation.
 */
export async function processQueueBatch(
  options: QueueBatchOptions,
): Promise<QueueBatchResult> {
  if (
    !Number.isSafeInteger(options.maxJobs) ||
    options.maxJobs < 1 ||
    options.maxJobs > MAX_QUEUE_JOBS ||
    !Number.isFinite(options.deadlineAt)
  ) {
    throw new Error("Invalid queue batch limits");
  }

  const now = options.now ?? Date.now;

  const result: QueueBatchResult = {
    processed: 0,
    attempted: 0,
    recordedFailures: 0,
    stopReason: "job_limit",
  };

  for (let i = 0; i < options.maxJobs; i++) {
    if (now() >= options.deadlineAt) {
      result.stopReason = "time_budget";
      break;
    }

    result.attempted++;

    try {
      const didProcess = await options.processOne();

      if (!didProcess) {
        result.stopReason = "empty_or_unavailable";
        break;
      }

      result.processed++;

    } catch (error) {
      if (isSheetsQuotaDeferred(error)) {
        result.stopReason = "quota_deferred";
        break;
      }

      if (error instanceof QueueJobDeferredError) {
        // The job is already pending with a retry time.
        // Continue other spreadsheets without counting a failure.
        continue;
      }
      if (error instanceof QueueAttemptRecordedError) {
        result.recordedFailures++;
        continue;
      }

      // Unknown or unpersisted failure: fail safely.
      result.stopReason = "infrastructure_error";
      break;
    }
  }

  return result;
}

export type ProcessSyncQueuesOptions = {
  maxJobs?: number;
  processOneOutboxEvent?: QueueProcessor;
  processOneSyncJob?: QueueProcessor;
};

export async function processSyncQueues(
  options: ProcessSyncQueuesOptions = {},
) {
  const startedAt = Date.now();
  const runId = createQueueLogRunId();
  const maxJobs = options.maxJobs ?? MAX_QUEUE_JOBS;

  const runOutbox =
    options.processOneOutboxEvent ??
    (await import("@/services/outbox.service"))
      .processOneOutboxEvent;

  const runSync =
    options.processOneSyncJob ??
    (await import("@/services/google-sheets-sync.service"))
      .processOneSyncJob;

  const outbox = await processQueueBatch({
    processOne: runOutbox,
    maxJobs,
    deadlineAt: startedAt + OUTBOX_START_BUDGET_MS,
  });

  const syncStartedAt = Date.now();
  const sync = await processQueueBatch({
    processOne: runSync,
    maxJobs,
    deadlineAt: startedAt + QUEUE_START_BUDGET_MS,
  });

  // Temporary structured diagnostics.
  // Persistent system logging is introduced separately.
  console.info(
    "CERTIFICATION_QUEUE_BATCH",
    JSON.stringify({
      outbox,
      sync,
      durationMs: Date.now() - startedAt,
    }),
  );

  const syncFinishedAt = Date.now();
  // Await persistence after processing, without changing the queue budget or response.
  await recordQueueBatch({ runId, queue: "outbox", result: outbox, durationMs: syncStartedAt - startedAt });
  await recordQueueBatch({ runId, queue: "sync", result: sync, durationMs: syncFinishedAt - syncStartedAt });

  // Preserve the existing cron response contract.
  return {
    processed: sync.processed,
    processedOutbox: outbox.processed,
  };
}
