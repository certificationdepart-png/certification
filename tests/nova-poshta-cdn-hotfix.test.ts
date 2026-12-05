import { describe, expect, it, vi } from "vitest";
import { requestNovaPoshta } from "@/services/nova-poshta-transport.service";

const CDN = "https://api-cdn.novaposhta.ua/directory.json";
const KEY = "mock-key-not-real";
const redirect = (location: string, status = 303) => new Response(null, { status, headers: { Location: location } });
const success = () => Response.json({ success: true, data: [{ Ref: "warehouse", CityRef: "city", Number: "1" }] });
function setup() {
  const call = vi.fn<typeof fetch>();
  const sleep = vi.fn(async () => {});
  const run = () => requestNovaPoshta(KEY, "getWarehouses", { CityRef: "city" }, { fetchImpl: call, sleep });
  return { call, sleep, run };
}

describe("Nova Poshta warehouse CDN hotfix", () => {
  it("uses a single credential-free GET on the allowed HTTPS CDN", async () => {
    const x = setup();
    x.call.mockResolvedValueOnce(redirect(CDN)).mockResolvedValueOnce(success());
    expect(await x.run()).toEqual([{ Ref: "warehouse", CityRef: "city", Number: "1" }]);
    expect(x.call).toHaveBeenCalledTimes(2);
    const [firstUrl, firstInit] = x.call.mock.calls[0];
    const [url, init] = x.call.mock.calls[1];
    expect(firstUrl).toBe("https://api.novaposhta.ua/v2.0/json/");
    expect(firstInit?.redirect).toBe("manual");
    expect(url).toBe(CDN);
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(init?.headers).toBeUndefined();
    expect(init?.credentials).toBe("omit");
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBe(firstInit?.signal);
    expect(x.sleep).not.toHaveBeenCalled();
  });
  it.each([
    "http://api-cdn.novaposhta.ua/directory.json",
    "https://api-cdn.novaposhta.ua.evil.example/directory.json",
    "https://api-cdn.novaposhta.ua:8443/directory.json",
    "https://user:pass@api-cdn.novaposhta.ua/directory.json",
    "https://api.novaposhta.ua/directory.json",
    "https://api-cdn.novaposhta.ua/directory.json#fragment",
    "",
  ])("rejects unapproved redirect %s without retry", async location => {
    const x = setup();
    x.call.mockResolvedValue(redirect(location));
    await expect(x.run()).rejects.toMatchObject({ code: "HTTP_ERROR" });
    expect(x.call).toHaveBeenCalledTimes(1);
    expect(x.sleep).not.toHaveBeenCalled();
  });
  it("does not forward a 307 POST", async () => {
    const x = setup(); x.call.mockResolvedValue(redirect(CDN, 307));
    await expect(x.run()).rejects.toMatchObject({ code: "HTTP_ERROR" });
    expect(x.call).toHaveBeenCalledTimes(1);
  });
  it("does not follow a second redirect", async () => {
    const x = setup(); x.call.mockResolvedValueOnce(redirect(CDN)).mockResolvedValueOnce(redirect(CDN));
    await expect(x.run()).rejects.toMatchObject({ code: "HTTP_ERROR" });
    expect(x.call).toHaveBeenCalledTimes(2);
    expect(x.sleep).not.toHaveBeenCalled();
  });
  it("validates the CDN payload using the existing response contract", async () => {
    const x = setup(); x.call.mockResolvedValueOnce(redirect(CDN)).mockResolvedValueOnce(Response.json({ success: true, data: null }));
    await expect(x.run()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    expect(x.call).toHaveBeenCalledTimes(2);
  });
  it.each(["20000401501", 20000401501])("classifies JSON rate limit %s without burst retry", async code => {
    const x = setup(); x.call.mockResolvedValue(Response.json({ success: false, errorCodes: [code], data: [] }));
    await expect(x.run()).rejects.toMatchObject({ code: "RATE_LIMIT" });
    expect(x.call).toHaveBeenCalledTimes(1);
    expect(x.sleep).not.toHaveBeenCalled();
  });
  it("keeps direct warehouse response support", async () => {
    const x = setup(); x.call.mockResolvedValue(success());
    expect(await x.run()).toHaveLength(1);
    expect(x.call).toHaveBeenCalledTimes(1);
  });
});
