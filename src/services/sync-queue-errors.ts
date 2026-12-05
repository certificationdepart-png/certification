/**
 * The individual job failure has already been persisted.
 * The queue may continue with other eligible jobs.
 */
export class QueueAttemptRecordedError extends Error {
  constructor(error: unknown) {
    super(
      error instanceof Error
        ? error.message
        : String(error),
    );

    this.name = "QueueAttemptRecordedError";
  }
}

export function isSheetsQuotaDeferred(
  error: unknown,
): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "SHEETS_LOCAL_QUOTA_DEFERRED"
  );
}


/** A durable deferral unrelated to the global Sheets quota. */
export class QueueJobDeferredError extends Error {
  constructor(message = "SPREADSHEET_SYNC_BUSY") {
    super(message);
    this.name = "QueueJobDeferredError";
  }
}
