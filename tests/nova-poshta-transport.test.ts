import { describe, it, expect, vi } from "vitest";
import { requestNovaPoshta } from "@/services/nova-poshta-transport.service";
import { searchCities, getWarehouses } from "@/services/nova-poshta.service";
const KEY = "test-key-never-real";
const ok = () => Response.json({success:true,data:[{Ref:"ref",Description:"Kyiv",CityRef:"city"}]});
function setup() {
  const call = vi.fn<typeof fetch>();
  const sleep = vi.fn(async (_ms:number) => {});
  return {call,sleep,run:(key=KEY)=>requestNovaPoshta(key,"getCities",{FindByString:"Kyiv",empty:"",missing:undefined},{fetchImpl:call,sleep,now:()=>Date.parse("2026-12-04T10:00:00Z")})};
}
describe("Nova Poshta read-only transport",()=>{
  it("keeps the existing request shape and sets a timeout",async()=>{const x=setup();x.call.mockResolvedValue(ok());expect(await x.run()).toHaveLength(1);const [url,init]=x.call.mock.calls[0];expect(url).toBe("https://api.novaposhta.ua/v2.0/json/");expect(JSON.parse(String(init?.body))).toEqual({apiKey:KEY,modelName:"Address",calledMethod:"getCities",methodProperties:{FindByString:"Kyiv"}});expect(init?.signal).toBeInstanceOf(AbortSignal);expect(init?.redirect).toBe("error");});
  it("does not send an empty key",async()=>{const x=setup();await expect(x.run(" ")).rejects.toMatchObject({code:"KEY_MISSING"});expect(x.call).not.toHaveBeenCalled();});
  it("recognizes the observed expired key code",async()=>{const x=setup();x.call.mockResolvedValue(Response.json({success:false,errorCodes:["20000201204"],errors:[KEY]}));await expect(x.run()).rejects.toMatchObject({code:"KEY_REJECTED",message:"NOVA_POSHTA_KEY_REJECTED"});expect(x.call).toHaveBeenCalledTimes(1);expect(x.sleep).not.toHaveBeenCalled();});
  it("recognizes an explicit expired key message",async()=>{const x=setup();x.call.mockResolvedValue(Response.json({success:false,errors:["API key expired"]}));await expect(x.run()).rejects.toMatchObject({code:"KEY_REJECTED"});expect(x.call).toHaveBeenCalledTimes(1);});
  it("does not classify arbitrary rejection as a bad key",async()=>{const x=setup();x.call.mockResolvedValue(Response.json({success:false,errors:[KEY]}));await expect(x.run()).rejects.toMatchObject({code:"API_REJECTED",message:"NOVA_POSHTA_API_REJECTED"});expect(x.call).toHaveBeenCalledTimes(1);});
  it("does not retry HTTP 400",async()=>{const x=setup();x.call.mockResolvedValue(new Response(KEY,{status:400}));await expect(x.run()).rejects.toMatchObject({code:"HTTP_ERROR"});expect(x.call).toHaveBeenCalledTimes(1);});
  it("does not infer invalid credentials from a bare 403",async()=>{const x=setup();x.call.mockResolvedValue(new Response(null,{status:403}));await expect(x.run()).rejects.toMatchObject({code:"HTTP_ERROR"});expect(x.call).toHaveBeenCalledTimes(1);});
  it("retries transient server errors",async()=>{const x=setup();x.call.mockResolvedValueOnce(new Response(null,{status:503})).mockResolvedValueOnce(ok());expect(await x.run()).toHaveLength(1);expect(x.sleep).toHaveBeenCalledWith(500);});
  it("honors a short Retry-After",async()=>{const x=setup();x.call.mockResolvedValueOnce(new Response(null,{status:429,headers:{"Retry-After":"2"}})).mockResolvedValueOnce(ok());await x.run();expect(x.sleep).toHaveBeenCalledWith(2000);});
  it("does not wait or retry before a long Retry-After",async()=>{const x=setup();x.call.mockResolvedValue(new Response(null,{status:429,headers:{"Retry-After":"120"}}));await expect(x.run()).rejects.toMatchObject({code:"RATE_LIMIT"});expect(x.call).toHaveBeenCalledTimes(1);expect(x.sleep).not.toHaveBeenCalled();});
  it("honors HTTP date Retry-After",async()=>{const x=setup();x.call.mockResolvedValue(new Response(null,{status:503,headers:{"Retry-After":"Fri, 04 Dec 2026 10:00:30 GMT"}}));await expect(x.run()).rejects.toMatchObject({code:"HTTP_ERROR"});expect(x.call).toHaveBeenCalledTimes(1);});
  it("limits network attempts and does not sleep after the last one",async()=>{const x=setup();x.call.mockRejectedValue(new Error(KEY));await expect(x.run()).rejects.toMatchObject({code:"NETWORK",message:"NOVA_POSHTA_NETWORK"});expect(x.call).toHaveBeenCalledTimes(3);expect(x.sleep.mock.calls).toEqual([[500],[1000]]);});
  it("classifies timeouts without exposing error text",async()=>{const x=setup();x.call.mockRejectedValue(new DOMException(KEY,"TimeoutError"));await expect(x.run()).rejects.toMatchObject({code:"TIMEOUT",message:"NOVA_POSHTA_TIMEOUT"});expect(x.call).toHaveBeenCalledTimes(3);});
  it("rejects malformed responses instead of reporting no cities",async()=>{const x=setup();x.call.mockResolvedValue(Response.json({success:true,data:null}));await expect(x.run()).rejects.toMatchObject({code:"INVALID_RESPONSE"});expect(x.call).toHaveBeenCalledTimes(1);});
  it("accepts a valid empty result",async()=>{const x=setup();x.call.mockResolvedValue(Response.json({success:true,data:[]}));expect(await x.run()).toEqual([]);});
  it("does not mix city caches of keys with the same prefix",async()=>{const f=vi.fn<typeof fetch>().mockImplementation(async()=>ok());vi.stubGlobal("fetch",f);try{await searchCities("shared00-A","cache-query-test");await searchCities("shared00-A","cache-query-test");await searchCities("shared00-B","cache-query-test");expect(f).toHaveBeenCalledTimes(2);}finally{vi.unstubAllGlobals();}});
  it("preserves normalized warehouse data and city reference",async()=>{const f=vi.fn<typeof fetch>().mockImplementation(async()=>ok());vi.stubGlobal("fetch",f);try{expect(await getWarehouses("warehouse-test-key","city")).toEqual([{ref:"ref",description:"Kyiv",cityRef:"city",number:undefined,cityDescription:undefined}]);expect(JSON.parse(String(f.mock.calls[0][1]?.body)).methodProperties).toEqual({CityRef:"city"});}finally{vi.unstubAllGlobals();}});
});
