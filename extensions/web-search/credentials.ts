import { readStoredCredential } from "@earendil-works/pi-coding-agent";
import { isRecord, type AuthReference } from "./config-schema.js";
import { fingerprint, parseLocalObject, readLocalFile, type LocalFile } from "./local-files.js";

export type PiCredentialReader = (id: string) => unknown;
export interface ResolvedCredential {
  key?: string;
  state: "configured" | "missing" | "invalid";
  issue?: string;
  /** Internal only, not passed to UI or tool metadata. */
  revision: string;
}
const PLACEHOLDER_KEYS = new Set(["YOUR_ANYSEARCH_API_KEY"]);
function literalCredential(value: unknown, missing: string): ResolvedCredential {
  if (value === undefined) return { state: "missing", issue: missing, revision: "missing" };
  const revision = fingerprint(JSON.stringify(value) ?? "unavailable");
  if (!isRecord(value) || value.type !== "api_key" || typeof value.key !== "string" || !value.key.trim()) {
    return { state: "invalid", issue: "Expected a nonempty literal API-key credential", revision };
  }
  if (value.key.trim().startsWith("!") || value.env !== undefined || /\r|\n|\u0000/.test(value.key)) {
    return { state: "invalid", issue: "Command and runtime-resolved credentials are unsupported; use a literal API key", revision };
  }
  if (PLACEHOLDER_KEYS.has(value.key.trim())) {
    return { state: "missing", issue: "Replace YOUR_ANYSEARCH_API_KEY with the AnySearch API key", revision };
  }
  return { state: "configured", key: value.key.trim(), revision };
}
export class CredentialResolver {
  constructor(private authPath: string, private readPi: PiCredentialReader = readStoredCredential,
    private readFile: (path: string) => LocalFile = readLocalFile) {}
  resolve(reference: AuthReference): ResolvedCredential {
    if (reference.source === "pi") {
      try { return literalCredential(this.readPi(reference.providerId), "Pi auth entry unavailable (missing or not readable)"); }
      catch { return { state: "missing", issue: "Pi auth entry unavailable (missing or not readable)", revision: "unavailable" }; }
    }
    const file = this.readFile(this.authPath);
    if (!file.exists) return { state: "missing", issue: "web_search_auth.json is missing; add the referenced credential", revision: file.revision };
    try {
      const raw = parseLocalObject(file, "web_search_auth.json");
      if (raw.version !== 1 || !isRecord(raw.credentials)) throw new Error();
      // Validate every entry without including arbitrary names or values in diagnostics.
      for (const value of Object.values(raw.credentials)) {
        if (literalCredential(value, "").state === "invalid") throw new Error();
      }
      const value = Object.hasOwn(raw.credentials, reference.credentialId) ? raw.credentials[reference.credentialId] : undefined;
      return { ...literalCredential(value, "Referenced credential is missing in web_search_auth.json"), revision: file.revision };
    } catch { return { state: "invalid", issue: "web_search_auth.json: invalid or unreadable credential store (expected version 1 and literal API keys)", revision: file.revision }; }
  }
}
