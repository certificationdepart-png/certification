import { prisma } from "@/lib/db";

export type SheetsQuotaKind = "read" | "write";

type QuotaDecision = {
  allowed: boolean;
  retryAt: Date | null;
  remaining: number;
};

export class SheetsQuotaDeferredError extends Error {
  readonly code = "SHEETS_LOCAL_QUOTA_DEFERRED";
  readonly retryAt: Date;

  constructor(retryAt: Date) {
    super("Google Sheets quota temporarily unavailable");
    this.name = "SheetsQuotaDeferredError";
    this.retryAt = retryAt;
  }
}

function validDate(value: unknown): value is Date {
  return (
    value instanceof Date &&
    Number.isFinite(value.getTime())
  );
}

async function quotaOperation(
  operation: SheetsQuotaKind | "cooldown",
  delayMs = 0,
): Promise<QuotaDecision> {
  const result = await prisma.$queryRaw<QuotaDecision[]>`
    SELECT
      allowed,
      retry_at AT TIME ZONE 'UTC' AS "retryAt",
      remaining
    FROM public.certification_sheets_quota(
      ${operation}::text,
      ${BigInt(delayMs)}::bigint
    )
  `;

  if (result.length !== 1) {
    throw new Error("Invalid Sheets quota response");
  }

  const decision = result[0];

  if (
    typeof decision.allowed !== "boolean" ||
    !Number.isInteger(decision.remaining) ||
    decision.remaining < 0 ||
    decision.remaining > 39 ||
    (decision.allowed && decision.retryAt !== null) ||
    (!decision.allowed && !validDate(decision.retryAt)) ||
    (!decision.allowed && decision.remaining !== 0)
  ) {
    throw new Error("Invalid Sheets quota decision");
  }

  return decision;
}

/**
 * Reserve one Google Sheets API request.
 * Never wait inside a serverless function for quota.
 */
export async function reserveSheetsQuota(
  kind: SheetsQuotaKind,
): Promise<number> {
  const decision = await quotaOperation(kind);

  if (!decision.allowed) {
    if (!validDate(decision.retryAt)) {
      throw new Error("Missing Sheets quota retry time");
    }

    throw new SheetsQuotaDeferredError(
      decision.retryAt,
    );
  }

  return decision.remaining;
}

/**
 * Share a Google API cooldown across all instances.
 * A shorter cooldown cannot replace a longer one.
 */
export async function pauseSheetsQuota(
  delayMs: number,
): Promise<Date> {
  if (
    !Number.isSafeInteger(delayMs) ||
    delayMs <= 0 ||
    delayMs > 1_000_000_000_000
  ) {
    throw new Error("Invalid Sheets quota cooldown");
  }

  const decision = await quotaOperation(
    "cooldown",
    delayMs,
  );

  if (decision.allowed || !validDate(decision.retryAt)) {
    throw new Error("Invalid Sheets quota cooldown response");
  }

  return decision.retryAt;
}
