import type { ProviderRequest, SearchAdapter, XDateWindow, XSearchOptions, XSearchParsed } from "../provider.js";
import { ApiError, validateUrl } from "../response.js";
import { describeNetworkError } from "../transport.js";
import type { XSearchCitation } from "../types.js";

export const DEFAULT_XAI_MODEL = "grok-4.7";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function safeRequestId(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value : undefined;
}

const WINDOW_DAYS: Record<Exclude<XDateWindow, "any">, number> = { "24h": 1, "7d": 7, "30d": 30 };

export function dateRangeForWindow(window: XDateWindow | undefined, now = Date.now()): { from_date?: string; to_date?: string } {
  if (!window || window === "any") return {};
  const days = WINDOW_DAYS[window];
  const to = new Date(now);
  const from = new Date(now - days * 86_400_000);
  return {
    from_date: from.toISOString().slice(0, 10),
    to_date: to.toISOString().slice(0, 10),
  };
}

export function normalizeHandles(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map(item => item.trim().replace(/^@+/, ""))
    .filter(item => /^[A-Za-z0-9_]{1,32}$/.test(item))
    .slice(0, 20);
}

export function xSearchRequest(query: string, apiKey: string, options: XSearchOptions = {}): ProviderRequest {
  const handles = (options.allowedHandles ?? [])
    .map(h => h.trim().replace(/^@+/, ""))
    .filter(h => /^[A-Za-z0-9_]{1,32}$/.test(h))
    .slice(0, 20);
  // xAI API prohibits allowed_x_handles and excluded_x_handles together.
  const excluded = handles.length
    ? []
    : (options.excludedHandles ?? [])
        .map(h => h.trim().replace(/^@+/, ""))
        .filter(h => /^[A-Za-z0-9_]{1,32}$/.test(h))
        .slice(0, 20);
  const dates = options.fromDate || options.toDate
    ? { ...(options.fromDate ? { from_date: options.fromDate } : {}), ...(options.toDate ? { to_date: options.toDate } : {}) }
    : dateRangeForWindow(options.dateWindow, options.now);

  const tool: Record<string, unknown> = {
    type: "x_search",
    ...(handles.length ? { allowed_x_handles: handles } : {}),
    ...(excluded.length ? { excluded_x_handles: excluded } : {}),
    ...dates,
    ...(options.imageUnderstanding !== undefined ? { enable_image_understanding: options.imageUnderstanding } : {}),
  };

  return {
    path: "/v1/responses",
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: {
      model: options.model || DEFAULT_XAI_MODEL,
      input: [{ role: "user", content: query }],
      tools: [tool],
    },
  };
}

export function parseXSearchResponse(value: unknown): XSearchParsed {
  if (!isRecord(value)) throw new ApiError(502, "Invalid xAI X Search response");
  const texts: string[] = [];
  const citations: XSearchCitation[] = [];
  const seenUrls = new Set<string>();

  const pushCitation = (urlRaw: unknown, titleRaw?: unknown) => {
    if (typeof urlRaw !== "string") return;
    try { validateUrl(urlRaw); } catch { return; }
    if (seenUrls.has(urlRaw)) return;
    seenUrls.add(urlRaw);
    const title = typeof titleRaw === "string" && titleRaw.trim() ? titleRaw.trim().slice(0, 200) : urlRaw;
    citations.push({ title, url: urlRaw });
  };

  if (Array.isArray(value.output)) {
    for (const item of value.output) {
      if (!isRecord(item)) continue;
      if (item.type !== "reasoning" && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (!isRecord(part)) continue;
          if ((part.type === "output_text" || part.type === undefined) && typeof part.text === "string" && part.text.trim()) {
            texts.push(part.text.trim());
          }
          if (Array.isArray(part.annotations)) {
            for (const ann of part.annotations) {
              if (!isRecord(ann)) continue;
              pushCitation(ann.url, ann.title);
            }
          }
        }
      }
      if (isRecord(item.action) && Array.isArray(item.action.sources)) {
        for (const source of item.action.sources) {
          if (isRecord(source)) pushCitation(source.url, source.title);
        }
      }
    }
  }

  // Top-level output_text is an aggregated copy of message parts in some SDK/wrapper payloads; use only as fallback.
  if (!texts.length && typeof value.output_text === "string" && value.output_text.trim()) {
    texts.push(value.output_text.trim());
  }

  if (Array.isArray(value.citations)) {
    for (const cite of value.citations) {
      if (typeof cite === "string") pushCitation(cite);
      else if (isRecord(cite)) pushCitation(cite.url, cite.title);
    }
  }

  if (!texts.length && !citations.length) {
    throw new ApiError(502, "Invalid xAI X Search response");
  }
  const summary = texts.join("\n\n").slice(0, 8000);
  return { summary, citations: citations.slice(0, 20) };
}

export const xai = {
  id: "xai",
  driver: "xai",
  label: "xAI (X Search)",
  defaultBaseUrl: "https://api.x.ai",
  requireHttps: true,
  autoPriority: 30,
  capabilities: ["x_search"] as const,
  capabilitiesSummary: "x_search (deferred tool)",
  dedicatedTool: "x_search",
  priceCny: { search: null, fetch: null },
  xSearch: {
    request: xSearchRequest,
    parse: parseXSearchResponse,
  },
  httpError(status, text, responseHeaders) {
    let message = `xAI request failed (HTTP ${status})`;
    let requestId = safeRequestId(responseHeaders.get("x-request-id"));
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string; request_id?: string };
      if (typeof parsed.error === "string" && parsed.error) message = `${parsed.error} (HTTP ${status})`;
      else if (parsed.error && typeof parsed.error === "object" && typeof parsed.error.message === "string" && parsed.error.message) {
        message = `${parsed.error.message} (HTTP ${status})`;
      }
      requestId = safeRequestId(parsed.request_id) ?? requestId;
    } catch { /* ignore unparseable bodies */ }
    if (status === 402 || (status === 429 && /quota|credit|balance/i.test(message))) {
      return new ApiError(status, `xAI quota or credit issue (${status}): review xAI billing/API status.`, requestId);
    }
    return new ApiError(status, message, requestId);
  },
  networkError: error => new ApiError(504, `xAI network error: ${describeNetworkError(error)}`),
} as const satisfies SearchAdapter;
