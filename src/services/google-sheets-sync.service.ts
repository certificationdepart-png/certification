/**
 * Google Sheets sync for applications.
 * One row per ApplicationCourse — each course in an application gets its own sheet row.
 * Column mapping from docs/work-scope.md "Заявки" structure (A–S, 19 columns).
 */

import type { ApplicationStatus, CertificateFormat, DeliveryMode } from "@prisma/client";
import { google } from "googleapis";

import { env } from "@/lib/env";
import { formatSheetDate } from "@/lib/format-datetime";
import { observability } from "@/lib/observability";
import { prisma } from "@/lib/db";
import { resolvePublicAppBaseUrl } from "@/lib/app-url";
import { routes } from "@/lib/routes";
import { resolveLinkedCourseRow } from "@/services/sheet-row-identity";
import { QueueAttemptRecordedError, QueueJobDeferredError } from "@/services/sync-queue-errors";
import {
  acquireSpreadsheetLock,
  releaseSpreadsheetLock,
  markSpreadsheetLockForReview,
  type SpreadsheetLock,
  type SpreadsheetLockReviewReason,
} from "@/services/spreadsheet-sync-lock.service";

class SpreadsheetWriteOutcomeUnknownError extends Error {
  constructor() {
    super("SHEETS_WRITE_OUTCOME_UNKNOWN");
    this.name = "SpreadsheetWriteOutcomeUnknownError";
  }
}
import { requestSyncJob } from "@/services/sync-job-enqueue.service";
import { claimVersionedSyncJob, finishVersionedSyncJob, type ClaimedSyncJob, type SyncJobOutcome } from "@/services/sync-job-lifecycle.service";
import {
  reserveSheetsQuota,
  pauseSheetsQuota,
  SheetsQuotaDeferredError,
  type SheetsQuotaKind,
} from "@/services/sheets-quota.service";


const BASE_SYNC_RETRY_DELAY_MS = 60_000;
const MAX_SYNC_RETRY_DELAY_MS = 15 * 60_000;

const STATUS_LABELS: Record<ApplicationStatus, string> = {
  new: "новий",
  submitted: "на перевірці",
  approved: "підтверджено",
  rejected: "відхилено",
};

const DELIVERY_LABELS: Record<DeliveryMode, string> = {
  none: "—",
  ua: "Україна",
  abroad: "за кордон",
};

const CERTIFICATE_FORMAT_LABELS: Record<CertificateFormat, string> = {
  electronic: "Електронний",
  physical: "Фізичний",
  both: "Електронний і фізичний",
};

export type ApplicationCourseForSync = {
  id: string;
  externalRowId: number | null;
  certificateFormat: CertificateFormat;
  bprRequired: boolean;
  course: {
    title: string;
    bprSpecialtyCheckLink: string | null;
    bprTestLink: string | null;
  };
};

export type ApplicationForSync = {
  courses: ApplicationCourseForSync[];
  screenshots?: Array<{ id: string }>;
  _count?: { screenshots: number };
  createdAt: Date;
  deliveryMode: DeliveryMode;
  status: ApplicationStatus;
  telegramUserId: string;
  telegramUsername: string | null;
  studentNameUa: string;
  studentNameEn: string;
  deliveryCity: string | null;
  deliveryBranch: string | null;
  deliveryAddress: string | null;
  deliveryCountry: string | null;
  deliveryPhone: string | null;
  deliveryEmail: string | null;
  recipientName: string | null;
  recipientPhone: string | null;
  score: number | null;
  feedbackText: string | null;
};

type ParsedUpdatedRange = {
  startColumn: string;
  endColumn: string;
  rowNumber: number;
};

type FindMatchingCourseRowNumbersOptions = {
  requireAdminLink?: boolean;
};

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getErrorResponseStatus(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const response = (error as { response?: { status?: unknown } }).response;
  if (typeof response?.status === "number") return response.status;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "number") return code;
  if (typeof code === "string" && /^\d+$/.test(code)) return Number.parseInt(code, 10);
  return null;
}

function getHeaderValue(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== "object") return null;
  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === "function") {
    const value = getter.call(headers, name);
    return value == null ? null : String(value);
  }
  const record = headers as Record<string, unknown>;
  const lowerName = name.toLowerCase();
  const value = record[name] ?? record[lowerName];
  return value == null ? null : String(value);
}

function parseRetryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const normalized = value.trim();

  if (/^\d+$/.test(normalized)) {
    const seconds = Number(normalized);

    if (
      Number.isSafeInteger(seconds) &&
      seconds <= 1_000_000_000
    ) {
      return seconds * 1000;
    }

    return null;
  }
  const timestamp = Date.parse(value);
  if (Number.isFinite(timestamp)) return Math.max(timestamp - Date.now(), 0);
  return null;
}

export function getGoogleSheetsRateLimitRetryDelayMs(error: unknown, attempt: number): number | null {
  const message = getErrorMessage(error).toLowerCase();
  const status = getErrorResponseStatus(error);
  const isRateLimited =
    status === 429 ||
    message.includes("quota exceeded") ||
    message.includes("rate limit") ||
    message.includes("too many requests");

  if (!isRateLimited) return null;

  const headers = (error as { response?: { headers?: unknown } })?.response?.headers;
  const retryAfterMs = parseRetryAfterMs(getHeaderValue(headers, "retry-after"));
  const exponentialDelayMs = Math.min(BASE_SYNC_RETRY_DELAY_MS * 2 ** Math.max(attempt - 1, 0), MAX_SYNC_RETRY_DELAY_MS);
  return Math.max(retryAfterMs ?? 0, exponentialDelayMs);
}

/**
 * Map a single ApplicationCourse to row values for columns A–S (19 columns).
 * Each course in an application gets its own row with course-specific columns F, P, S.
 *
 * Column layout:
 *   A Статус | B Дата | C TG ID | D Username | E Тип | F Курс | G ПІБ укр | H ПІБ анг |
 *   I Місто/Адреса | J Відділення | K ПІБ отримувача | L Телефон отримувача |
 *   M Скріни | N Оцінка | O Відгук | P БПР | Q Посилання (адмін) | R Статус | S Формат
 */
export function applicationCourseToRowValues(
  app: ApplicationForSync,
  ac: ApplicationCourseForSync,
  adminApplicationUrl: string | null,
): (string | number)[] {
  const screenshotCount = app._count?.screenshots ?? app.screenshots?.length ?? 0;
  const statusLabel = STATUS_LABELS[app.status] ?? app.status;
  const deliveryLabel = DELIVERY_LABELS[app.deliveryMode] ?? "—";
  const certFormatLabel = CERTIFICATE_FORMAT_LABELS[ac.certificateFormat] ?? ac.certificateFormat;

  let colI: string;  // Місто / Адреса
  let colJ: string;  // Відділення
  let colK: string;  // ПІБ отримувача
  let colL: string;  // Телефон отримувача

  if (app.deliveryMode === "abroad") {
    const country = app.deliveryCountry && app.deliveryCountry !== "—" ? app.deliveryCountry : null;
    const address = app.deliveryAddress && app.deliveryAddress !== "—" ? app.deliveryAddress : null;
    const combined = [country, address].filter(Boolean).join(", ");
    colI = combined.length > 150 ? `${combined.slice(0, 147)}…` : combined || "за кордон";
    colJ = "";
    colK = "";
    const phone = app.deliveryPhone && app.deliveryPhone !== "—" ? app.deliveryPhone : null;
    const email = app.deliveryEmail && app.deliveryEmail !== "—" ? app.deliveryEmail : null;
    if (!phone && email) {
      colL = `Email: ${email}`;
    } else {
      colL = [phone, email].filter(Boolean).join(" / ") || "";
    }
  } else if (app.deliveryMode === "ua") {
    colI = app.deliveryCity ?? "";
    colJ = app.deliveryBranch ?? "";
    colK = app.recipientName ?? "";
    colL = app.recipientPhone ?? "";
  } else {
    // deliveryMode === "none" (electronic certificate)
    colI = "";
    colJ = "";
    colK = "";
    const email = app.deliveryEmail && app.deliveryEmail !== "—" ? app.deliveryEmail : null;
    colL = email ? `Email: ${email}` : "";
  }

  return [
    statusLabel,                                                                            // A
    app.createdAt instanceof Date ? formatSheetDate(app.createdAt) : String(app.createdAt), // B
    app.telegramUserId,                                                                     // C
    app.telegramUsername ?? "",                                                             // D
    deliveryLabel,                                                                          // E
    ac.course.title,                                                                        // F — single course title
    app.studentNameUa,                                                                      // G
    app.studentNameEn,                                                                      // H
    colI,                                                                                   // I — Місто / Адреса
    colJ,                                                                                   // J — Відділення
    colK,                                                                                   // K — ПІБ отримувача
    colL,                                                                                   // L — Телефон отримувача
    screenshotCount,                                                                        // M
    app.score ?? "",                                                                        // N
    app.feedbackText ?? "",                                                                 // O
    ac.bprRequired ? "Так" : "Ні",                                                         // P — per-course BPR flag
    toAdminApplicationHyperlink(adminApplicationUrl),                                       // Q
    statusLabel,                                                                            // R
    certFormatLabel,                                                                        // S — certificate format chosen by student
  ];
}

