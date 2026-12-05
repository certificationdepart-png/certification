import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  metadataGet: vi.fn(),
  quotaReserve: vi.fn(),
  quotaPause: vi.fn(),
  batchUpdate: vi.fn(),
  valuesGet: vi.fn(),
  valuesUpdate: vi.fn(),
  valuesAppend: vi.fn(),
  batchClear: vi.fn(),
  schoolFind: vi.fn(),
  applicationFind: vi.fn(),
  applicationUpdate: vi.fn(),
  courseUpdate: vi.fn(),
  jobRequest: vi.fn(),
  jobClaim: vi.fn(),
  jobFinish: vi.fn(),
  lockAcquire: vi.fn(),
  lockRelease: vi.fn(),
  lockReview: vi.fn(),
}));

vi.mock("@/services/sheets-quota.service", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/services/sheets-quota.service")
  >();

  return {
    ...actual,
    reserveSheetsQuota: mocks.quotaReserve,
    pauseSheetsQuota: mocks.quotaPause,
  };
});

vi.mock("googleapis", () => ({
  google: {
    auth: {
      GoogleAuth: class {},
    },
    sheets: () => ({
      spreadsheets: {
        get: mocks.metadataGet,
        batchUpdate: mocks.batchUpdate,
        values: {
          get: mocks.valuesGet,
          update: mocks.valuesUpdate,
          append: mocks.valuesAppend,
          batchClear: mocks.batchClear,
        },
      },
    }),
  },
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    school: { findUnique: mocks.schoolFind },
    application: { findFirst: mocks.applicationFind, update: mocks.applicationUpdate },
    applicationCourse: { update: mocks.courseUpdate },
  },
}));
vi.mock("@/services/sync-job-enqueue.service", () => ({ requestSyncJob: mocks.jobRequest }));
vi.mock("@/services/sync-job-lifecycle.service", () => ({ claimVersionedSyncJob: mocks.jobClaim, finishVersionedSyncJob: mocks.jobFinish }));
vi.mock("@/services/spreadsheet-sync-lock.service", () => ({
  acquireSpreadsheetLock: mocks.lockAcquire,
  releaseSpreadsheetLock: mocks.lockRelease,
  markSpreadsheetLockForReview: mocks.lockReview,
}));

vi.mock("@/lib/env", () => ({
  env: {
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      client_email: "mock@example.invalid",
      private_key: "mock-key",
    }),
    GOOGLE_SERVICE_ACCOUNT_JSON_B64: null,
  },
}));

vi.mock("@/lib/observability", () => ({
  observability: {
    increment: vi.fn(),
  },
}));

vi.mock("@/lib/app-url", () => ({
  resolvePublicAppBaseUrl: () => "https://example.invalid",
}));

vi.mock("@/lib/routes", () => ({
  routes: {
    admin: {
      applicationDetail: (id: string) => `/applications/${id}`,
    },
  },
}));

import {
  applicationCourseToRowValues,
  upsertApplicationRow,
  enqueueAndProcessSyncJob,
  type ApplicationCourseForSync,
  type ApplicationForSync,
} from "@/services/google-sheets-sync.service";

import {
  SheetsQuotaDeferredError,
} from "@/services/sheets-quota.service";

const SHEET = "Test School";
const APP_ID = "app-1";
const SCHOOL_ID = "school-1";
const ADMIN_URL = `https://example.invalid/applications/${APP_ID}`;

function makeCourse(
  id = "ac-1",
  title = "Course A",
  rowId: number | null = 2,
): ApplicationCourseForSync {
  return {
    id,
    externalRowId: rowId,
    certificateFormat: "electronic",
    bprRequired: false,
    course: {
      title,
      bprSpecialtyCheckLink: null,
      bprTestLink: null,
    },
  };
}

function makeApp(
  courses: ApplicationCourseForSync[] = [makeCourse()],
): ApplicationForSync & { externalRowId: number | null } {
  return {
    externalRowId: null,
    courses,
    _count: { screenshots: 0 },
    createdAt: new Date("2026-12-01T10:00:00Z"),
    deliveryMode: "none",
    status: "approved",
    telegramUserId: "123456",
    telegramUsername: null,
    studentNameUa: "Test UA",
    studentNameEn: "Test EN",
    deliveryCity: null,
    deliveryBranch: null,
    deliveryAddress: null,
    deliveryCountry: null,
    deliveryPhone: null,
    deliveryEmail: "test@example.invalid",
    recipientName: null,
    recipientPhone: null,
    score: null,
    feedbackText: null,
  };
}

function makeRow(
  app = makeApp(),
  course = app.courses[0],
  url = ADMIN_URL,
) {
  return applicationCourseToRowValues(app, course, url);
}

