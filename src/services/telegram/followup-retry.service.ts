/** Keep the existing follow-up backoff; honor a longer Telegram retry_after. */
export function followupRetryAt(attempt: number, retryAfterSeconds: number | null, now = Date.now()): Date {
  const baseDelay = 5 * attempt * 60_000;
  const serverDelay = retryAfterSeconds !== null && Number.isSafeInteger(retryAfterSeconds) &&
    retryAfterSeconds >= 0 && retryAfterSeconds <= 1_000_000_000
    ? retryAfterSeconds * 1000 : 0;
  return new Date(now + Math.max(baseDelay, serverDelay));
}

/** Read only consistent Telegram rate-limit metadata; preserve the existing fallback. */
export async function readFollowupRetryAfter(response: Response): Promise<number | null> {
  if (response.status !== 429) return null;
  try {
    const body: unknown = await response.json();
    if (!body || typeof body !== "object") return null;
    const data = body as Record<string, unknown>;
    if (data.ok !== false || data.error_code !== 429 ||
        !data.parameters || typeof data.parameters !== "object") return null;
    const seconds = (data.parameters as Record<string, unknown>).retry_after;
    return typeof seconds === "number" && Number.isSafeInteger(seconds) &&
      seconds >= 0 && seconds <= 1_000_000_000 ? seconds : null;
  } catch {
    return null;
  }
}
