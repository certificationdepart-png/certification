import { randomUUID } from "node:crypto";
import type { QueueBatchResult } from "@/services/sync-queue-runner.service";
import type { SystemLogInput } from "@/services/system-log.service";

export function createQueueLogRunId(): string {
  return randomUUID();
}

/** Summaries only. No guessed pending counts, external API calls or raw errors. */
export async function recordQueueBatch(input: {
  runId: string;
  queue: "sync" | "outbox";
  result: QueueBatchResult;
  durationMs: number;
  schoolId?: string;
}): Promise<void> {
  const { runId, queue, result, schoolId, durationMs } = input;
  const common = { runId, schoolId, stopReason: result.stopReason };
  const events: SystemLogInput[] = [{
    ...common,
    event: queue === "sync" ? "SYNC_BATCH_COMPLETED" : "OUTBOX_BATCH_COMPLETED",
    durationMs: Math.max(0, Math.min(2_147_483_647, Math.trunc(durationMs))),
    processed: result.processed,
    count: result.recordedFailures,
  }];
  if (result.stopReason === "quota_deferred") {
    events.push({ ...common, event: "SHEETS_QUOTA_DEFERRED" });
  }
  if (result.stopReason === "infrastructure_error") {
    events.push({ ...common, event: "QUEUE_INFRASTRUCTURE_ERROR", errorCode: "UNEXPECTED_ERROR" });
  }
  // Import lazily: processQueueBatch remains independent of database logging.
  try {
    const { tryWriteSystemLog } = await import("@/services/system-log.service");
    for (const event of events) {
      try {
        await tryWriteSystemLog(event);
      } catch {
        console.error("CERTIFICATION_QUEUE_LOG_FAILED");
      }
    }
  } catch {
    console.error("CERTIFICATION_QUEUE_LOG_FAILED");
  }
}