const HEADERS = [
  "Статус",
  "Дата",
  "TG ID",
  "Username",
  "Тип",
  "Курс",
  "ПІБ укр",
  "ПІБ анг",
  "Місто / Адреса",
  "Відділення",
  "ПІБ отримувача",
  "Телефон отримувача",
  "Скріни",
  "Оцінка",
  "Відгук",
  "БПР (потрібне)",
  "Посилання на заявку (адмін)",
  "Статус",
  "Формат сертифіката",
];

function staleRow() {
  const row = makeRow();

  row[0] = "на перевірці";
  row[17] = "на перевірці";

  return row;
}

function setWorksheet(
  rows: unknown[][],
  formattedRows: unknown[][] = rows,
  header: unknown[] = [...HEADERS],
) {
  mocks.valuesGet.mockImplementation(
    async (args: {
      range: string;
      valueRenderOption?: string;
    }) => {
      if (args.range.endsWith("!A1:ZZ")) {
        return {
          data: { values: [header, ...rows] },
        };
      }

      if (args.range.endsWith("!A2:ZZ")) {
        return {
          data: { values: formattedRows },
        };
      }

      const match = args.range.match(/!A(\d+):ZZ(\d+)$/);

      if (match) {
        const row = rows[Number(match[1]) - 2];

        return {
          data: { values: row ? [row] : [] },
        };
      }

      throw new Error(`Unexpected mock range: ${args.range}`);
    },
  );
}

function getDataWrites() {
  return mocks.valuesUpdate.mock.calls.filter(
    ([args]) => !args.range.endsWith("!A1:S1"),
  );
}

function expectNoDestructiveCalls() {
  expect(mocks.batchClear).not.toHaveBeenCalled();
  expect(mocks.batchUpdate).not.toHaveBeenCalled();
}

function expectNoWrites() {
  expect(mocks.valuesUpdate).not.toHaveBeenCalled();
  expect(mocks.valuesAppend).not.toHaveBeenCalled();
  expect(mocks.courseUpdate).not.toHaveBeenCalled();
  expect(mocks.applicationUpdate).not.toHaveBeenCalled();
  expectNoDestructiveCalls();
}

