import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { env } from "@/lib/env";
import { applyRateLimit, getRequestFingerprint } from "@/lib/rate-limit";
import { dispatchAdminAlerts } from "@/services/admin-alert-dispatcher.service";

// Independent execution budget; no changes to maintenance or export.
export const maxDuration = 120;

function authorized(request: Request): boolean {
  if (!env.CRON_SECRET) return false;
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${env.CRON_SECRET}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export async function POST(request: Request) {
  const rateLimit = applyRateLimit({
    key: `cron:dispatch-admin-alerts:${getRequestFingerprint(request)}`,
    limit: env.RATE_LIMIT_CRON_PER_MINUTE,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  if (!authorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (new URL(request.url).search) {
    return NextResponse.json({ error: "Unexpected alert options" }, { status: 400 });
  }

  // The dispatcher reads deployment-only configuration. No request-supplied recipient or text.
  try {
    const { status, attempted, sent, deferred, needsReview } = await dispatchAdminAlerts();
    const ok = status === "disabled" || status === "completed" || status === "rate_limited";
    return NextResponse.json({ ok, operation: "admin-alert-dispatch", status, attempted, sent, deferred, needsReview },
      { status: ok ? 200 : 503 });
  } catch {
    console.error("CERTIFICATION_ADMIN_ALERT_ROUTE_FAILED");
    return NextResponse.json({ ok: false, operation: "admin-alert-dispatch", status: "infrastructure_error",
      attempted: null, sent: null, deferred: null, needsReview: null }, { status: 503 });
  }
}
