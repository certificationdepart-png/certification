import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

import { env } from "@/lib/env";
import { applyRateLimit, getRequestFingerprint } from "@/lib/rate-limit";
import { logSystemHealth, recoverAndLogUnlockedJobs } from "@/services/health-system-log.service";
import { createSystemLogRunId, tryWriteSystemLog } from "@/services/system-log.service";

export const maxDuration = 60;

function authorized(request: Request): boolean {
  if (!env.CRON_SECRET) return false;
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${env.CRON_SECRET}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function recordInfrastructureFailure(runId: string) {
  try {
    await tryWriteSystemLog({ runId, event: "QUEUE_INFRASTRUCTURE_ERROR", errorCode: "UNEXPECTED_ERROR" });
  } catch {
    console.error("CERTIFICATION_MAINTENANCE_LOG_FAILED");
  }
}

// Supabase pg_net POST. Recovery is explicitly opt-in; default is diagnostics only.
export async function POST(request: Request) {
  const rateLimit = applyRateLimit({
    key: `cron:system-maintenance:${getRequestFingerprint(request)}`,
    limit: env.RATE_LIMIT_CRON_PER_MINUTE,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  if (!authorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const options = new URL(request.url).searchParams;
  const flags = options.getAll("recover");
  if (flags.length > 1 || (flags.length === 1 && flags[0] !== "0" && flags[0] !== "1")) {
    return NextResponse.json({ error: "Invalid recovery option" }, { status: 400 });
  }
  const recoveryRequested = flags[0] === "1";
  const runId = createSystemLogRunId();
  let recovery: Awaited<ReturnType<typeof recoverAndLogUnlockedJobs>> | null = null;
  let recoveryFailed = false;
  if (recoveryRequested) {
    try {
      recovery = await recoverAndLogUnlockedJobs(runId);
    } catch {
      recoveryFailed = true;
      await recordInfrastructureFailure(runId);
    }
  }

  // An unsuccessful recovery must not prevent independent health inspection.
  let health: Awaited<ReturnType<typeof logSystemHealth>> | null = null;
  try {
    health = await logSystemHealth(runId);
  } catch {
    await recordInfrastructureFailure(runId);
  }

  const ok = !recoveryFailed && (!recoveryRequested || (recovery !== null && recovery.logFailures === 0)) &&
    health !== null && health.syncInspectionOk && health.notificationInspectionOk && health.logFailures === 0;
  return NextResponse.json({ ok, runId, recoveryRequested, recoveryFailed, recovery, health }, { status: ok ? 200 : 503 });
}
