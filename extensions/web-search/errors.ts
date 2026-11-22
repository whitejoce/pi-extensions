import { ApiError } from "./response.js";

/** Currently documented request IDs are UUIDs; arbitrary response values are not diagnostics. */
export function safeRequestId(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value : undefined;
}
export function safeApiError(error: ApiError, apiKey: string): ApiError {
  const redacted = apiKey ? error.message.split(apiKey).join("[redacted]") : error.message;
  const message = redacted.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 1200);
  return new ApiError(error.status, message, safeRequestId(error.requestId));
}
export function apiErrorText(error: ApiError): string {
  const id = safeRequestId(error.requestId);
  return error.message + (id ? ` · request ${id}` : "");
}
export function errorDiagnostic(error: unknown): { status?: number; request_id?: string } {
  if (!(error instanceof ApiError)) return {};
  const id = safeRequestId(error.requestId);
  return { status: error.status, ...(id ? { request_id: id } : {}) };
}
