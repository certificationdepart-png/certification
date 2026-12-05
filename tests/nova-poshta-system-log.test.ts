import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ cities: vi.fn(), warehouses: vi.fn(), write: vi.fn() }));
vi.mock("@/services/nova-poshta.service", () => ({searchCities:mocks.cities,getWarehouses:mocks.warehouses}));
vi.mock("@/services/system-log.service", () => ({createSystemLogRunId:()=>"12345678-1234-4234-8234-123456789abc",tryWriteSystemLog:mocks.write}));
import { searchCitiesForSchool, getWarehousesForSchool } from "@/services/nova-poshta-system-log.service";
import { NovaPoshtaRequestError, type NovaPoshtaErrorCode } from "@/services/nova-poshta-transport.service";
const school="school-1", key="secret-key-test", query="private-query-test";
beforeEach(()=>{vi.resetAllMocks();mocks.write.mockResolvedValue(true);});
describe("Nova Poshta school-scoped failure logging",()=>{
  it("preserves city results and does not log success",async()=>{const rows=[{ref:"r",name:"Kyiv"}];mocks.cities.mockResolvedValue(rows);expect(await searchCitiesForSchool(school,key,query)).toBe(rows);expect(mocks.cities).toHaveBeenCalledWith(key,query);expect(mocks.write).not.toHaveBeenCalled();});
  it("preserves empty warehouse results and does not log a valid empty search",async()=>{mocks.warehouses.mockResolvedValue([]);expect(await getWarehousesForSchool(school,key,"city-ref")).toEqual([]);expect(mocks.warehouses).toHaveBeenCalledWith(key,"city-ref");expect(mocks.write).not.toHaveBeenCalled();});
  const cases: [NovaPoshtaErrorCode,string,string][] = [
    ["KEY_REJECTED","NOVA_POSHTA_KEY_REJECTED","API_REJECTED"],
    ["KEY_MISSING","NOVA_POSHTA_KEY_REJECTED","INVALID_CONFIGURATION"],
    ["API_REJECTED","NOVA_POSHTA_REQUEST_FAILED","API_REJECTED"],
    ["RATE_LIMIT","NOVA_POSHTA_REQUEST_FAILED","API_RATE_LIMIT"],
    ["TIMEOUT","NOVA_POSHTA_REQUEST_FAILED","API_TIMEOUT"],
    ["NETWORK","NOVA_POSHTA_REQUEST_FAILED","UNEXPECTED_ERROR"],
    ["HTTP_ERROR","NOVA_POSHTA_REQUEST_FAILED","UNEXPECTED_ERROR"],
    ["INVALID_RESPONSE","NOVA_POSHTA_REQUEST_FAILED","UNEXPECTED_ERROR"],
  ];
  it.each(cases)("classifies %s without exposing lookup input",async(code,event,errorCode)=>{
    const error=new NovaPoshtaRequestError(code);mocks.cities.mockRejectedValue(error);
    await expect(searchCitiesForSchool(school,key,query)).rejects.toBe(error);
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(mocks.write).toHaveBeenCalledWith({runId:"12345678-1234-4234-8234-123456789abc",schoolId:school,event,count:1,errorCode});
    expect(JSON.stringify(mocks.write.mock.calls)).not.toContain(key);
    expect(JSON.stringify(mocks.write.mock.calls)).not.toContain(query);
  });
  it("sanitizes unknown errors and keeps the original error for the caller",async()=>{const error=new Error(key);mocks.warehouses.mockRejectedValue(error);await expect(getWarehousesForSchool("school-2",key,"ref")).rejects.toBe(error);expect(mocks.write).toHaveBeenCalledWith(expect.objectContaining({schoolId:"school-2",event:"NOVA_POSHTA_REQUEST_FAILED",errorCode:"UNEXPECTED_ERROR"}));expect(JSON.stringify(mocks.write.mock.calls)).not.toContain(key);});
  it("never replaces or retries a failed lookup when logging itself throws",async()=>{const error=new NovaPoshtaRequestError("TIMEOUT");mocks.cities.mockRejectedValue(error);mocks.write.mockRejectedValue(new Error(key));const spy=vi.spyOn(console,"error").mockImplementation(()=>{});try{await expect(searchCitiesForSchool(school,key,query)).rejects.toBe(error);expect(mocks.cities).toHaveBeenCalledTimes(1);expect(spy).toHaveBeenCalledWith("CERTIFICATION_NOVA_POSHTA_LOG_FAILED");}finally{spy.mockRestore();}});
});
