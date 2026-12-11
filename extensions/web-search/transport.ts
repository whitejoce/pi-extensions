import { setTimeout as delay } from "node:timers/promises";
import type { ProviderRequest, SearchAdapter } from "./provider.js";
import { ApiError, responseText } from "./response.js";

const REQUEST_TIMEOUT_MS = 90_000;
const RETRY_DELAYS_MS = [500, 1000];
const MAX_RETRY_AFTER_MS = 15_000;

/** Parse HTTP Retry-After header (delta-seconds or HTTP-date), clamped for bounded retry. */
export function parseRetryAfterMs(header: string | null | undefined, now = Date.now()): number | undefined {
  const raw = header?.trim();
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    if (!Number.isFinite(seconds)) return undefined;
    return Math.max(0, Math.min(MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1000)));
  }
  const timestamp = Date.parse(raw);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.max(0, Math.min(MAX_RETRY_AFTER_MS, timestamp - now));
}

/** Unwrap undici `fetch failed` cause chains and AggregateErrors for actionable diagnostics. */
export function describeNetworkError(error: unknown): string {
  const details: string[] = [];
  const seen = new Set<unknown>();
  const collect = (value: unknown, depth: number) => {
    if (!value || depth > 4 || seen.has(value)) return;
    seen.add(value);
    if (typeof value !== "object") {
      const text = String(value).trim();
      if (text) details.push(text);
      return;
    }
    const err = value as { message?: unknown; code?: unknown; cause?: unknown; errors?: unknown };
    const code = typeof err.code === "string" && err.code ? err.code : undefined;
    const message = typeof err.message === "string" ? err.message.trim() : "";
    if (Array.isArray(err.errors) && err.errors.length > 0) {
      const nonIpv6Noise = err.errors.filter(sub => {
        const subErr = sub as { code?: unknown; address?: unknown };
        return !(subErr?.code === "ENETUNREACH" && typeof subErr.address === "string" && subErr.address.includes(":"));
      });
      const chosen = nonIpv6Noise.length > 0 ? nonIpv6Noise : err.errors;
      for (const sub of chosen.slice(0, 3)) collect(sub, depth + 1);
    } else {
      if (code && message && !message.includes(code)) details.push(`${code}: ${message}`);
      else if (message) details.push(message);
      else if (code) details.push(code);
    }
    if (err.cause !== undefined) collect(err.cause, depth + 1);
  };
  collect(error, 0);
  const unique = [...new Set(details.filter(Boolean))];
  if (unique.length === 0) return "unknown network error";
  // When undici wraps a real root cause in generic "fetch failed", surface both clearly.
  const summary = unique.length > 1 && unique[0] === "fetch failed"
    ? `fetch failed (${unique.slice(1).join("; ")})`
    : unique.join("; ");
  return summary.length > 240 ? summary.slice(0, 239) + "…" : summary;
}

/** Shared transport never knows a provider's paths, auth scheme or response schema. */
export class JsonTransport {
  constructor(
    private readonly adapter: SearchAdapter,
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch,
    private readonly onRetry: () => void,
  ) {}

  async request(request: ProviderRequest, signal?: AbortSignal): Promise<unknown> {
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const active = signal ? AbortSignal.any([deadline, signal]) : deadline;
    let lastError = new ApiError(500, "unreachable");
    let retryAfterMs: number | undefined;
    try {
      for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
        active.throwIfAborted();
        if (attempt > 0) {
          const waitMs = retryAfterMs !== undefined
            ? Math.max(RETRY_DELAYS_MS[attempt - 1], retryAfterMs)
            : RETRY_DELAYS_MS[attempt - 1];
          retryAfterMs = undefined;
          await delay(waitMs, undefined, { signal: active });
          active.throwIfAborted();
          this.onRetry();
        }
        // Adapters supply relative paths only; all requests stay on the configured origin.
        if (!request.path.startsWith("/") || request.path.startsWith("//") || request.path.includes("\\")) {
          throw new ApiError(500, "Invalid provider request path");
        }
        let response: Response;
        try {
          response = await this.fetchImpl(`${this.baseUrl}${request.path}`, {
            method: request.method,
            headers: request.headers,
            ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
            signal: active,
            redirect: "error",
          });
        } catch (error) {
          active.throwIfAborted();
          lastError = this.adapter.networkError(error);
          continue;
        }
        const text = await responseText(response, active);
        active.throwIfAborted();
        if (response.ok) {
          try { return JSON.parse(text); }
          catch { throw new ApiError(502, "web-search response is not valid JSON"); }
        }
        lastError = this.adapter.httpError(response.status, text, response.headers);
        if (response.status !== 408 && response.status !== 429 && response.status < 500) break;
        if (response.status === 429 || response.status === 503) {
          retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        }
      }
      throw lastError;
    } catch (error) {
      signal?.throwIfAborted();
      if (deadline.aborted) throw new ApiError(504, "web-search request timed out");
      throw error;
    }
  }
}
