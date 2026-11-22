import { ApiError } from "./response.js";
import { isRecord } from "./config-schema.js";
export interface Capability { domain: string; tag: string; description: string; params: Record<string, { description: string; required: boolean; sort_order: number }> }
export function parseCapabilities(value: unknown): Capability[] {
  const invalid = () => new ApiError(502, "Invalid AnySearch capability response");
  if (!isRecord(value) || value.code !== 0 || !isRecord(value.data) || !Array.isArray(value.data.domains) || value.data.domains.length > 20) throw invalid();
  const result: Capability[] = [];
  for (const domain of value.data.domains) {
    if (!isRecord(domain) || typeof domain.domain !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(domain.domain) || !Array.isArray(domain.sub_domains)) throw invalid();
    for (const sub of domain.sub_domains) {
      if (result.length >= 200 || !isRecord(sub) || typeof sub.sub_domain !== "string" || !/^[a-z][a-z0-9_-]{0,63}\.[a-z0-9_.-]{1,128}$/.test(sub.sub_domain) || !sub.sub_domain.startsWith(domain.domain + ".") || typeof sub.description !== "string" || sub.description.length > 4000 || (sub.params !== undefined && !isRecord(sub.params))) throw invalid();
      const params: Capability["params"] = {};
      if (Object.keys(sub.params ?? {}).length > 40) throw invalid();
      for (const [name, definition] of Object.entries(sub.params ?? {})) {
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name) || !isRecord(definition) || typeof definition.description !== "string" || definition.description.length > 4000 || typeof definition.required !== "boolean") throw invalid();
        Object.defineProperty(params, name, { value: { description: definition.description, required: definition.required, sort_order: typeof definition.sort_order === "number" && Number.isFinite(definition.sort_order) ? definition.sort_order : 0 }, enumerable: true });
      }
      result.push({ domain: domain.domain, tag: sub.sub_domain, description: sub.description, params });
    }
  }
  return result;
}
