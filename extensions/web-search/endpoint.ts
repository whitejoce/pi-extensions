import type { SearchAdapter } from "./provider.js";
import { ConfigurationError } from "./config-schema.js";

export interface ProviderEndpoints {
  baseUrl: string;
  searchUrl?: string;
  fetchUrl?: string;
  xSearchUrl?: string;
}

/** The base is a service root, optionally with a relay mount prefix. */
export function providerEndpoints(adapter: SearchAdapter, raw: string): ProviderEndpoints {
  const invalid = () => new ConfigurationError(`${adapter.label}: invalid base URL; use an absolute HTTP(S) service root without embedded credentials, query or fragment`);
  if (raw.length > 8192 || raw !== raw.trim() || /[\s\\\u0000-\u001f\u007f]/.test(raw)) throw invalid();
  let url: URL;
  try { url = new URL(raw); } catch { throw invalid(); }
  if (!/^https?:$/.test(url.protocol) || !/^https?:\/\//i.test(raw) || url.username || url.password || raw.includes("?") || raw.includes("#")) throw invalid();
  if (adapter.requireHttps && url.protocol !== "https:") throw new ConfigurationError(`${adapter.label} requires an HTTPS base URL`);
  const baseUrl = url.href.replace(/\/+$/, "");
  const pathname = url.pathname.replace(/\/+$/, "");
  if (/\/v1$/i.test(pathname) || /\/v1\/(?:tools\/)?(?:search|fetch|extract|responses)$/i.test(pathname)) {
    throw new ConfigurationError(`${adapter.label}: base URL must omit /v1 and operation paths; enter the service root`);
  }
  // Ask only for paths; placeholder arguments never leave this pure function.
  const searchPath = adapter.search?.request("", 1, "").path;
  const fetchPath = adapter.fetch?.request("https://example.invalid", "").path;
  const xSearchPath = adapter.xSearch?.request("", "").path;
  return {
    baseUrl,
    ...(searchPath ? { searchUrl: baseUrl + searchPath } : {}),
    ...(fetchPath ? { fetchUrl: baseUrl + fetchPath } : {}),
    ...(xSearchPath ? { xSearchUrl: baseUrl + xSearchPath } : {}),
  };
}
