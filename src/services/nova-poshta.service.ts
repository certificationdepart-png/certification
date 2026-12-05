/**
 * Nova Poshta API 2.0 wrapper.
 * @see https://devcenter.novaposhta.ua/
 */

import { createHash } from "node:crypto";
import { requestNovaPoshta } from "@/services/nova-poshta-transport.service";
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 min


export type NovaPoshtaCity = {
  ref: string;
  name: string;
  area?: string;
  areaDescription?: string;
};

export type NovaPoshtaWarehouse = {
  ref: string;
  description: string;
  number?: string;
  cityRef: string;
  cityDescription?: string;
};

const cityCache = new Map<string, { data: NovaPoshtaCity[]; expires: number }>();
const warehouseCache = new Map<string, { data: NovaPoshtaWarehouse[]; expires: number }>();

function buildCacheKey(prefix: string, ...parts: string[]): string {
  return `${prefix}:${parts.join(":")}`;
}

function normalizeCity(raw: Record<string, unknown>): NovaPoshtaCity {
  return {
    ref: String(raw.Ref ?? raw.ref ?? ""),
    name: String(raw.Description ?? raw.description ?? raw.SettlementTypeDescription ?? ""),
    area: raw.Area ? String(raw.Area) : undefined,
    areaDescription: raw.AreaDescription ? String(raw.AreaDescription) : undefined,
  };
}

function normalizeWarehouse(raw: Record<string, unknown>): NovaPoshtaWarehouse {
  return {
    ref: String(raw.Ref ?? raw.ref ?? ""),
    description: String(raw.Description ?? raw.description ?? ""),
    number: raw.Number !== undefined ? String(raw.Number) : undefined,
    cityRef: String(raw.CityRef ?? raw.cityRef ?? ""),
    cityDescription: raw.CityDescription ? String(raw.CityDescription) : undefined,
  };
}

/**
 * Search cities by name (partial match).
 * Results are cached for 10 minutes per (apiKey, query).
 */
export async function searchCities(apiKey: string, query: string): Promise<NovaPoshtaCity[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const key = buildCacheKey("cities", createHash("sha256").update(apiKey).digest("hex"), trimmed.toLowerCase());
  const cached = cityCache.get(key);
  if (cached && Date.now() < cached.expires) {
    return cached.data;
  }

  const raw = await requestNovaPoshta<Record<string, unknown>>(apiKey, "getCities", {
    FindByString: trimmed,
  });

  const normalized = raw.map(normalizeCity).filter((c) => c.ref && c.name);
  cityCache.set(key, { data: normalized, expires: Date.now() + CACHE_TTL_MS });

  return normalized;
}

/**
 * Get warehouses (branches) for a city by its Ref.
 * Results are cached for 10 minutes per (apiKey, cityRef).
 */
export async function getWarehouses(
  apiKey: string,
  cityRef: string,
): Promise<NovaPoshtaWarehouse[]> {
  const key = buildCacheKey("warehouses", createHash("sha256").update(apiKey).digest("hex"), cityRef);
  const cached = warehouseCache.get(key);
  if (cached && Date.now() < cached.expires) {
    return cached.data;
  }

  const raw = await requestNovaPoshta<Record<string, unknown>>(apiKey, "getWarehouses", {
    CityRef: cityRef || undefined,
  });

  const normalized = raw.map(normalizeWarehouse).filter((w) => w.ref && w.description);
  warehouseCache.set(key, { data: normalized, expires: Date.now() + CACHE_TTL_MS });

  return normalized;
}
