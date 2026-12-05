import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { env } from "@/lib/env";
import { applyRateLimit, getRequestFingerprint } from "@/lib/rate-limit";
import { exportSystemLogBatch } from "@/services/system-log-export.service";

// Independent execution budget for up to three Google Sheets requests.
export const maxDuration = 120;

function authorized(request: Request): boolean {
  if (!env.CRON_SECRET) return false;
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${env.CRON_SECRET}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export async function POST(request: Request) {
  const rateLimit = applyRateLimit({
    key: `cron:export-system-log:${getRequestFingerprint(request)}`,
    limit: env.RATE_LIMIT_CRON_PER_MINUTE,
    windowMs: 60_000,
  });
  if (!rateLimit.allowed) return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  if (!authorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (new URL(request.url).search) {
    return NextResponse.json({ error: "Unexpected export options" }, { status: 400 });
  }

  // Destination is deployment configuration only, never supplied by a request.
  const spreadsheetId = process.env.SYSTEM_LOG_SPREADSHEET_ID?.trim();
  if (!spreadsheetId || !/^[A-Za-z0-9_-]{20,200}$/.test(spreadsheetId)) {
    return NextResponse.json({ ok: false, operation: "system-log-export", status: "not_configured", exported: 0 }, { status: 503 });
  }

  try {
    const { status, exported } = await exportSystemLogBatch(spreadsheetId);
    const ok = status === "completed" || status === "empty" || status === "deferred";
    return NextResponse.json({ ok, operation: "system-log-export", status, exported }, { status: ok ? 200 : 503 });
  } catch {
    console.error("CERTIFICATION_LOG_EXPORT_ROUTE_FAILED");
    return NextResponse.json({ ok: false, operation: "system-log-export", status: "failed", exported: null }, { status: 503 });
  }
}