export function parseUpdatedRange(updatedRange: string): ParsedUpdatedRange | null {
  const match = updatedRange.match(/!([A-Z]+)(\d+)(?::([A-Z]+)\d+)?$/);
  if (!match) {
    return null;
  }

  const rowNumber = Number.parseInt(match[2], 10);
  if (!Number.isInteger(rowNumber) || rowNumber < 1) {
    return null;
  }

  return {
    startColumn: match[1],
    endColumn: match[3] ?? match[1],
    rowNumber,
  };
}

/** @deprecated Use applicationCourseToRowValues instead. Kept for backward compatibility. */
export function applicationToRowValues(
  app: ApplicationForSync,
  adminApplicationUrl: string | null,
): (string | number)[] {
  const firstCourse = app.courses[0];
  if (!firstCourse) {
    // Fallback: empty course data
    const screenshotCount = app._count?.screenshots ?? app.screenshots?.length ?? 0;
    const statusLabel = STATUS_LABELS[app.status] ?? app.status;
    const deliveryLabel = DELIVERY_LABELS[app.deliveryMode] ?? "—";
    return [
      statusLabel,
      app.createdAt instanceof Date ? formatSheetDate(app.createdAt) : String(app.createdAt),
      app.telegramUserId,
      app.telegramUsername ?? "",
      deliveryLabel,
      "",
      app.studentNameUa,
      app.studentNameEn,
      app.deliveryCity ?? "",
      app.deliveryBranch ?? "",
      "",
      "",
      screenshotCount,
      app.score ?? "",
      app.feedbackText ?? "",
      "Ні",
      toAdminApplicationHyperlink(adminApplicationUrl),
      statusLabel,
      "",
    ];
  }
  return applicationCourseToRowValues(app, firstCourse, adminApplicationUrl);
}

