import type { NovaPoshtaCity, NovaPoshtaWarehouse } from "@/services/nova-poshta.service";

/** Never persist a placeholder, opaque reference or malformed display value. */
export function isNovaPoshtaDisplayName(value: unknown, ref?: string): value is string {
  if (typeof value !== "string") return false;
  const name = value.trim();
  return name.length > 0 && name !== ref?.trim() &&
    !/^(?:[-—–]+|\(вручну\)|undefined|null|\[object Object\])$/i.test(name) &&
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(name);
}

export function verifiedCityName(cities: NovaPoshtaCity[], ref: string): string | undefined {
  if (!ref.trim()) return undefined;
  const matches = cities.filter(city => city.ref === ref);
  const name = matches.length === 1 ? matches[0]?.name : undefined;
  return isNovaPoshtaDisplayName(name, ref) ? name.trim() : undefined;
}

export function verifiedWarehouseDescription(warehouses: NovaPoshtaWarehouse[], cityRef: string, ref: string): string | undefined {
  if (!cityRef.trim() || !ref.trim()) return undefined;
  const matches = warehouses.filter(warehouse => warehouse.ref === ref);
  const match = matches.length === 1 ? matches[0] : undefined;
  return match?.cityRef === cityRef && isNovaPoshtaDisplayName(match.description, ref)
    ? match.description.trim() : undefined;
}

export function resetNovaPoshtaCitySelection<T extends object>(state: T) {
  return { ...state, q7SubStep: "ua_city_input" as const, q7CityRef: undefined,
    q7CityQuery: undefined, q7CityPage: undefined, q7WarehouseQuery: undefined,
    q7WarehousePage: undefined, deliveryCity: undefined, deliveryBranch: undefined };
}

export function resetNovaPoshtaWarehouseSelection<T extends object>(state: T) {
  return { ...state, q7SubStep: "ua_branch_number_input" as const,
    q7WarehouseQuery: undefined, q7WarehousePage: undefined, deliveryBranch: undefined };
}
