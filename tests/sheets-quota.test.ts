import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    $queryRaw: mocks.queryRaw,
  },
}));

import {
  pauseSheetsQuota,
  reserveSheetsQuota,
  SheetsQuotaDeferredError,
} from "@/services/sheets-quota.service";

describe("Distributed Sheets quota service", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("reserves one read request", async () => {
    mocks.queryRaw.mockResolvedValue([
      {
        allowed: true,
        retryAt: null,
        remaining: 39,
      },
    ]);

    expect(await reserveSheetsQuota("read")).toBe(39);

    expect(
      mocks.queryRaw.mock.calls[0].slice(1),
    ).toEqual(["read", BigInt(0)]);
  });

  it("reserves write requests separately", async () => {
    mocks.queryRaw.mockResolvedValue([
      {
        allowed: true,
        retryAt: null,
        remaining: 10,
      },
    ]);

    expect(await reserveSheetsQuota("write")).toBe(10);

    expect(
      mocks.queryRaw.mock.calls[0].slice(1),
    ).toEqual(["write", BigInt(0)]);
  });

  it("returns a deferred error without sleeping", async () => {
    const retryAt = new Date("2026-12-04T15:01:00Z");

    mocks.queryRaw.mockResolvedValue([
      {
        allowed: false,
        retryAt,
        remaining: 0,
      },
    ]);

    const result = reserveSheetsQuota("read");

    await expect(result).rejects.toBeInstanceOf(
      SheetsQuotaDeferredError,
    );

    await expect(result).rejects.toMatchObject({
      code: "SHEETS_LOCAL_QUOTA_DEFERRED",
      retryAt,
    });

    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
  });

  it("requests a shared cooldown", async () => {
    const retryAt = new Date("2026-12-04T15:05:00Z");

    mocks.queryRaw.mockResolvedValue([
      {
        allowed: false,
        retryAt,
        remaining: 0,
      },
    ]);

    expect(await pauseSheetsQuota(120_000))
      .toEqual(retryAt);

    expect(
      mocks.queryRaw.mock.calls[0].slice(1),
    ).toEqual(["cooldown", BigInt(120_000)]);
  });

  it("rejects an invalid cooldown before DB access", async () => {
    await expect(
      pauseSheetsQuota(-1000),
    ).rejects.toThrow("Invalid Sheets quota cooldown");

    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });

  it("fails closed if the database is unavailable", async () => {
    mocks.queryRaw.mockRejectedValue(
      new Error("Mock database failure"),
    );

    await expect(
      reserveSheetsQuota("read"),
    ).rejects.toThrow("Mock database failure");
  });

  it("fails closed on an empty quota response", async () => {
    mocks.queryRaw.mockResolvedValue([]);

    await expect(
      reserveSheetsQuota("write"),
    ).rejects.toThrow("Invalid Sheets quota response");
  });

  it("rejects a malformed quota decision", async () => {
    mocks.queryRaw.mockResolvedValue([
      {
        allowed: false,
        retryAt: null,
        remaining: 0,
      },
    ]);

    await expect(
      reserveSheetsQuota("read"),
    ).rejects.toThrow("Invalid Sheets quota decision");
  });
});