function escapeSheetsFormulaString(value: string): string {
  // In Sheets formulas, `"` is escaped by doubling it.
  return value.replace(/"/g, '""');
}

function toAdminApplicationHyperlink(adminApplicationUrl: string | null): string {
  if (!adminApplicationUrl) return "";
  const safeUrl = escapeSheetsFormulaString(adminApplicationUrl);
  // Label can be anything; keep it short to fit better in the sheet UI.
  // UA Sheets locale commonly uses `;` between HYPERLINK args.
  return `=HYPERLINK("${safeUrl}";"Відкрити")`;
}

export function findMatchingCourseRowNumbers(
  rows: unknown[][],
  application: ApplicationForSync & { createdAt: Date; telegramUserId: string },
  course: ApplicationCourseForSync,
  adminApplicationUrl: string | null,
  options: FindMatchingCourseRowNumbersOptions = {},
): number[] {
  const expectedDate = formatSheetDate(application.createdAt);
  const expectedTgId = application.telegramUserId;
  const expectedCourseTitle = course.course.title;
  const expectedNameUa = application.studentNameUa;
  const expectedNameEn = application.studentNameEn;
  const expectedCertFormat = CERTIFICATE_FORMAT_LABELS[course.certificateFormat] ?? course.certificateFormat;
  const expectedAdminLink = toAdminApplicationHyperlink(adminApplicationUrl);

  const strictMatches: number[] = [];
  const looseMatches: number[] = [];

  for (let i = 0; i < rows.length; i++) {
    const rowValues = rows[i] ?? [];
    const rowNumber = i + 2;

    for (let offset = 0; offset + 18 < rowValues.length; offset++) {
      if (
        normalizeSheetCell(rowValues[offset + 1]) !== expectedDate ||
        normalizeSheetCell(rowValues[offset + 2]) !== expectedTgId ||
        normalizeSheetCell(rowValues[offset + 5]) !== expectedCourseTitle ||
        normalizeSheetCell(rowValues[offset + 6]) !== expectedNameUa ||
        normalizeSheetCell(rowValues[offset + 7]) !== expectedNameEn ||
        normalizeSheetCell(rowValues[offset + 18]) !== expectedCertFormat
      ) {
        continue;
      }

      const hasExpectedAdminLink =
        expectedAdminLink.length > 0 &&
        normalizeSheetCell(rowValues[offset + 16]) === expectedAdminLink;

      if (hasExpectedAdminLink) {
        strictMatches.push(rowNumber);
      } else if (!options.requireAdminLink) {
        looseMatches.push(rowNumber);
      }
    }
  }

  return strictMatches.length > 0 ? strictMatches : looseMatches;
}

const SHEETS_REQUEST_OPTIONS = {
  retry: false,
  timeout: 20_000,
};

/**
 * Reserve quota before every Sheets API operation.
 * Do not wait for quota inside a serverless invocation.
 */
export async function withSheetsQuota<T>(
  kind: SheetsQuotaKind,
  request: () => Promise<T>,
): Promise<T> {
  await reserveSheetsQuota(kind);

  try {
    return await request();
  } catch (error) {
    const responseStatus = (error as { response?: { status?: unknown } } | null)?.response?.status;
    if (kind === "write" && responseStatus !== 429) {
      // A transport failure does not prove that Google rejected the mutation.
      throw new SpreadsheetWriteOutcomeUnknownError();
    }
    const delayMs =
      getGoogleSheetsRateLimitRetryDelayMs(error, 1);

    if (delayMs === null) {
      throw error;
    }

    // Google explicitly reported quota exhaustion.
    // Pause all schools, without consuming a job attempt.
    let retryAt: Date;

    try {
      retryAt = await pauseSheetsQuota(delayMs);
    } catch {
      // Preserve the current job even if shared cooldown
      // persistence fails. Other instances may not see
      // this cooldown until database access is restored.
      console.error("SHEETS_SHARED_COOLDOWN_PERSIST_FAILED");

      retryAt = new Date(Date.now() + delayMs);
    }

    throw new SheetsQuotaDeferredError(retryAt);
  }
}

export function getSheetsClient() {
  const b64 = env.GOOGLE_SERVICE_ACCOUNT_JSON_B64;
  const jsonFromEnv = env.GOOGLE_SERVICE_ACCOUNT_JSON;

  let json: string | undefined;
  if (b64) {
    try {
      json = Buffer.from(b64, "base64").toString("utf8");
    } catch {
      throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON_B64 is not valid base64");
    }
  } else {
    json = jsonFromEnv;
  }

  if (!json) {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON (or ..._B64) is not configured");
  }

  const raw = json.trim();
  const candidates: string[] = [raw];

  // Some `.env` setups can accidentally wrap the whole JSON string in quotes.
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"))
  ) {
    candidates.push(raw.slice(1, -1));
  }

  let credentials: { client_email?: string; private_key?: string } | undefined;
  let lastErr: unknown;
  for (const candidate of candidates) {
    try {
      credentials = JSON.parse(candidate) as {
        client_email?: string;
        private_key?: string;
      };
      lastErr = undefined;
      break;
    } catch (err) {
      lastErr = err;
    }
  }

  if (!credentials || !credentials.client_email || !credentials.private_key) {
    const start = raw.slice(0, 80).replace(/\n/g, "\\n");
    throw new Error(
      [
        "Invalid Google service account JSON for GOOGLE_SERVICE_ACCOUNT_JSON (or ..._B64).",
        lastErr ? `Parse error: ${String(lastErr)}` : undefined,
        "Ensure the env value contains valid JSON starting with `{` and ending with `}`.",
        `Value starts with: ${start}${raw.length > 80 ? "..." : ""}`,
      ]
        .filter(Boolean)
        .join(" "),
    );
  }

  const auth = new google.auth.GoogleAuth({
    credentials: {
      client_email: credentials.client_email,
      private_key: credentials.private_key.replace(/\\n/g, "\n"),
    },
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  return google.sheets({ version: "v4", auth });
}

/**
 * Ensure header row exists in the sheet. Creates it if missing.
 */
async function ensureHeaderRow(
  sheets: ReturnType<typeof getSheetsClient>,
  spreadsheetId: string,
  worksheetTitle: string,
  currentHeader: readonly unknown[],
): Promise<void> {
  const range = buildA1Range(worksheetTitle, "A1:S1");

  const headers = [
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
  ] as const;

  if (sameManagedValues(currentHeader, headers)) {
    return;
  }

  // Never overwrite a non-empty unexpected header.
  if (
    currentHeader.slice(0, headers.length).some(
      (value) => value != null && value !== "",
    )
  ) {
    throw new Error("SHEET_ROW_REVIEW_REQUIRED: header_mismatch");
  }

  await withSheetsQuota("write", () => sheets.spreadsheets.values.update({
    spreadsheetId,
    range,
    valueInputOption: "RAW",
    requestBody: { values: [headers as unknown as string[]] },
  }, SHEETS_REQUEST_OPTIONS));
}

/**
 * Skip a write only when every managed value is equal.
 * Trailing empty cells may be omitted by Google Sheets.
 * Do not normalize arbitrary numeric or formatted values.
 */
function sameManagedValues(
  actual: readonly unknown[],
  expected: readonly unknown[],
): boolean {
  return expected.every((value, index) => {
    const actualValue = actual[index] ?? "";
    const expectedValue = value ?? "";

    if (actualValue === expectedValue) {
      return true;
    }

    // Google Sheets may parse a Telegram ID as a number.
    // Allow this equivalence only in column C.
    return (
      index === 2 &&
      typeof actualValue === "number" &&
      Number.isSafeInteger(actualValue) &&
      typeof expectedValue === "string" &&
      /^\d+$/.test(expectedValue) &&
      String(actualValue) === expectedValue
    );
  });
}

async function writeWorksheetRow(
  sheets: ReturnType<typeof getSheetsClient>,
  spreadsheetId: string,
  worksheetTitle: string,
  rowNumber: number,
  rowValues: (string | number)[],
): Promise<void> {
  await withSheetsQuota("write", () => sheets.spreadsheets.values.update({
    spreadsheetId,
    range: buildA1Range(worksheetTitle, `A${rowNumber}:S${rowNumber}`),
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [rowValues] },
  }, SHEETS_REQUEST_OPTIONS));
}

async function overwriteWorksheetRow(
  sheets: ReturnType<typeof getSheetsClient>,
  spreadsheetId: string,
  worksheetTitle: string,
  rowNumber: number,
  rowValues: (string | number)[],
): Promise<void> {
  await writeWorksheetRow(sheets, spreadsheetId, worksheetTitle, rowNumber, rowValues);
}

/**
 * Upsert rows for all courses in an application: one sheet row per ApplicationCourse.
 *
 * Migration strategy for existing applications (Application.externalRowId set):
 *   - First course overwrites the legacy single row (replace strategy).
 *   - Additional courses are appended as new rows.
 *   - After all courses are processed, Application.externalRowId is nulled out
 *     (tracking moves to ApplicationCourse.externalRowId).
 */
export async function upsertApplicationRow(
  schoolId: string,
  applicationId: string,
  beforeRemote?: (spreadsheetId: string) => Promise<void>,
): Promise<{ externalRowId: number }> {
  if (!env.GOOGLE_SERVICE_ACCOUNT_JSON && !env.GOOGLE_SERVICE_ACCOUNT_JSON_B64) {
    throw new Error("Google service account is not configured (GOOGLE_SERVICE_ACCOUNT_JSON or ..._B64)");
  }

  const school = await prisma.school.findUnique({
    where: { id: schoolId },
    select: { googleSheetId: true, slug: true, name: true },
  });
  if (!school) {
    throw new Error("School not found");
  }

  const application = await prisma.application.findFirst({
    where: { id: applicationId, schoolId },
    include: {
      courses: {
        include: {
          course: {
            select: {
              title: true,
              bprSpecialtyCheckLink: true,
              bprTestLink: true,
            },
          },
        },
        orderBy: { createdAt: "asc" },
      },
      _count: { select: { screenshots: true } },
    },
  });
  if (!application) {
    throw new Error("Application not found");
  }

  const sheets = getSheetsClient();
  const spreadsheetId = school.googleSheetId;
  if (beforeRemote) await beforeRemote(spreadsheetId);
  // Each school uses its own worksheet tab inside the spreadsheet.
  // Requested behavior: use ONLY the human `name` (no slug fallback).
  const worksheetTitle = school.name;
  if (!worksheetTitle) {
    throw new Error("School.name is required to create/use worksheet tab");
  }

  await ensureWorksheetExists(sheets, spreadsheetId, worksheetTitle);


  const publicBaseUrl = resolvePublicAppBaseUrl();
  const adminApplicationUrl = publicBaseUrl ? `${publicBaseUrl}${routes.admin.applicationDetail(applicationId)}` : null;
  const dataRange = buildA1Range(worksheetTitle, "A:S");

  const appForSync = application as unknown as ApplicationForSync & { externalRowId: number | null };
  const legacyRowId: number | null = appForSync.externalRowId;
  let lastRowId = 0;

  // One worksheet snapshot for preflight validation of all courses.
  const snapshot = await withSheetsQuota("read", () => sheets.spreadsheets.values.get({
    spreadsheetId,
    range: buildA1Range(worksheetTitle, "A1:ZZ"),
    valueRenderOption: "FORMULA",
    dateTimeRenderOption: "FORMATTED_STRING",
  }, SHEETS_REQUEST_OPTIONS));

  const snapshotValues = snapshot.data.values ?? [];
  const currentHeader = snapshotValues[0] ?? [];
  const rows = snapshotValues.slice(1);

  const plans: Array<{
    ac: ApplicationCourseForSync;
    rowValues: (string | number)[];
    targetRowId: number | null;
  }> = [];

  const claimedRows = new Set<number>();
  const courseTitles = new Set<string>();

  // Validate all courses before writing application data.
  for (let i = 0; i < application.courses.length; i++) {
    const ac = application.courses[i] as unknown as ApplicationCourseForSync;
    const rowValues = applicationCourseToRowValues(
      appForSync,
      ac,
      adminApplicationUrl,
    );

    const title = ac.course.title.trim();

    if (courseTitles.has(title)) {
      throw new Error("SHEET_ROW_REVIEW_REQUIRED: duplicate_course_title");
    }

    courseTitles.add(title);

    const savedRowId =
      ac.externalRowId ?? (i === 0 ? legacyRowId : null);

    const result = resolveLinkedCourseRow(
      rows,
      rowValues,
      savedRowId,
    );

    if (result.kind === "matched") {
      if (claimedRows.has(result.rowNumber)) {
        throw new Error("SHEET_ROW_REVIEW_REQUIRED: shared_row");
      }

      claimedRows.add(result.rowNumber);

      plans.push({
        ac,
        rowValues,
        targetRowId: result.rowNumber,
      });

      continue;
    }

    if (result.kind !== "missing") {
      throw new Error(`SHEET_ROW_REVIEW_REQUIRED: ${result.kind}`);
    }

    // Never automatically append a replacement for a linked row.
    if (savedRowId != null || legacyRowId != null) {
      throw new Error("SHEET_ROW_REVIEW_REQUIRED: linked_row_missing");
    }

    plans.push({
      ac,
      rowValues,
      targetRowId: null,
    });
  }

  if (plans.length === 0) {
    throw new Error("SHEET_ROW_REVIEW_REQUIRED: no_courses");
  }

  const missingPlans = plans.filter(
    (plan) => plan.targetRowId === null,
  );

  if (missingPlans.length > 0) {
    // Look for unmatched rows that refer to this application,
    // including old or differently formatted admin URLs.
    const unmatchedApplicationRow = rows.some((row, index) =>
      !claimedRows.has(index + 2) &&
      row.some((cell) =>
        String(cell ?? "").includes(`/${applicationId}`),
      ),
    );

    if (unmatchedApplicationRow) {
      throw new Error("SHEET_ROW_REVIEW_REQUIRED: unmatched_application_row");
    }

    // Legacy rows may not have a usable admin formula.
    const formattedSnapshot = await withSheetsQuota("read", () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: buildA1Range(worksheetTitle, "A2:ZZ"),
      valueRenderOption: "FORMATTED_VALUE",
    }, SHEETS_REQUEST_OPTIONS));

    const formattedRows = formattedSnapshot.data.values ?? [];

    for (const plan of missingPlans) {
      const possibleMatches = findMatchingCourseRowNumbers(
        formattedRows,
        appForSync,
        plan.ac,
        null,
      );

      if (possibleMatches.length > 0) {
        throw new Error("SHEET_ROW_REVIEW_REQUIRED: possible_legacy_row");
      }
    }
  }

  // Header update only after the complete preflight has passed.
  await ensureHeaderRow(sheets, spreadsheetId, worksheetTitle, currentHeader);

  for (const plan of plans) {
    const { ac, rowValues, targetRowId } = plan;

    if (targetRowId != null) {
      const snapshotValues =
        rows[targetRowId - 2] ?? [];

      const snapshotRowIsCurrent =
        legacyRowId == null &&
        ac.externalRowId === targetRowId &&
        sameManagedValues(snapshotValues, rowValues);

      // Preflight already confirmed unique row ownership.
      // If neither Sheets nor the DB reference needs changing,
      // there is no additional write to protect.
      if (snapshotRowIsCurrent) {
        lastRowId = targetRowId;
        continue;
      }

      // Re-check ownership immediately before updating this row.
      const current = await withSheetsQuota("read", () => sheets.spreadsheets.values.get({
        spreadsheetId,
        range: buildA1Range(
          worksheetTitle,
          `A${targetRowId}:ZZ${targetRowId}`,
        ),
        valueRenderOption: "FORMULA",
        dateTimeRenderOption: "FORMATTED_STRING",
      }, SHEETS_REQUEST_OPTIONS));

      const currentIdentity = resolveLinkedCourseRow(
        current.data.values ?? [],
        rowValues,
        null,
      );

      if (
        currentIdentity.kind !== "matched" ||
        currentIdentity.rowNumber !== 2
      ) {
        throw new Error("SHEET_ROW_REVIEW_REQUIRED: row_changed_before_write");
      }

      const currentValues = current.data.values?.[0] ?? [];

      // Ownership has already been verified.
      // Avoid rewriting rows that are already up to date.
      if (!sameManagedValues(currentValues, rowValues)) {
        await overwriteWorksheetRow(
          sheets,
          spreadsheetId,
          worksheetTitle,
          targetRowId,
          rowValues,
        );
      }

      if (ac.externalRowId !== targetRowId) {
        await prisma.applicationCourse.update({
          where: { id: ac.id },
          data: { externalRowId: targetRowId },
        });
      }

      lastRowId = targetRowId;
      continue;
    }

    // Only unlinked courses without detected legacy matches
    // may enter the append path.
    const appendRes = await withSheetsQuota("write", () => sheets.spreadsheets.values.append({
      spreadsheetId,
      range: dataRange,
      valueInputOption: "USER_ENTERED",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: [rowValues] },
    }, SHEETS_REQUEST_OPTIONS));

    const updatedRange = appendRes.data.updates?.updatedRange;
    const parsedRange = updatedRange
      ? parseUpdatedRange(updatedRange)
      : null;

    const exactRange = updatedRange?.match(/!A(\d+):S(\d+)$/);

    if (
      !parsedRange ||
      !exactRange ||
      exactRange[1] !== exactRange[2] ||
      parsedRange.rowNumber < 2 ||
      parsedRange.startColumn !== "A" ||
      parsedRange.endColumn !== "S"
    ) {
      // Do not overwrite or clear a shifted append automatically.
      throw new Error("SHEET_ROW_REVIEW_REQUIRED: unexpected_append_range");
    }

    await prisma.applicationCourse.update({
      where: { id: ac.id },
      data: { externalRowId: parsedRange.rowNumber },
    });

    lastRowId = parsedRange.rowNumber;
  }

  // After migrating all courses, clear the legacy Application.externalRowId.
  if (legacyRowId != null) {
    await prisma.application.update({
      where: { id: applicationId },
      data: { externalRowId: null },
    });
  }

  return { externalRowId: lastRowId };
}

