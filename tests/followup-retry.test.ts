import { describe, expect, it } from "vitest";
import { followupRetryAt, readFollowupRetryAfter } from "@/services/telegram/followup-retry.service";
const NOW = Date.parse("2026-12-04T15:00:00Z");
function response(seconds: unknown, status = 429) {
  return new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: seconds } }), { status });
}
describe("Delayed follow-up retry schedule", () => {
  it("preserves existing first-attempt delay without metadata", () => {
    expect(followupRetryAt(1, null, NOW).getTime()).toBe(NOW + 300_000);
  });
  it("preserves existing longer backoff", () => {
    expect(followupRetryAt(3, 60, NOW).getTime()).toBe(NOW + 900_000);
  });
  it("honors Telegram retry_after longer than existing backoff", async () => {
    const seconds = await readFollowupRetryAfter(response(1800));
    expect(seconds).toBe(1800);
    expect(followupRetryAt(1, seconds, NOW).getTime()).toBe(NOW + 1_800_000);
  });
  it("ignores non-429 responses", async () => {
    expect(await readFollowupRetryAfter(response(1800, 500))).toBeNull();
  });
  it("ignores malformed rate-limit JSON", async () => {
    expect(await readFollowupRetryAfter(new Response("not JSON", { status: 429 }))).toBeNull();
  });
  it("ignores contradictory Telegram metadata", async () => {
    const r = new Response(JSON.stringify({ok:true,error_code:429,parameters:{retry_after:600}}),{status:429});
    expect(await readFollowupRetryAfter(r)).toBeNull();
  });
  it.each([-1, 1.5, "1800", 1_000_000_001, null])("ignores invalid delay %s", async value => {
    expect(await readFollowupRetryAfter(response(value))).toBeNull();
  });
});
