/** Read-only Nova Poshta transport. Never expose credentials or raw API responses. */
export type NovaPoshtaErrorCode = "KEY_MISSING" | "KEY_REJECTED" | "API_REJECTED" | "RATE_LIMIT" | "TIMEOUT" | "NETWORK" | "HTTP_ERROR" | "INVALID_RESPONSE";
export class NovaPoshtaRequestError extends Error {
  constructor(public readonly code: NovaPoshtaErrorCode) {
    super(`NOVA_POSHTA_${code}`);
    this.name = "NovaPoshtaRequestError";
  }
}
const API_URL = "https://api.novaposhta.ua/v2.0/json/";
const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 5_000;
const MAX_RETRY_WAIT_MS = 2_000;
type Dependencies = { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number };
function keyRejected(body: Record<string, unknown>): boolean {
  const codes = Array.isArray(body.errorCodes) ? body.errorCodes : [];
  if (codes.some(code => code === "20000201204" || code === 20000201204)) return true;
  const errors = Array.isArray(body.errors) ? body.errors : [];
  return errors.some(e => typeof e === "string" && /(?:\bapi[ _-]*key\b[^\n]{0,80}\b(?:expired|invalid|incorrect|not valid|not found|disabled|revoked)\b|\b(?:invalid|expired|incorrect|disabled|revoked)\s+api[ _-]*key\b)/i.test(e));
}
function retryAfterMs(header: string | null, now: number): number {
  if (header == null || !header.trim()) return 0;
  const value = header.trim();
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds * 1000 : Infinity;
  }
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}
export async function requestNovaPoshta<T>(
  apiKey: string, method: "getCities" | "getWarehouses",
  methodProperties: Record<string, string | number | undefined>, deps: Dependencies = {},
): Promise<T[]> {
  if (!apiKey.trim()) throw new NovaPoshtaRequestError("KEY_MISSING");
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const body = JSON.stringify({ apiKey, modelName: "Address", calledMethod: method,
    methodProperties: Object.fromEntries(Object.entries(methodProperties).filter(([, v]) => v !== undefined && v !== "")) });
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    let failure: NovaPoshtaRequestError;
    let retry = false;
    let wait = 500 * 2 ** attempt;
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    try {
      let response = await fetchImpl(API_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body, signal, redirect: method === "getWarehouses" ? "manual" : "error", cache: "no-store" });
      // The warehouse directory can be served through a single NP CDN GET.
      // Never forward the original POST body or credentials to the CDN.
      if (method === "getWarehouses" && response.status === 303) {
        const location = response.headers.get("Location");
        let target: URL;
        try {
          if (!location) throw new Error("Missing location");
          target = new URL(location, API_URL);
        } catch {
          throw new NovaPoshtaRequestError("HTTP_ERROR");
        }
        if (target.protocol !== "https:" || target.hostname !== "api-cdn.novaposhta.ua" ||
            target.port || target.username || target.password || target.hash) {
          throw new NovaPoshtaRequestError("HTTP_ERROR");
        }
        response = await fetchImpl(target.href, {
          method: "GET", signal, redirect: "manual", cache: "no-store", credentials: "omit",
        });
        if (response.status >= 300 && response.status < 400) {
          throw new NovaPoshtaRequestError("HTTP_ERROR");
        }
      } else if (response.status >= 300 && response.status < 400) {
        throw new NovaPoshtaRequestError("HTTP_ERROR");
      }
      if (response.status === 429) {
        failure = new NovaPoshtaRequestError("RATE_LIMIT");
        wait = Math.max(wait, retryAfterMs(response.headers.get("Retry-After"), now()));
        retry = true;
      } else if (response.status >= 500 && response.status <= 599) {
        failure = new NovaPoshtaRequestError("HTTP_ERROR");
        wait = Math.max(wait, retryAfterMs(response.headers.get("Retry-After"), now()));
        retry = true;
      } else if (!response.ok) {
        failure = new NovaPoshtaRequestError("HTTP_ERROR");
      } else {
        const raw: unknown = await response.json();
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new NovaPoshtaRequestError("INVALID_RESPONSE");
        const payload = raw as Record<string, unknown>;
        if (payload.success === false) {
          if (keyRejected(payload)) throw new NovaPoshtaRequestError("KEY_REJECTED");
          if (Array.isArray(payload.errorCodes) && payload.errorCodes.some(code => code === "20000401501" || code === 20000401501)) {
            // A logical rate limit has no reliable Retry-After. Do not burst-retry it.
            throw new NovaPoshtaRequestError("RATE_LIMIT");
          }
          throw new NovaPoshtaRequestError("API_REJECTED");
        }
        if (payload.success !== true || !Array.isArray(payload.data)) throw new NovaPoshtaRequestError("INVALID_RESPONSE");
        if (payload.data.some(row => !row || typeof row !== "object" || Array.isArray(row))) throw new NovaPoshtaRequestError("INVALID_RESPONSE");
        return payload.data as T[];
      }
    } catch (error) {
      if (error instanceof NovaPoshtaRequestError) throw error;
      const timeout = signal.aborted || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
      failure = new NovaPoshtaRequestError(timeout ? "TIMEOUT" : error instanceof SyntaxError ? "INVALID_RESPONSE" : "NETWORK");
      retry = failure.code !== "INVALID_RESPONSE";
    }
    if (!retry || attempt === MAX_ATTEMPTS - 1 || wait > MAX_RETRY_WAIT_MS) throw failure;
    await sleep(wait);
  }
  throw new NovaPoshtaRequestError("NETWORK");
}