/**
 * Enqueue a sync job for an application. Idempotent: skips if pending job exists.
 */
export async function enqueueSyncJob(schoolId: string, applicationId: string): Promise<string> {
  return requestSyncJob(schoolId, applicationId);
}

export async function enqueueAndProcessSyncJob(schoolId: string, applicationId: string): Promise<boolean> {
  const jobId = await enqueueSyncJob(schoolId, applicationId);
  return processSyncJobById(jobId);
}

async function preserveSpreadsheetForReview(
  lock: SpreadsheetLock,
  reason: SpreadsheetLockReviewReason,
): Promise<void> {
  try {
    if (!await markSpreadsheetLockForReview(lock, reason)) {
      console.error("CERTIFICATION_SPREADSHEET_REVIEW_NOT_RECORDED", reason);
    }
  } catch {
    // Never unlock as a fallback. An existing held row remains a barrier.
    console.error("CERTIFICATION_SPREADSHEET_REVIEW_PERSIST_FAILED", reason);
  }
}

async function processClaimedSyncJob(job: ClaimedSyncJob): Promise<boolean> {
  let outcome: SyncJobOutcome;
  let syncError: unknown;
  const state: { lock?: SpreadsheetLock; acquisitionFailed: boolean } = { acquisitionFailed: false };

  try {
    await upsertApplicationRow(job.schoolId, job.applicationId, async (spreadsheetId) => {
      state.acquisitionFailed = true;
      const acquired = await acquireSpreadsheetLock(job, spreadsheetId);
      if (acquired.status === "busy") {
        state.acquisitionFailed = false;
        throw new QueueJobDeferredError();
      }
      if (acquired.status !== "acquired") {
        throw new Error("SPREADSHEET_LOCK_NOT_ELIGIBLE");
      }
      state.lock = acquired.lock;
      state.acquisitionFailed = false;
    });
    outcome = { kind: "success" };
  } catch (error) {
    // The acquisition response may itself have been lost after INSERT.
    // Leave the claim for explicit recovery; never guess at lock ownership.
    if (state.acquisitionFailed) throw error;

    if (error instanceof SpreadsheetWriteOutcomeUnknownError) {
      if (state.lock) await preserveSpreadsheetForReview(state.lock, "write_outcome_unknown");
      // Keep the job processing and the spreadsheet locked.
      // Recovery must inspect the remote state before replaying.
      throw error;
    }
    if (state.lock && getErrorMessage(error).includes("unexpected_append_range")) {
      await preserveSpreadsheetForReview(state.lock, "manual_review");
      throw error;
    }
    syncError = error;
    if (error instanceof QueueJobDeferredError) {
      outcome = { kind: "deferred", reason: "spreadsheet_busy", retryAt: new Date(Date.now() + 30_000) };
    } else if (error instanceof SheetsQuotaDeferredError) {
      outcome = { kind: "deferred", retryAt: error.retryAt };
    } else {
      const attempt = job.attemptCount + 1;
      const retryDelayMs = getGoogleSheetsRateLimitRetryDelayMs(error, attempt) ??
        Math.min(BASE_SYNC_RETRY_DELAY_MS * 2 ** Math.max(attempt - 1, 0), MAX_SYNC_RETRY_DELAY_MS);
      outcome = { kind: "failure", message: getErrorMessage(error), retryAt: new Date(Date.now() + retryDelayMs) };
    }
  }

  const lock = state.lock;
  const result = await (async () => {
    try {
      return await finishVersionedSyncJob(job, outcome);
    } catch (error) {
      if (lock) await preserveSpreadsheetForReview(lock, "completion_persistence_failed");
      throw error;
    }
  })();
  if (!result) {
    if (lock) await preserveSpreadsheetForReview(lock, "ownership_lost");
    throw new Error("SYNC_JOB_OWNERSHIP_LOST");
  }

  if (lock) {
    try {
      if (!await releaseSpreadsheetLock(lock)) throw new Error("SPREADSHEET_LOCK_RELEASE_FAILED");
    } catch {
      // A release may have committed despite loss of its response.
      // Token-scoped quarantine cannot affect a different owner's lock.
      await preserveSpreadsheetForReview(lock, "manual_review");
      throw new Error("SPREADSHEET_LOCK_RELEASE_FAILED");
    }
  }

  if (outcome.kind === "deferred") {
    if (outcome.reason === "spreadsheet_busy") throw syncError;
    observability.increment("sync.quota.deferred.total");
    throw syncError;
  }
  if (outcome.kind === "failure") {
    if (result.status === "failed") observability.increment("sync.failed.total");
    throw new QueueAttemptRecordedError(syncError);
  }
  if (result.status === "completed") observability.increment("sync.processed.total");
  return true;
}

