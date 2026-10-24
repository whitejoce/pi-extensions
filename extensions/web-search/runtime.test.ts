import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions, type ExtensionCommandContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { SearchClient } from "./client.js";

// Only generated fixtures are read; never inspect the user's configuration or credentials.
const root = mkdtempSync(join(tmpdir(), "pi-search-runtime-"));
const previousAgent = process.env.PI_CODING_AGENT_DIR;
const previousFetch = globalThis.fetch;
let networkCalls = 0;
globalThis.fetch = (async () => { networkCalls++; throw new Error("Unexpected network request"); }) as typeof fetch;
try {
  process.env.PI_CODING_AGENT_DIR = root;
  const directory = join(root, "config", "pi-extensions");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, ".env.web-search");
  const entry = fileURLToPath(new URL("../web-search.ts", import.meta.url));
  const notices: string[] = [];
  const ctx = { mode: "rpc", tools: [], executeTool: async () => { throw new Error("Unexpected nested tool call"); },
    ui: { notify: (message: string) => { notices.push(message); } } } as unknown as ExtensionCommandContext & ExtensionToolContext;
  for (const config of [
    "provider=typo\nanysearch_api_key=test-key\n",
    "provider=anysearch\nanysearch_api_key=test-key\nanysearch_base_url=http://example.com\n",
    "provider=anysearch\nanysearch_api_key=test-key\nanysearch_base_url=secret-placeholder\n",
    "provider=anysearch\nanysearch_api_key=test-key\nanysearch_base_url=https://user:secret-placeholder@example.com\n",
  ]) {
    writeFileSync(path, config, "utf8");
    const loaded = await discoverAndLoadExtensions([entry], root, root);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 1, "bad configuration must not remove the extension");
    const extension = loaded.extensions[0];
    assert.deepEqual([...extension.tools.keys()].sort(), ["web_fetch", "web_search"]);
    assert.deepEqual([...extension.commands.keys()], ["websearch"], "no configuration UI commands added");
    await extension.commands.get("websearch")!.handler("status", ctx);
    const status = notices.at(-1)!;
    assert.match(status, /unavailable/);
    assert.match(status, /config\/pi-extensions\/\.env.web-search/);
    assert.match(status, /reload/);
    assert.ok(!status.includes("secret-placeholder"));
    const search = await extension.tools.get("web_search")!.definition.execute("search", { query: "blocked" }, undefined, undefined, ctx);
    assert.equal(search.isError, true);
    const page = await extension.tools.get("web_fetch")!.definition.execute("fetch", { url: "https://example.com" }, undefined, undefined, ctx);
    assert.equal(page.isError, true);
  }
  assert.equal(networkCalls, 0, "invalid config must not silently send to a fallback service");

  // Correcting the generated file and reloading uses the intended adapter.
  writeFileSync(path, "provider=anysearch\nanysearch_api_key=test-key\n", "utf8");
  const repaired = await discoverAndLoadExtensions([entry], root, root);
  assert.deepEqual(repaired.errors, []);
  await repaired.extensions[0].commands.get("websearch")!.handler("status", ctx);
  assert.match(notices.at(-1)!, /web-search · anysearch/);
  assert.ok(!notices.at(-1)!.includes("unavailable"));

  let calls = 0;
  const client = new SearchClient({ readEnvFile: () => ({ provider: "anysearch", anysearch_api_key: "test-key" }),
    readCredential: () => undefined, dailyLimit: 1, fetchImpl: async () => {
      calls++;
      return Response.json({ code: 0, data: { results: [{ title: "fixture", url: "https://example.com" }] } });
    } });
  await client.search("first");
  client.clearCache();
  assert.equal(client.stats().dailyBilled, 1, "session cache resets preserve process quota");
  assert.equal(client.stats().billed, 1);
  await assert.rejects(client.search("second"), /daily limit/);
  assert.equal(calls, 1);
  console.log("Search runtime: invalid-config loading, safe diagnostics, repair on reload, no fallback and preserved quota passed");
} finally {
  globalThis.fetch = previousFetch;
  if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgent;
  rmSync(root, { recursive: true, force: true });
}