describe("Google Sheets safe write integration", () => {
  beforeEach(() => {
    vi.resetAllMocks();

    mocks.quotaReserve.mockResolvedValue(39);
    mocks.quotaPause.mockResolvedValue(
      new Date("2026-12-04T15:05:00Z"),
    );

    mocks.schoolFind.mockResolvedValue({
      googleSheetId: "mock-spreadsheet",
      slug: "test-school",
      name: SHEET,
    });

    mocks.applicationFind.mockResolvedValue(makeApp());

    mocks.metadataGet.mockResolvedValue({
      data: {
        sheets: [{ properties: { title: SHEET } }],
      },
    });

    mocks.valuesUpdate.mockResolvedValue({ data: {} });
    mocks.courseUpdate.mockResolvedValue({});
    mocks.applicationUpdate.mockResolvedValue({});

    mocks.valuesAppend.mockResolvedValue({
      data: {
        updates: {
          updatedRange: `'${SHEET}'!A2:S2`,
        },
      },
    });

    setWorksheet([makeRow()]);
  });

  it("17 | skips both header and unchanged row writes", async () => {
    const result = await upsertApplicationRow(
      SCHOOL_ID, APP_ID,
    );

    expect(result.externalRowId).toBe(2);

    expectNoWrites();

    expect(mocks.valuesGet).toHaveBeenCalledTimes(1);
  });

  it("23 | skips writes for numeric Telegram IDs", async () => {
    const row = makeRow();

    row[2] = 123456;

    setWorksheet([row]);

    const result = await upsertApplicationRow(
      SCHOOL_ID, APP_ID,
    );

    expect(result.externalRowId).toBe(2);
    expect(mocks.valuesGet).toHaveBeenCalledTimes(1);

    expectNoWrites();
  });

  it("24 | retains strict comparison outside Telegram ID", async () => {
    const row = makeRow();

    // Column M contains a numeric screenshot count.
    row[12] = "0";

    setWorksheet([row]);

    await upsertApplicationRow(
      SCHOOL_ID, APP_ID,
    );

    expect(mocks.valuesGet).toHaveBeenCalledTimes(2);
    expect(getDataWrites()).toHaveLength(1);

    expectNoDestructiveCalls();
  });

  it("25 | skips repeated reads for multiple current courses", async () => {
    const app = makeApp([
      makeCourse("ac-1", "Course A", 2),
      makeCourse("ac-2", "Course B", 3),
    ]);

    mocks.applicationFind.mockResolvedValue(app);

    setWorksheet([
      makeRow(app, app.courses[0]),
      makeRow(app, app.courses[1]),
    ]);

    const result = await upsertApplicationRow(
      SCHOOL_ID, APP_ID,
    );

    expect(result.externalRowId).toBe(3);

    expect(mocks.metadataGet).toHaveBeenCalledTimes(1);
    expect(mocks.valuesGet).toHaveBeenCalledTimes(1);

    expectNoWrites();
  });

  it("26 | still verifies moved rows before repairing references", async () => {
    const foreign = makeRow(
      makeApp(),
      makeCourse(),
      "https://example.invalid/applications/foreign",
    );

    mocks.valuesGet
      .mockResolvedValueOnce({
        data: {
          values: [HEADERS, foreign, makeRow()],
        },
      })
      .mockResolvedValueOnce({
        data: { values: [foreign] },
      });

    await expect(
      upsertApplicationRow(SCHOOL_ID, APP_ID),
    ).rejects.toThrow("row_changed_before_write");

    expect(mocks.valuesGet).toHaveBeenCalledTimes(2);
    expectNoWrites();
  });

  it("18 | writes changed data without rewriting headers", async () => {
    setWorksheet([staleRow()]);

    await upsertApplicationRow(SCHOOL_ID, APP_ID);

    expect(mocks.valuesUpdate).toHaveBeenCalledTimes(1);

    expect(getDataWrites()[0][0].range)
      .toBe(`'${SHEET}'!A2:S2`);

    expectNoDestructiveCalls();
  });

  it("19 | initializes empty headers for a new application", async () => {
    const app = makeApp([
      makeCourse("ac-1", "Course A", null),
    ]);

    mocks.applicationFind.mockResolvedValue(app);
    setWorksheet([], [], []);

    await upsertApplicationRow(SCHOOL_ID, APP_ID);

    expect(mocks.valuesUpdate).toHaveBeenCalledTimes(1);

    expect(mocks.valuesUpdate.mock.calls[0][0].range)
      .toBe(`'${SHEET}'!A1:S1`);

    expect(mocks.valuesAppend).toHaveBeenCalledTimes(1);
    expectNoDestructiveCalls();
  });

  it("20 | refuses to overwrite unexpected headers", async () => {
    setWorksheet(
      [makeRow()],
      [makeRow()],
      ["Unexpected header"],
    );

    await expect(
      upsertApplicationRow(SCHOOL_ID, APP_ID),
    ).rejects.toThrow("header_mismatch");

    expectNoWrites();
  });

  it("21 | repairs moved references without rewriting current data", async () => {
    setWorksheet([
      ["foreign row"],
      makeRow(),
    ]);

    const result = await upsertApplicationRow(
      SCHOOL_ID, APP_ID,
    );

    expect(result.externalRowId).toBe(3);

    expect(mocks.valuesUpdate).not.toHaveBeenCalled();
    expect(mocks.valuesAppend).not.toHaveBeenCalled();

    expect(mocks.courseUpdate).toHaveBeenCalledWith({
      where: { id: "ac-1" },
      data: { externalRowId: 3 },
    });

    expectNoDestructiveCalls();
  });

  it("22 | does not skip a changed secondary status", async () => {
    const row = makeRow();

    row[17] = "на перевірці";

    setWorksheet([row]);

    await upsertApplicationRow(SCHOOL_ID, APP_ID);

    expect(getDataWrites()).toHaveLength(1);
    expectNoDestructiveCalls();
  });

  it("01 | updates only A:S for a verified existing row", async () => {
    setWorksheet([
      [...staleRow(), "MANAGER DATA"],
    ]);

    const result = await upsertApplicationRow(
      SCHOOL_ID, APP_ID,
    );

    expect(result.externalRowId).toBe(2);
    expect(getDataWrites()).toHaveLength(1);

    expect(getDataWrites()[0][0]).toEqual(
      expect.objectContaining({
        range: `'${SHEET}'!A2:S2`,
        requestBody: { values: [makeRow()] },
      }),
    );

    expect(mocks.valuesAppend).not.toHaveBeenCalled();
    expect(mocks.courseUpdate).not.toHaveBeenCalled();
    expectNoDestructiveCalls();
  });

  it("02 | repairs a moved row reference", async () => {
    setWorksheet([
      makeRow(
        makeApp(),
        makeCourse(),
        "https://example.invalid/applications/foreign",
      ),
      staleRow(),
    ]);

    const result = await upsertApplicationRow(
      SCHOOL_ID, APP_ID,
    );

    expect(result.externalRowId).toBe(3);

    expect(getDataWrites()[0][0].range)
      .toBe(`'${SHEET}'!A3:S3`);

    expect(mocks.courseUpdate).toHaveBeenCalledWith({
      where: { id: "ac-1" },
      data: { externalRowId: 3 },
    });

    expectNoDestructiveCalls();
  });

  it("03 | refuses to overwrite a foreign row", async () => {
    setWorksheet([
      makeRow(
        makeApp(),
        makeCourse(),
        "https://example.invalid/applications/foreign",
      ),
    ]);

    await expect(
      upsertApplicationRow(SCHOOL_ID, APP_ID),
    ).rejects.toThrow("linked_row_missing");

    expectNoWrites();
  });

  it("04 | blocks duplicate rows", async () => {
    setWorksheet([makeRow(), makeRow()]);

    await expect(
      upsertApplicationRow(SCHOOL_ID, APP_ID),
    ).rejects.toThrow("ambiguous");

    expectNoWrites();
  });

  it("05 | blocks a shifted row", async () => {
    setWorksheet([
      ["", "", "", ...makeRow()],
    ]);

    await expect(
      upsertApplicationRow(SCHOOL_ID, APP_ID),
    ).rejects.toThrow("shifted");

    expectNoWrites();
  });

  it("06 | preflights every course before writing", async () => {
    const app = makeApp([
      makeCourse("ac-1", "Course A", 2),
      makeCourse("ac-2", "Course B", 3),
    ]);

    mocks.applicationFind.mockResolvedValue(app);

    setWorksheet([
      makeRow(app, app.courses[0]),
      makeRow(app, app.courses[1]),
      makeRow(app, app.courses[1]),
    ]);

    await expect(
      upsertApplicationRow(SCHOOL_ID, APP_ID),
    ).rejects.toThrow("ambiguous");

    expectNoWrites();
  });

  it("07 | appends a genuinely new unlinked course", async () => {
    const app = makeApp([
      makeCourse("ac-1", "Course A", null),
    ]);

    mocks.applicationFind.mockResolvedValue(app);
    setWorksheet([]);

    const result = await upsertApplicationRow(
      SCHOOL_ID, APP_ID,
    );

    expect(result.externalRowId).toBe(2);
    expect(mocks.valuesAppend).toHaveBeenCalledTimes(1);

    expect(mocks.courseUpdate).toHaveBeenCalledWith({
      where: { id: "ac-1" },
      data: { externalRowId: 2 },
    });

    expect(getDataWrites()).toHaveLength(0);
    expectNoDestructiveCalls();
  });

  it("08 | appends separate rows for two new courses", async () => {
    const app = makeApp([
      makeCourse("ac-1", "Course A", null),
      makeCourse("ac-2", "Course B", null),
    ]);

    mocks.applicationFind.mockResolvedValue(app);
    setWorksheet([]);

    mocks.valuesAppend
      .mockResolvedValueOnce({
        data: {
          updates: {
            updatedRange: `'${SHEET}'!A2:S2`,
          },
        },
      })
      .mockResolvedValueOnce({
        data: {
          updates: {
            updatedRange: `'${SHEET}'!A3:S3`,
          },
        },
      });

    const result = await upsertApplicationRow(
      SCHOOL_ID, APP_ID,
    );

    expect(result.externalRowId).toBe(3);
    expect(mocks.valuesAppend).toHaveBeenCalledTimes(2);

    expect(mocks.courseUpdate)
      .toHaveBeenNthCalledWith(1, {
        where: { id: "ac-1" },
        data: { externalRowId: 2 },
      });

    expect(mocks.courseUpdate)
      .toHaveBeenNthCalledWith(2, {
        where: { id: "ac-2" },
        data: { externalRowId: 3 },
      });

    expectNoDestructiveCalls();
  });

  it("09 | refuses a row changed after preflight", async () => {
    mocks.valuesGet
      .mockResolvedValueOnce({
        data: { values: [HEADERS, staleRow()] },
      })
      .mockResolvedValueOnce({
        data: {
          values: [
            makeRow(
              makeApp(),
              makeCourse(),
              "https://example.invalid/applications/foreign",
            ),
          ],
        },
      });

    await expect(
      upsertApplicationRow(SCHOOL_ID, APP_ID),
    ).rejects.toThrow("row_changed_before_write");

    expect(getDataWrites()).toHaveLength(0);
    expect(mocks.valuesAppend).not.toHaveBeenCalled();
    expect(mocks.courseUpdate).not.toHaveBeenCalled();
    expectNoDestructiveCalls();
  });

  it("10 | blocks a possible legacy row without admin link", async () => {
    const app = makeApp([
      makeCourse("ac-1", "Course A", null),
    ]);

    mocks.applicationFind.mockResolvedValue(app);

    const legacy = applicationCourseToRowValues(
      app, app.courses[0], null,
    );

    setWorksheet([legacy]);

    await expect(
      upsertApplicationRow(SCHOOL_ID, APP_ID),
    ).rejects.toThrow("possible_legacy_row");

    expectNoWrites();
  });

  it("11 | does not blindly repair a shifted append", async () => {
    const app = makeApp([
      makeCourse("ac-1", "Course A", null),
    ]);

    mocks.applicationFind.mockResolvedValue(app);
    setWorksheet([]);

    mocks.valuesAppend.mockResolvedValue({
      data: {
        updates: {
          updatedRange: `'${SHEET}'!P2:AH2`,
        },
      },
    });

    await expect(
      upsertApplicationRow(SCHOOL_ID, APP_ID),
    ).rejects.toThrow("unexpected_append_range");

    expect(mocks.valuesAppend).toHaveBeenCalledTimes(1);
    expect(getDataWrites()).toHaveLength(0);
    expect(mocks.courseUpdate).not.toHaveBeenCalled();
    expectNoDestructiveCalls();
  });

  it("12 | does not update the row reference on API failure", async () => {
    setWorksheet([
      ["foreign row"],
      staleRow(),
    ]);

    mocks.valuesUpdate
      .mockRejectedValueOnce(
        new Error("Mock Google API failure"),
      );

    await expect(
      upsertApplicationRow(SCHOOL_ID, APP_ID),
    ).rejects.toThrow("SHEETS_WRITE_OUTCOME_UNKNOWN");

    expect(mocks.courseUpdate).not.toHaveBeenCalled();
    expect(mocks.valuesAppend).not.toHaveBeenCalled();
    expectNoDestructiveCalls();
  });
});

