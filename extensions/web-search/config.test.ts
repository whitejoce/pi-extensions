import assert from "node:assert/strict";
import { basename } from "node:path";
import { ConfigurationRepository, selectedProvider } from "./config-store.js";
import { fixtureRepository } from "./test-fixtures.js";
import { fingerprint } from "./local-files.js";

const reads: string[] = [];
const defaults = new ConfigurationRepository({ agentDir: "C:/fictional-search-tests",
  readPiCredential: id => id === "deepseek" ? { type: "api_key", key: "fixture-pi-key" } : undefined,
  readFile: path => {
    const name = basename(path);
    assert.ok(name === "web_search.json" || name === "web_search_auth.json", "never probe another configuration format");
    reads.push(name);
    return { exists: false, revision: "missing" };
  },
}).load();
assert.equal(defaults.source, "defaults");
assert.equal(defaults.mode, "auto");
assert.equal(selectedProvider(defaults).apiKey, "fixture-pi-key");
assert.ok(reads.includes("web_search.json"));
assert.ok(reads.includes("web_search_auth.json"));
const independent = fixtureRepository({ anysearchKey: "fixture-any-key" }).load();
assert.equal(selectedProvider(independent).adapter.id, "anysearch");
assert.equal(independent.providers[1].info.credentialSource, "web-search auth");
assert.ok(!JSON.stringify(independent.providers.map(item => item.info)).includes("fixture-any-key"));

const corrupt = new ConfigurationRepository({ agentDir: "C:/fictional-search-tests",
  readPiCredential: () => { throw new Error("Invalid JSON must not resolve auth"); },
  readFile: path => {
    assert.equal(basename(path), "web_search.json", "a corrupt JSON file must not read any other source");
    return { exists: true, text: "{", revision: fingerprint("{") };
  },
}).load();
assert.equal(corrupt.source, "error");
assert.throws(() => selectedProvider(corrupt), /invalid JSON/);
console.log("JSON-only configuration, defaults, explicit credential sources and fail-closed parsing passed");
