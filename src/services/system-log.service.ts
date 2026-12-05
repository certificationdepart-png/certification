import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";

// Deliberate allowlist. Never pass exception text, request payloads,
// message bodies, tokens, or arbitrary JSON into the permanent log.
export const SYSTEM_LOG_EVENTS = {
  SYNC_BATCH_COMPLETED: ["sync", "info"],
  OUTBOX_BATCH_COMPLETED: ["outbox", "info"],
  SHEETS_QUOTA_DEFERRED: ["sheets", "info"],
  SHEETS_BUSY_DEFERRED: ["sheets", "info"],
  SYNC_JOB_RECOVERED: ["sync", "info"],
  SYNC_JOB_FAILED: ["sync", "error"],
  OUTBOX_JOB_FAILED: ["outbox", "error"],
  QUEUE_INFRASTRUCTURE_ERROR: ["system", "error"],
  LOCK_REVIEW_REQUIRED: ["sheets", "critical"],
  LOCK_ORPHANED: ["sheets", "critical"],
  LOCK_OWNER_MISMATCH: ["sheets", "critical"],
  LOCK_STALE_HELD: ["sheets", "critical"],
  JOB_INVALID_CLAIM: ["sync", "critical"],
  JOB_LEGACY_PROCESSING: ["sync", "warning"],
  JOB_STALE_UNLOCKED: ["sync", "warning"],
  TELEGRAM_DELIVERY_DEFERRED: ["telegram", "info"],
  TELEGRAM_DELIVERY_FAILED: ["telegram", "error"],
  TELEGRAM_DELIVERY_REVIEW: ["telegram", "critical"],
  TELEGRAM_STALE_SENDING: ["telegram", "critical"],
  NOVA_POSHTA_REQUEST_FAILED: ["nova_poshta", "warning"],
  NOVA_POSHTA_KEY_REJECTED: ["nova_poshta", "critical"],
  LOG_EXPORT_FAILED: ["system", "error"],
  LOG_EXPORT_REVIEW_REQUIRED: ["system", "critical"],
} as const;

export type SystemLogEvent = keyof typeof SYSTEM_LOG_EVENTS;
export const SYSTEM_LOG_ERROR_CODES = [
  "DATABASE_ERROR", "API_TIMEOUT", "API_REJECTED", "API_RATE_LIMIT",
  "UNKNOWN_OUTCOME", "IDENTITY_CONFLICT", "OWNERSHIP_LOST",
  "RETRY_LIMIT", "INVALID_CONFIGURATION", "UNEXPECTED_ERROR",
] as const;
export const SYSTEM_LOG_STOP_REASONS = [
  "empty_or_unavailable", "quota_deferred", "infrastructure_error",
  "time_budget", "job_limit",
] as const;

type ErrorCode = typeof SYSTEM_LOG_ERROR_CODES[number];
type StopReason = typeof SYSTEM_LOG_STOP_REASONS[number];
export type SystemLogInput = {
  runId: string;
  event: SystemLogEvent;
  schoolId?: string | null;
  durationMs?: number;
  processed?: number;
  pending?: number;
  apiReads?: number;
  apiWrites?: number;
  count?: number;
  errorCode?: ErrorCode;
  stopReason?: StopReason;
};

const METRICS = ["durationMs", "processed", "pending", "apiReads", "apiWrites", "count"] as const;
const ALLOWED_FIELDS = new Set<string>(["runId", "event", "schoolId", ...METRICS, "errorCode", "stopReason"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCHOOL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function createSystemLogRunId(): string {
  return randomUUID();
}

function validate(input: SystemLogInput): void {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(key => !ALLOWED_FIELDS.has(key))) {
    throw new Error("INVALID_SYSTEM_LOG_INPUT");
  }
  if (typeof input.runId !== "string" || !UUID_PATTERN.test(input.runId) ||
      typeof input.event !== "string" || !Object.prototype.hasOwnProperty.call(SYSTEM_LOG_EVENTS, input.event)) {
    throw new Error("INVALID_SYSTEM_LOG_IDENTITY");
  }
  if (input.schoolId != null && (typeof input.schoolId !== "string" || !SCHOOL_ID_PATTERN.test(input.schoolId))) {
    throw new Error("INVALID_SYSTEM_LOG_SCHOOL");
  }
  for (const key of METRICS) {
    const value = input[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 2_147_483_647)) {
      throw new Error("INVALID_SYSTEM_LOG_METRIC");
    }
  }
  if (input.errorCode !== undefined && !SYSTEM_LOG_ERROR_CODES.includes(input.errorCode)) {
    throw new Error("INVALID_SYSTEM_LOG_ERROR_CODE");
  }
  if (input.stopReason !== undefined && !SYSTEM_LOG_STOP_REASONS.includes(input.stopReason)) {
    throw new Error("INVALID_SYSTEM_LOG_STOP_REASON");
  }
}

/** Strict writer. Callers decide whether persistence is required. */
export async function writeSystemLog(input: SystemLogInput): Promise<string> {
  validate(input);
  const [component, level] = SYSTEM_LOG_EVENTS[input.event];
  const id = randomUUID();
  const inserted = await prisma.$executeRaw`
    INSERT INTO public."SystemLog" (
      id, "runId", event, component, level, "schoolId", "durationMs", processed,
      pending, "apiReads", "apiWrites", count, "errorCode", "stopReason", "createdAt"
    ) VALUES (
      ${id}, ${input.runId}, ${input.event}, ${component}, ${level}, ${input.schoolId ?? null},
      ${input.durationMs ?? null}::integer, ${input.processed ?? null}::integer,
      ${input.pending ?? null}::integer, ${input.apiReads ?? null}::integer,
      ${input.apiWrites ?? null}::integer, ${input.count ?? null}::integer,
      ${input.errorCode ?? null}, ${input.stopReason ?? null}, clock_timestamp()
    )
  `;
  if (inserted !== 1) throw new Error("SYSTEM_LOG_INSERT_COUNT_MISMATCH");
  return id;
}

/** Best effort for observability, never repeat a business operation on log failure. */
export async function tryWriteSystemLog(input: SystemLogInput): Promise<boolean> {
  try {
    await writeSystemLog(input);
    return true;
  } catch {
    // Never log the original error or input: either may contain credentials.
    console.error("CERTIFICATION_SYSTEM_LOG_WRITE_FAILED");
    return false;
  }
}
