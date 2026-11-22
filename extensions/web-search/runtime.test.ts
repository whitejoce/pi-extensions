import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions, type ExtensionCommandContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { SearchClient } from "./client.js";
import { fixturePolicy } from "./test-fixtures.js";

// Only generated fixtures are read; user files and credentials are never copied.
const root = mkdtempSync(join(tmpdir(), "pi-search-runtime-"));
const previousAgent = process.env.PI_CODING_AGENT_DIR;
const previousFetch = globalThis.fetch;
let networkCalls = 0;
globalThis.fetch = async () => { networkCalls++; throw new Error("Unexpected network request"); };
try {
  process.env.PI_CODING_AGENT_DIR = root;
  const source = fileURLToPath(new URL("../", import.meta.url));
  const fixture = join(root, "extensions");
  mkdirSync(fixture, { recursive: true });
  const entry = join(fixture, "web-search.ts");
  cpSync(join(source, "web-search.ts"), entry);
  const copySources = (name: string) => cpSync(join(source, name), join(fixture, name), {
    recursive: true, filter: path => !path.includes(".env") && !path.endsWith(".json") &&
      (!path.split(/[\\/]/).at(-1)!.includes(".") || path.endsWith(".ts")),
  });
  copySources("web-search"); copySources("shared");
  // This generated obsolete file must have no effect even when JSON does not exist.
  writeFileSync(join(fixture, "web-search", ".env"), "provider=anysearch\nanysearch_api_key=ignored-fixture-key", "utf8");
  const configPath = join(root, "web_search.json");
  const notices: string[] = [];
  const ctx = { mode: "rpc", tools: [], executeTool: async () => { throw new Error("Unexpected nested tool call"); },
    ui: { notify: (message: string) => notices.push(message) } } as unknown as ExtensionCommandContext & ExtensionToolContext;
  const withoutConfig = await discoverAndLoadExtensions([entry], root, root);
  assert.deepEqual(withoutConfig.errors, []);
  await withoutConfig.extensions[0].commands.get("websearch")!.handler("status", ctx);
  assert.match(notices.at(-1)!, /unavailable/);
  assert.ok(!notices.at(-1)!.includes("ignored-fixture-key"));
  writeFileSync(join(root, "web_search_auth.json"), JSON.stringify({ version: 1, credentials: {
    fixture: { type: "api_key", key: "fixture-json-key" },
  } }), "utf8");
  for (const config of [
    { version: 99 },
    { version: 1, provider: "typo" },
    ...["http://example.com", "secret-placeholder", "https://user:secret-placeholder@example.com"].map(baseUrl => ({
      version: 1, routing: fixturePolicy("anysearch"), providers: { anysearch: { baseUrl, auth: { source: "web-search", credentialId: "fixture" } } },
    })),
  ]) {
    writeFileSync(configPath, JSON.stringify(config), "utf8");
    const loaded = await discoverAndLoadExtensions([entry], root, root);
    assert.deepEqual(loaded.errors, []);
    const extension = loaded.extensions[0];
    assert.deepEqual([...extension.tools.keys()].sort(), ["web_fetch", "web_search", "web_search_capabilities"]);
    assert.deepEqual([...extension.commands.keys()], ["websearch"]);
    await extension.commands.get("websearch")!.handler("status", ctx);
    const status = notices.at(-1)!;
    assert.match(status, /unavailable/);
    assert.match(status, /web_search.json/);
    assert.ok(!status.includes("secret-placeholder"));
    const search = await extension.tools.get("web_search")!.definition.execute("blocked", { query: "blocked" }, undefined, undefined, ctx);
    const page = await extension.tools.get("web_fetch")!.definition.execute("blocked", { url: "https://example.com" }, undefined, undefined, ctx);
    assert.equal(search.isError, true); assert.equal(page.isError, true);
  }
  assert.equal(networkCalls, 0);
  writeFileSync(configPath, JSON.stringify({ version: 1, routing: fixturePolicy("anysearch"), providers: {
    anysearch: { baseUrl: "https://relay.example/search-root", auth: { source: "web-search", credentialId: "fixture" } },
  } }), "utf8");
  globalThis.fetch = async (input, init) => {
    networkCalls++;
    assert.equal(String(input), "https://relay.example/search-root/v1/search");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture-json-key");
    return Response.json({ code: 0, data: { results: [{ title: "JSON", url: "https://example.com" }] } });
  };
  const repaired = (await discoverAndLoadExtensions([entry], root, root)).extensions[0];
  await repaired.commands.get("websearch")!.handler("", ctx);
  assert.match(notices.at(-1)!, /web-search · anysearch/);
  const result = await repaired.tools.get("web_search")!.definition.execute("json", { query: "new config" }, undefined, undefined, ctx);
  assert.ok(!result.isError);
  assert.ok(!JSON.stringify(result).includes("fixture-json-key"));
  assert.equal(networkCalls, 1);
  let calls = 0;
  const client = new SearchClient({ provider: "anysearch", apiKey: "test-key", dailyLimit: 1, fetchImpl: async () => {
    calls++; return Response.json({ code: 0, data: { results: [{ title: "fixture", url: "https://example.com" }] } });
  } });
  await client.search("first"); client.clearCache();
  assert.equal(client.stats().dailyBilled, 1);
  await assert.rejects(client.search("second"), /daily limit/);
  assert.equal(calls, 1);
  console.log("Search runtime: JSON-only loading, ignored obsolete files, safe diagnostics, repair, requests and preserved quota passed");
} finally {
  globalThis.fetch = previousFetch;
  if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgent;
  rmSync(root, { recursive: true, force: true });
}
