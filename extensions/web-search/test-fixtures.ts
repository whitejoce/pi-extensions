/** Test-only in-memory JSON and credential store. No real files or auth reads. */
import { basename } from "node:path";
import { ConfigurationRepository } from "./config-store.js";
import { fingerprint } from "./local-files.js";
import type { PiCredentialReader } from "./credentials.js";
import { defaultPolicy } from "./routing.js";
export const fixturePolicy = (provider = "auto") => provider === "auto" ? defaultPolicy() : { ...defaultPolicy(), mode: "fixed" as const, single: provider };

export interface FixtureOptions {
  provider?: string;
  deepseekKey?: string;
  anysearchKey?: string;
  deepseekBaseUrl?: string;
  anysearchBaseUrl?: string;
  readPiCredential?: PiCredentialReader;
  config?: unknown;
}
export function fixtureRepository(options: FixtureOptions = {}): ConfigurationRepository {
  const configuration = JSON.stringify(options.config ?? { version: 1, routing: fixturePolicy(options.provider), providers: {
    deepseek: options.deepseekBaseUrl !== undefined ? { baseUrl: options.deepseekBaseUrl } : {},
    anysearch: options.anysearchBaseUrl !== undefined ? { baseUrl: options.anysearchBaseUrl } : {},
  } });
  const auth = JSON.stringify({ version: 1, credentials: options.anysearchKey ? { anysearch: { type: "api_key", key: options.anysearchKey } } : {} });
  return new ConfigurationRepository({ agentDir: "C:/fictional-search-tests", readPiCredential: options.readPiCredential ?? (() =>
    options.deepseekKey ? { type: "api_key", key: options.deepseekKey } : undefined), readFile: path => {
    const name = basename(path);
    if (name !== "web_search.json" && name !== "web_search_auth.json") throw new Error("Unexpected fixture file access");
    const text = name === "web_search.json" ? configuration : auth;
    return { exists: true, text, revision: fingerprint(text) };
  } });
}
