import { describe, expect, it } from "vitest";
import { isNovaPoshtaDisplayName, verifiedCityName, verifiedWarehouseDescription,
  resetNovaPoshtaCitySelection, resetNovaPoshtaWarehouseSelection } from "@/services/nova-poshta-dialog-guard";
const city = {ref:"city-1",name:"Київ"};
const warehouse = {ref:"wh-1",cityRef:"city-1",description:"Відділення № 1: вул. Прикладна, 1"};
describe("Nova Poshta verified selection",()=>{
  it("returns the verified city label",()=>expect(verifiedCityName([city],city.ref)).toBe(city.name));
  it("does not accept an absent city",()=>expect(verifiedCityName([city],"city-2")).toBeUndefined());
  it("rejects ambiguous city references",()=>expect(verifiedCityName([city,{...city,name:"Інше місто"}],city.ref)).toBeUndefined());
  it.each(["", "   ", "—", "(вручну)", "city-1", "a0b1c2d3-aaaa-bbbb-cccc-123456789abc", "[object Object]"])("rejects invalid city label %s",name=>expect(verifiedCityName([{...city,name}],city.ref)).toBeUndefined());
  it("returns verified warehouse description",()=>expect(verifiedWarehouseDescription([warehouse],city.ref,warehouse.ref)).toBe(warehouse.description));
  it("rejects wrong city for a warehouse",()=>expect(verifiedWarehouseDescription([warehouse],"other-city",warehouse.ref)).toBeUndefined());
  it("rejects missing or duplicate warehouse",()=>{expect(verifiedWarehouseDescription([],city.ref,warehouse.ref)).toBeUndefined();expect(verifiedWarehouseDescription([warehouse,warehouse],city.ref,warehouse.ref)).toBeUndefined();});
  it("rejects a warehouse reference used as a description",()=>expect(verifiedWarehouseDescription([{...warehouse,description:warehouse.ref}],city.ref,warehouse.ref)).toBeUndefined());
  it("rejects unknown/non-string display data",()=>{expect(isNovaPoshtaDisplayName(undefined)).toBe(false);expect(isNovaPoshtaDisplayName({})).toBe(false);});
  const state={email:"test@example.invalid",deliveryCity:city.name,deliveryBranch:"stale",q7CityRef:city.ref,q7CityQuery:"Київ",q7CityPage:2,q7WarehouseQuery:"1",q7WarehousePage:3};
  it("resets the city selection without losing other answers",()=>expect(resetNovaPoshtaCitySelection(state)).toEqual({...state,q7SubStep:"ua_city_input",q7CityRef:undefined,q7CityQuery:undefined,q7CityPage:undefined,q7WarehouseQuery:undefined,q7WarehousePage:undefined,deliveryCity:undefined,deliveryBranch:undefined}));
  it("resets only warehouse selection preserving the selected city",()=>expect(resetNovaPoshtaWarehouseSelection(state)).toEqual({...state,q7SubStep:"ua_branch_number_input",q7WarehouseQuery:undefined,q7WarehousePage:undefined,deliveryBranch:undefined}));
});
