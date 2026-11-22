import type { SearchAdapter } from "../provider.js";
import { ApiError, fetchResult, validateUrl } from "../response.js";
import type { FetchResult, SearchResult } from "../types.js";

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function safeRequestId(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(value) ? value : undefined;
}

function anyData(value: unknown): Record<string, unknown> {
  if (!object(value) || value.code !== 0 || !object(value.data)) {
    // Even HTTP 200 business errors may contain generated credentials.
    throw new ApiError(502, "Invalid AnySearch success response", object(value) ? safeRequestId(value.request_id) : undefined);
  }
  return value.data;
}

export function anySearchResults(value: unknown): SearchResult[] {
  const data = anyData(value);
  if (!Array.isArray(data.results) || data.results.length > 100) throw new ApiError(502, "Invalid AnySearch results");
  return data.results.map((row: unknown) => {
    if (!object(row) || typeof row.title !== "string" || typeof row.url !== "string" ||
      (row.snippet !== undefined && typeof row.snippet !== "string") ||
      (row.content !== undefined && typeof row.content !== "string")) {
      throw new ApiError(502, "Invalid AnySearch result fields");
    }
    try { validateUrl(row.url); }
    catch { throw new ApiError(502, "Invalid URL in AnySearch results"); }
    const snippet = (row.snippet as string | undefined) ?? (row.content as string | undefined) ?? "";
    return { title: row.title || "(untitled)", url: row.url, snippet: snippet.slice(0, 600),
      summary: snippet.slice(0, 600), summary_truncated: snippet.length > 600,
      rerank_score: null, authority: null, site_name: null, date: null };
  });
}

export function anyFetchResult(value: unknown): FetchResult {
  return fetchResult(anyData(value));
}

const headers = (key: string) => ({ "Content-Type": "application/json", Authorization: `Bearer ${key}` });

export const anysearch = {
  id: "anysearch",
  driver: "anysearch",
  label: "AnySearch",
  defaultBaseUrl: "https://api.anysearch.com",
  requireHttps: true,
  autoPriority: 20,
  capabilities: ["web_search", "web_fetch", "discover"] as const,
  capabilitiesSummary: "web_search · web_fetch · discover",
  priceCny: { search: null, fetch: null },
  discover: {
    request: (domains, key) => {
      const query = new URLSearchParams([...domains].map(domain => ["domain", domain]));
      return { path: `/v1/sub-domains?${query}`, method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${key}` } };
    },
  },
  search: {
    request: (query, count, key, options) => ({ path: "/v1/search", method: "POST", headers: headers(key), body: { query, max_results: count, format: "json",
      ...(options?.tag ? { tag: options.tag } : {}), ...(options?.params ? { params: options.params } : {}),
      ...(options?.zone ? { zone: options.zone } : {}), ...(options?.language ? { language: options.language } : {}) } }),
    parse: anySearchResults,
  },
  fetch: {
    request: (url, key) => ({ path: "/v1/extract", method: "POST", headers: headers(key), body: { url } }),
    parse: anyFetchResult,
  },
  httpError(status, text, responseHeaders) {
    let requestId = safeRequestId(responseHeaders.get("x-request-id"));
    try {
      const body: unknown = JSON.parse(text);
      if (object(body)) requestId = safeRequestId(body.request_id) ?? requestId;
    } catch { /* Never expose raw errors: 402 responses may contain credentials. */ }
    return new ApiError(status, `AnySearch request failed (HTTP ${status})`, requestId);
  },
  networkError: () => new ApiError(504, "AnySearch network request failed"),
} as const satisfies SearchAdapter;