describe("Realtime sync job lifecycle", () => {
  const JOB = {
    id: "job-1", schoolId: SCHOOL_ID, applicationId: APP_ID,
    attemptCount: 0, claimedVersion: 1, claimToken: "token-1",
  };

  beforeEach(() => {
    vi.resetAllMocks();

    mocks.quotaReserve.mockResolvedValue(39);
    mocks.quotaPause.mockResolvedValue(
      new Date("2026-12-04T15:05:00Z"),
    );

    mocks.schoolFind.mockResolvedValue({
      googleSheetId: "mock-spreadsheet",
      slug: "test-school",
      name: SHEET,
    });

    mocks.applicationFind.mockResolvedValue(makeApp());

    mocks.metadataGet.mockResolvedValue({
      data: {
        sheets: [{ properties: { title: SHEET } }],
      },
    });

    mocks.valuesUpdate.mockResolvedValue({ data: {} });
    mocks.courseUpdate.mockResolvedValue({});
    mocks.applicationUpdate.mockResolvedValue({});

    mocks.lockAcquire.mockImplementation(async (job: typeof JOB, spreadsheetId: string) => ({
      status: "acquired",
      lock: { spreadsheetId, jobId: job.id, claimToken: job.claimToken, lockToken: "lock-1" },
    }));
    mocks.lockRelease.mockResolvedValue(true);
    mocks.lockReview.mockResolvedValue(true);
    mocks.jobRequest.mockResolvedValue(JOB.id);
    mocks.jobClaim.mockResolvedValue(JOB);
    mocks.jobFinish.mockImplementation(async (job: typeof JOB, outcome: { kind: string }) => ({
      id: job.id, requestedVersion: job.claimedVersion,
      status: outcome.kind === "success" ? "completed" : "pending",
      attemptCount: job.attemptCount + (outcome.kind === "deferred" ? 0 : 1),
    }));

    setWorksheet([makeRow()]);
  });

  it("13 | completes the durable job after successful sync", async () => {
    const app = makeApp([
      makeCourse("ac-1", "Course A", null),
    ]);

    mocks.applicationFind.mockResolvedValue(app);
    setWorksheet([]);

    mocks.valuesAppend.mockResolvedValue({
      data: {
        updates: {
          updatedRange: `'${SHEET}'!A2:S2`,
        },
      },
    });

    const result = await enqueueAndProcessSyncJob(
      SCHOOL_ID, APP_ID,
    );

    expect(result).toBe(true);

    expect(mocks.jobRequest).toHaveBeenCalledWith(SCHOOL_ID, APP_ID);
    expect(mocks.jobClaim).toHaveBeenCalledWith({ jobId: JOB.id });

    expect(mocks.valuesAppend)
      .toHaveBeenCalledTimes(1);

    expect(mocks.jobFinish).toHaveBeenCalledWith(JOB, { kind: "success" });

    expect(
      mocks.jobFinish.mock.invocationCallOrder[0],
    ).toBeGreaterThan(
      mocks.valuesAppend.mock.invocationCallOrder[0],
    );

    expect(
      mocks.jobFinish.mock.invocationCallOrder[0],
    ).toBeGreaterThan(
      mocks.courseUpdate.mock.invocationCallOrder[0],
    );
  });

  it("14 | retains pending job after Google API failure", async () => {
    const error = Object.assign(
      new Error("Quota exceeded for read requests"),
      { code: 429 },
    );

    const retryAt = new Date("2026-12-04T15:05:00Z");

    mocks.valuesGet.mockRejectedValueOnce(error);
    mocks.quotaPause.mockResolvedValueOnce(retryAt);

    await expect(
      enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID),
    ).rejects.toBeInstanceOf(SheetsQuotaDeferredError);

    expect(mocks.quotaPause)
      .toHaveBeenCalledWith(60_000);

    expect(mocks.jobRequest).toHaveBeenCalledTimes(1);

    expect(mocks.jobFinish).toHaveBeenCalledWith(JOB, { kind: "deferred", retryAt: retryAt });

    expect(mocks.valuesAppend).not.toHaveBeenCalled();
    expect(mocks.courseUpdate).not.toHaveBeenCalled();
  });

  it("27 | blocks Google access when shared read quota is unavailable", async () => {
    const retryAt = new Date("2026-12-04T15:05:00Z");

    mocks.quotaReserve.mockRejectedValueOnce(
      new SheetsQuotaDeferredError(retryAt),
    );

    await expect(
      enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID),
    ).rejects.toBeInstanceOf(SheetsQuotaDeferredError);

    expect(mocks.metadataGet).not.toHaveBeenCalled();
    expect(mocks.valuesGet).not.toHaveBeenCalled();
    expectNoWrites();

    expect(mocks.jobFinish).toHaveBeenCalledWith(JOB, { kind: "deferred", retryAt: retryAt });

    expect(mocks.jobFinish).toHaveBeenCalledTimes(1);

    expect(mocks.quotaPause)
      .not.toHaveBeenCalled();
  });

  it("28 | blocks data writes when shared write quota is unavailable", async () => {
    const retryAt = new Date("2026-12-04T15:05:00Z");

    setWorksheet([staleRow()]);

    mocks.quotaReserve.mockImplementation(
      async (kind: string) => {
        if (kind === "write") {
          throw new SheetsQuotaDeferredError(retryAt);
        }

        return 39;
      },
    );

    await expect(
      enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID),
    ).rejects.toBeInstanceOf(SheetsQuotaDeferredError);

    expect(mocks.valuesGet)
      .toHaveBeenCalledTimes(2);

    expectNoWrites();

    expect(mocks.jobFinish).toHaveBeenCalledWith(JOB, { kind: "deferred", retryAt: retryAt });
  });

  it("29 | reserves every request and disables hidden HTTP retries", async () => {
    setWorksheet([staleRow()]);

    await enqueueAndProcessSyncJob(
      SCHOOL_ID, APP_ID,
    );

    expect(
      mocks.quotaReserve.mock.calls,
    ).toEqual([
      ["read"],
      ["read"],
      ["read"],
      ["write"],
    ]);

    for (const request of [
      mocks.metadataGet,
      mocks.valuesGet,
      mocks.valuesUpdate,
    ]) {
      for (const call of request.mock.calls) {
        expect(call[1]).toEqual({
          retry: false,
          timeout: 20_000,
        });
      }
    }

    expect(mocks.quotaPause)
      .not.toHaveBeenCalled();
  });

  it("30 | ordinary API errors still consume a retry attempt", async () => {
    mocks.valuesGet.mockRejectedValueOnce(
      new Error("Mock ordinary API failure"),
    );

    await expect(
      enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID),
    ).rejects.toThrow("Mock ordinary API failure");

    expect(mocks.jobFinish).toHaveBeenCalledWith(JOB, { kind: "failure", message: "Mock ordinary API failure", retryAt: expect.any(Date) });

    expect(mocks.quotaPause)
      .not.toHaveBeenCalled();
  });

  it("31 | preserves the job if shared cooldown persistence fails", async () => {
    const error = Object.assign(
      new Error("Quota exceeded"),
      { code: 429 },
    );

    mocks.valuesGet.mockRejectedValueOnce(error);

    mocks.quotaPause.mockRejectedValueOnce(
      new Error("Mock cooldown storage failure"),
    );

    const consoleSpy = vi.spyOn(console, "error")
      .mockImplementation(() => undefined);

    try {
      await expect(
        enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID),
      ).rejects.toBeInstanceOf(SheetsQuotaDeferredError);

      expect(mocks.jobFinish).toHaveBeenCalledWith(JOB, { kind: "deferred", retryAt: expect.any(Date) });

      expect(consoleSpy).toHaveBeenCalledWith(
        "SHEETS_SHARED_COOLDOWN_PERSIST_FAILED",
      );
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("15 | does not process a job claimed elsewhere", async () => {
    mocks.jobClaim.mockResolvedValue(null);

    const result = await enqueueAndProcessSyncJob(
      SCHOOL_ID, APP_ID,
    );

    expect(result).toBe(false);

    expect(mocks.applicationFind)
      .not.toHaveBeenCalled();

    expect(mocks.valuesUpdate)
      .not.toHaveBeenCalled();

    expect(mocks.valuesAppend)
      .not.toHaveBeenCalled();

    expect(mocks.jobFinish)
      .not.toHaveBeenCalled();
  });

  it("16 | reuses the active job returned by enqueue", async () => {
    const existing = { ...JOB, id: "existing-job", claimedVersion: 4 };
    mocks.jobRequest.mockResolvedValue(existing.id);
    mocks.jobClaim.mockResolvedValue(existing);
    expect(await enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID)).toBe(true);
    expect(mocks.jobRequest).toHaveBeenCalledTimes(1);
    expect(mocks.jobClaim).toHaveBeenCalledWith({ jobId: existing.id });
    expect(mocks.jobFinish).toHaveBeenCalledWith(existing, { kind: "success" });
  });

  it("32 | never finalizes a successful write twice", async () => {
    setWorksheet([staleRow()]);
    mocks.jobFinish.mockRejectedValueOnce(new Error("Mock completion database failure"));
    await expect(enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID)).rejects.toThrow("Mock completion database failure");
    expect(mocks.lockReview).toHaveBeenCalledWith(expect.objectContaining({ jobId: JOB.id }), "completion_persistence_failed");
    expect(mocks.lockRelease).not.toHaveBeenCalled();
    expect(mocks.valuesUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.jobFinish).toHaveBeenCalledTimes(1);
    expect(mocks.jobFinish).toHaveBeenCalledWith(JOB, { kind: "success" });
  });

  it("33 | rejects completion after ownership is lost", async () => {
    mocks.jobFinish.mockResolvedValueOnce(null);
    await expect(enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID)).rejects.toThrow("SYNC_JOB_OWNERSHIP_LOST");
    expect(mocks.lockReview).toHaveBeenCalledWith(expect.objectContaining({ jobId: JOB.id }), "ownership_lost");
    expect(mocks.lockRelease).not.toHaveBeenCalled();
    expect(mocks.jobFinish).toHaveBeenCalledTimes(1);
  });

  it("34 | accepts a successful execution with newer version pending", async () => {
    mocks.jobFinish.mockResolvedValueOnce({ id: JOB.id, status: "pending", requestedVersion: 2, attemptCount: 0 });
    expect(await enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID)).toBe(true);
    expect(mocks.jobFinish).toHaveBeenCalledTimes(1);
    expect(mocks.jobFinish).toHaveBeenCalledWith(JOB, { kind: "success" });
  });

  it("35 | acquires exact spreadsheet before Google access and releases after completion", async () => {
    setWorksheet([staleRow()]);
    expect(await enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID)).toBe(true);
    expect(mocks.lockAcquire).toHaveBeenCalledWith(JOB, "mock-spreadsheet");
    expect(mocks.lockAcquire.mock.invocationCallOrder[0]).toBeLessThan(mocks.metadataGet.mock.invocationCallOrder[0]);
    expect(mocks.lockRelease.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.jobFinish.mock.invocationCallOrder[0]);
    expect(mocks.lockRelease).toHaveBeenCalledWith({ spreadsheetId: "mock-spreadsheet", jobId: JOB.id, claimToken: JOB.claimToken, lockToken: "lock-1" });
    expect(mocks.lockReview).not.toHaveBeenCalled();
  });

  it("36 | defers busy spreadsheet without Google calls or quota pause", async () => {
    mocks.lockAcquire.mockResolvedValueOnce({ status: "busy" });
    await expect(enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID)).rejects.toThrow("SPREADSHEET_SYNC_BUSY");
    expect(mocks.metadataGet).not.toHaveBeenCalled();
    expect(mocks.quotaReserve).not.toHaveBeenCalled();
    expectNoWrites();
    expect(mocks.jobFinish).toHaveBeenCalledWith(JOB, { kind: "deferred", reason: "spreadsheet_busy", retryAt: expect.any(Date) });
    expect(mocks.lockRelease).not.toHaveBeenCalled();
    expect(mocks.lockReview).not.toHaveBeenCalled();
  });

  it("37 | does not write or finalize when lock eligibility is lost", async () => {
    mocks.lockAcquire.mockResolvedValueOnce({ status: "not_eligible" });
    await expect(enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID)).rejects.toThrow("SPREADSHEET_LOCK_NOT_ELIGIBLE");
    expect(mocks.metadataGet).not.toHaveBeenCalled();
    expectNoWrites();
    expect(mocks.jobFinish).not.toHaveBeenCalled();
    expect(mocks.lockRelease).not.toHaveBeenCalled();
  });

  it("38 | preserves the claim when lock acquisition response fails", async () => {
    mocks.lockAcquire.mockRejectedValueOnce(new Error("Mock lock database failure"));
    await expect(enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID)).rejects.toThrow("Mock lock database failure");
    expect(mocks.metadataGet).not.toHaveBeenCalled();
    expect(mocks.jobFinish).not.toHaveBeenCalled();
    expect(mocks.lockRelease).not.toHaveBeenCalled();
  });

  it("39 | quarantines an unknown write outcome without automatic retry", async () => {
    setWorksheet([staleRow()]);
    mocks.valuesUpdate.mockRejectedValueOnce(new Error("Mock request timed out"));
    await expect(enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID)).rejects.toThrow("SHEETS_WRITE_OUTCOME_UNKNOWN");
    expect(mocks.valuesUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.jobFinish).not.toHaveBeenCalled();
    expect(mocks.lockReview).toHaveBeenCalledWith(expect.objectContaining({ jobId: JOB.id }), "write_outcome_unknown");
    expect(mocks.lockRelease).not.toHaveBeenCalled();
  });

  it("40 | defers a confirmed HTTP 429 write rejection and releases safely", async () => {
    setWorksheet([staleRow()]);
    mocks.valuesUpdate.mockRejectedValueOnce(Object.assign(new Error("Quota exceeded"), { response: { status: 429 } }));
    await expect(enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID)).rejects.toBeInstanceOf(SheetsQuotaDeferredError);
    expect(mocks.jobFinish).toHaveBeenCalledWith(JOB, { kind: "deferred", retryAt: expect.any(Date) });
    expect(mocks.lockRelease).toHaveBeenCalledTimes(1);
    expect(mocks.lockReview).not.toHaveBeenCalled();
  });

  it("41 | never repeats completion after a lock release failure", async () => {
    mocks.lockRelease.mockRejectedValueOnce(new Error("Mock release database failure"));
    await expect(enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID)).rejects.toThrow("SPREADSHEET_LOCK_RELEASE_FAILED");
    expect(mocks.jobFinish).toHaveBeenCalledTimes(1);
    expect(mocks.lockRelease).toHaveBeenCalledTimes(1);
    expect(mocks.lockReview).toHaveBeenCalledWith(expect.objectContaining({ jobId: JOB.id }), "manual_review");
  });

  it("42 | releases a held lock when quota is unavailable before any request", async () => {
    mocks.quotaReserve.mockRejectedValueOnce(new SheetsQuotaDeferredError(new Date("2026-12-04T15:05:00Z")));
    await expect(enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID)).rejects.toBeInstanceOf(SheetsQuotaDeferredError);
    expect(mocks.metadataGet).not.toHaveBeenCalled();
    expect(mocks.jobFinish).toHaveBeenCalledTimes(1);
    expect(mocks.lockRelease).toHaveBeenCalledTimes(1);
    expect(mocks.lockReview).not.toHaveBeenCalled();
  });

  it("43 | does not replay an append whose response was lost", async () => {
    mocks.applicationFind.mockResolvedValue(makeApp([makeCourse("ac-1", "Course A", null)]));
    setWorksheet([]);
    mocks.valuesAppend.mockRejectedValueOnce(new Error("Mock append response lost"));
    await expect(enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID)).rejects.toThrow("SHEETS_WRITE_OUTCOME_UNKNOWN");
    expect(mocks.valuesAppend).toHaveBeenCalledTimes(1);
    expect(mocks.courseUpdate).not.toHaveBeenCalled();
    expect(mocks.jobFinish).not.toHaveBeenCalled();
    expect(mocks.lockReview).toHaveBeenCalledWith(expect.objectContaining({ jobId: JOB.id }), "write_outcome_unknown");
    expect(mocks.lockRelease).not.toHaveBeenCalled();
  });

  it("44 | never releases the lock when quarantine persistence fails", async () => {
    setWorksheet([staleRow()]);
    mocks.valuesUpdate.mockRejectedValueOnce(new Error("Mock write response lost"));
    mocks.lockReview.mockRejectedValueOnce(new Error("Mock review database failure"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(enqueueAndProcessSyncJob(SCHOOL_ID, APP_ID)).rejects.toThrow("SHEETS_WRITE_OUTCOME_UNKNOWN");
      expect(spy).toHaveBeenCalledWith("CERTIFICATION_SPREADSHEET_REVIEW_PERSIST_FAILED", "write_outcome_unknown");
      expect(mocks.jobFinish).not.toHaveBeenCalled();
      expect(mocks.lockRelease).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
});