export async function processSyncJobById(jobId: string): Promise<boolean> {
  const job = await claimVersionedSyncJob({ jobId });
  return job ? processClaimedSyncJob(job) : false;
}

export async function processOneSyncJob(): Promise<boolean> {
  const job = await claimVersionedSyncJob();
  return job ? processClaimedSyncJob(job) : false;
}

export async function processOneSyncJobForSchool(schoolId: string): Promise<boolean> {
  const job = await claimVersionedSyncJob({ schoolId });
  return job ? processClaimedSyncJob(job) : false;
}

function quoteSheetTitleForA1(sheetTitle: string): string {
  // Google Sheets A1 notation requires tab names with special characters to be quoted.
  // Escaping rule: single quote inside the title is doubled.
  return `'${sheetTitle.replace(/'/g, "''")}'`;
}

function buildA1Range(sheetTitle: string, a1Range: string): string {
  return `${quoteSheetTitleForA1(sheetTitle)}!${a1Range}`;
}

async function ensureWorksheetExists(
  sheets: ReturnType<typeof getSheetsClient>,
  spreadsheetId: string,
  worksheetTitle: string,
): Promise<void> {
  const res = await withSheetsQuota("read", () => sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties.title",
  }, SHEETS_REQUEST_OPTIONS));

  const sheetList = (res.data.sheets ?? []) as Array<{
    properties?: { title?: string };
  }>;

  const existingTitles = new Set<string>(
    sheetList
      .map((s) => s.properties?.title)
      .filter((t): t is string => typeof t === "string" && t.length > 0),
  );

  if (existingTitles.has(worksheetTitle)) return;

  await withSheetsQuota("write", () => sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [
        {
          addSheet: {
            properties: { title: worksheetTitle },
          },
        },
      ],
    },
  }, SHEETS_REQUEST_OPTIONS));
}

function normalizeSheetCell(value: unknown): string {
  return String(value ?? "").trim();
}
