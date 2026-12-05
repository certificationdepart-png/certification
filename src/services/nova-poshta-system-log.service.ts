import { searchCities, getWarehouses } from "@/services/nova-poshta.service";
import { NovaPoshtaRequestError } from "@/services/nova-poshta-transport.service";
import { createSystemLogRunId, tryWriteSystemLog, type SystemLogInput } from "@/services/system-log.service";

/** Log only the final failure of a logical lookup, not each HTTP attempt. */
export async function logNovaPoshtaFailure(schoolId: string, error: unknown): Promise<void> {
  try {
    const code = error instanceof NovaPoshtaRequestError ? error.code : undefined;
    const critical = code === "KEY_REJECTED" || code === "KEY_MISSING";
    const errorCode: SystemLogInput["errorCode"] =
      code === "KEY_MISSING" ? "INVALID_CONFIGURATION" :
      code === "KEY_REJECTED" || code === "API_REJECTED" ? "API_REJECTED" :
      code === "TIMEOUT" ? "API_TIMEOUT" :
      code === "RATE_LIMIT" ? "API_RATE_LIMIT" : "UNEXPECTED_ERROR";
    await tryWriteSystemLog({
      runId: createSystemLogRunId(), schoolId,
      event: critical ? "NOVA_POSHTA_KEY_REJECTED" : "NOVA_POSHTA_REQUEST_FAILED",
      count: 1, errorCode,
    });
  } catch {
    // Logging must not mask the actual lookup error or disclose credentials.
    console.error("CERTIFICATION_NOVA_POSHTA_LOG_FAILED");
  }
}

async function observe<T>(schoolId: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    await logNovaPoshtaFailure(schoolId, error);
    throw error;
  }
}

export function searchCitiesForSchool(schoolId: string, apiKey: string, query: string) {
  return observe(schoolId, () => searchCities(apiKey, query));
}

export function getWarehousesForSchool(schoolId: string, apiKey: string, cityRef: string) {
  return observe(schoolId, () => getWarehouses(apiKey, cityRef));
}
