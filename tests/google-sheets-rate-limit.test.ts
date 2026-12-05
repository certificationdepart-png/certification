import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  school: { findUnique: vi.fn() },
  claim: vi.fn(),
  finish: vi.fn(),
}));

vi.mock("@/services/sync-job-lifecycle.service", () => ({
  claimVersionedSyncJob: prismaMock.claim,
  finishVersionedSyncJob: prismaMock.finish,
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMock,
}));

vi.mock("@/lib/env", () => ({
  env: {
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      client_email: "local@example.com",
      private_key: "-----BEGIN PRIVATE KEY-----\\nlocal\\n-----END PRIVATE KEY-----\\n",
    }),
    GOOGLE_SERVICE_ACCOUNT_JSON_B64: null,
  },
}));

vi.mock("@/lib/observability", () => ({
  observability: {
    increment: vi.fn(),
  },
}));

import {
  getGoogleSheetsRateLimitRetryDelayMs,
  processOneSyncJob,
  processSyncJobById,
  processOneSyncJobForSchool,
} from "@/services/google-sheets-sync.service";

describe("Google Sheets sync rate limiting", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  it("uses at least 60 seconds for the first quota retry", () => {
    const error = Object.assign(
      new Error("Quota exceeded"),
      { code: 429 },
    );

    expect(
      getGoogleSheetsRateLimitRetryDelayMs(error, 1),
    ).toBe(60_000);

    expect(
      getGoogleSheetsRateLimitRetryDelayMs(error, 2),
    ).toBe(120_000);
  });

  it("honors Retry-After above the local exponential cap", () => {
    const error = Object.assign(
      new Error("Quota exceeded"),
      {
        response: {
          status: 429,
          headers: { "retry-after": "1800" },
        },
      },
    );

    expect(
      getGoogleSheetsRateLimitRetryDelayMs(error, 1),
    ).toBe(1_800_000);
  });

  it("supports an HTTP-date Retry-After header", () => {
    vi.useFakeTimers();
    vi.setSystemTime(
      new Date("2026-12-04T08:00:00.000Z"),
    );

    const error = Object.assign(
      new Error("Quota exceeded"),
      {
        response: {
          status: 429,
          headers: {
            "retry-after":
              "Fri, 04 Dec 2026 08:03:00 GMT",
          },
        },
      },
    );

    expect(
      getGoogleSheetsRateLimitRetryDelayMs(error, 1),
    ).toBe(180_000);
  });

  it("does not directly process an unavailable pending job", async () => {
    prismaMock.claim.mockResolvedValue(null);
    expect(await processSyncJobById("job-1")).toBe(false);
    expect(prismaMock.claim).toHaveBeenCalledWith({ jobId: "job-1" });
    expect(prismaMock.school.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.finish).not.toHaveBeenCalled();
  });

  it.each([
    ["global", () => processOneSyncJob(), []],
    ["school", () => processOneSyncJobForSchool("school-1"), [{ schoolId: "school-1" }]],
  ] as const)("uses atomic eligibility claim for %s queue", async (_scope, processJob, args) => {
    prismaMock.claim.mockResolvedValue(null);
    expect(await processJob()).toBe(false);
    expect(prismaMock.claim).toHaveBeenCalledWith(...args);
    expect(prismaMock.school.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.finish).not.toHaveBeenCalled();
  });

  it("parses Google Sheets quota errors as retryable rate limits", () => {
    const error = new Error("Quota exceeded for quota metric 'Read requests'");
    Object.assign(error, {
      response: {
        status: 429,
        headers: { "retry-after": "120" },
      },
    });

    expect(getGoogleSheetsRateLimitRetryDelayMs(error, 1)).toBe(120_000);
  });

  it("preserves retry-after for a recorded pre-request failure", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-04-27T08:00:00.000Z"));
      const job = { id: "job-1", schoolId: "school-1", applicationId: "app-1", attemptCount: 0, claimedVersion: 1, claimToken: "token-1" };
      const error = Object.assign(new Error("Quota exceeded for read requests"), {
        response: { status: 429, headers: { "retry-after": "120" } },
      });
      prismaMock.claim.mockResolvedValue(job);
      prismaMock.school.findUnique.mockRejectedValue(error);
      prismaMock.finish.mockResolvedValue({ id: job.id, status: "pending", requestedVersion: 1, attemptCount: 1 });
      await expect(processOneSyncJob()).rejects.toThrow("Quota exceeded");
      expect(prismaMock.finish).toHaveBeenCalledWith(job, {
        kind: "failure", message: error.message, retryAt: new Date("2026-04-27T08:02:00.000Z"),
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
