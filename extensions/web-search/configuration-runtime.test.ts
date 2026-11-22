import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigurationRepository, ConfigurationConflict, selectedProvider, type LoadedConfiguration } from "./config-store.js";
import { parseSettings, limitsFor, planFor, anysearchPresets } from "./config-schema.js";
import { providerEndpoints } from "./endpoint.js";
import { CredentialResolver } from "./credentials.js";
import { readLocalFile } from "./local-files.js";
import { deepseek } from "./providers/deepseek.js";
import { anysearch } from "./providers/anysearch.js";
import { SearchClient } from "./client.js";
import { ProviderRuntime } from "./runtime.js";
import { createFetchDetails } from "./render.js";
import { ProviderManagerState } from "./manager/state.js";
import webSearch from "../web-search.js";
import { fixturePolicy } from "./test-fixtures.js";

// All files, credentials and HTTP responses below are generated fixtures.
const root = mkdtempSync(join(tmpdir(), "pi-search-json-"));
const configPath = join(root, "web_search.json"), authPath = join(root, "web_search_auth.json");
const ignoredEnvPath = join(root, ".env");
const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), "utf8");
let piKey: unknown = { type: "api_key", key: "fixture-deep-key" };
const repository = new ConfigurationRepository({ agentDir: root,
  readPiCredential: id => id === "deepseek" ? piKey : undefined,
  readFile: path => {
    assert.ok(path === configPath || path === authPath, "configuration must only read the declared JSON files");
    return readLocalFile(path);
  } });
const bootstrapRoot = mkdtempSync(join(tmpdir(), "pi-search-auth-bootstrap-"));
try {
  const bootstrapAuth = join(bootstrapRoot, "web_search_auth.json");
  new ConfigurationRepository({ agentDir: bootstrapRoot, readPiCredential: () => undefined });
  assert.deepEqual(JSON.parse(readFileSync(bootstrapAuth, "utf8")), { version: 1, credentials: {
    anysearch: { type: "api_key", key: "YOUR_ANYSEARCH_API_KEY" },
  } });
  writeFileSync(bootstrapAuth, '{"version":1,"credentials":{"keep":{"type":"api_key","key":"fixture"}}}', "utf8");
  const before = readFileSync(bootstrapAuth);
  new ConfigurationRepository({ agentDir: bootstrapRoot, readPiCredential: () => undefined });
  assert.deepEqual(readFileSync(bootstrapAuth), before, "credential bootstrap never overwrites an existing file");
} finally { rmSync(bootstrapRoot, { recursive: true, force: true }); }
const reset = (provider: "auto" | "deepseek" | "anysearch" = "auto") => {
  piKey = { type: "api_key", key: "fixture-deep-key" };
  write(configPath, { version: 1, routing: fixturePolicy(provider), keep: { untouched: true }, providers: {
    deepseek: { baseUrl: "https://deep.example/relay" },
    anysearch: { baseUrl: "https://any.example/mount", plan: { tier: "free" }, keep: "provider metadata" },
  } });
  write(authPath, { version: 1, credentials: { anysearch: { type: "api_key", key: "fixture-any-key" } } });
};
try {
  writeFileSync(ignoredEnvPath, "provider=anysearch\napi_key=ignored-fixture-key", "utf8");
  const defaults = repository.load();
  assert.equal(defaults.source, "defaults");
  assert.equal(selectedProvider(defaults).adapter.id, "deepseek");
  assert.equal(existsSync(configPath), false, "opening never creates configuration");
  assert.equal(existsSync(authPath), false);
  reset();
  const loaded = repository.load();
  const safe = JSON.stringify(loaded.providers.map(item => item.info));
  assert.ok(!safe.includes("fixture-deep-key") && !safe.includes("fixture-any-key"));
  assert.equal(loaded.providers[0].info.searchUrl, "https://deep.example/relay/v1/tools/search");
  assert.equal(loaded.providers[1].info.fetchUrl, "https://any.example/mount/v1/extract");
  assert.equal(loaded.providers[1].info.authFile, authPath);
  repository.load();
  writeFileSync(configPath, '{"version":1,"private":"fixture-secret"', "utf8");
  const invalid = repository.load();
  assert.equal(invalid.source, "error");
  assert.ok(!invalid.issue?.includes("fixture-secret"));
  assert.throws(() => selectedProvider(invalid), /invalid JSON/);
  reset();

  for (const raw of [null, [], {}, { version: 2 }, { version: 1, provider: "typo" },
    { version: 1, providers: null }, { version: 1, api_key: "fixture-secret" },
    { version: 1, providers: { deepseek: { enabled: null } } },
    { version: 1, providers: { anysearch: { auth: { source: "pi" } } } },
    { version: 1, providers: { anysearch: { auth: { source: "web-search", credentialId: "../other" } } } },
    { version: 1, providers: { anysearch: { plan: { tier: "free", qpsPerKey: 900 } } } },
    { version: 1, providers: { anysearch: { plan: { tier: "custom", dailyRequests: 0, qpsPerKey: 20 } } } }]) {
    assert.throws(() => parseSettings(raw), error => error instanceof Error && !error.message.includes("fixture-secret"));
  }
  assert.deepEqual(limitsFor({ tier: "developer" }), anysearchPresets.developer);
  assert.deepEqual(planFor({ tier: "custom", dailyRequests: 3000, qps: 12 }), { tier: "custom", dailyRequests: 3000, qpsPerKey: 12 });
  assert.throws(() => planFor({ tier: "free", dailyRequests: 999, qps: 20 }), /disagree/);
  assert.equal(providerEndpoints(anysearch, "https://relay.example/prefix///").searchUrl, "https://relay.example/prefix/v1/search");
  assert.equal(providerEndpoints(deepseek, "http://localhost:8000").fetchUrl, "http://localhost:8000/v1/tools/fetch");
  for (const url of ["http://example.com", "https://example.com/v1", "https://example.com/v1/extract", "https://example.com/?key=fixture-secret",
    "https://example.com/#fixture-secret", "https://user:fixture-secret@example.com", "https://example.com/?", "https://example.com/#", "https://example.com/\npath"]) {
    assert.throws(() => providerEndpoints(anysearch, url), error => error instanceof Error && !error.message.includes("fixture-secret"));
  }

  // An explicit reference never falls through to another store.
  const resolver = new CredentialResolver(authPath, () => undefined);
  assert.equal(resolver.resolve({ source: "pi", providerId: "anysearch" }).state, "missing");
  assert.equal(resolver.resolve({ source: "web-search", credentialId: "missing" }).state, "missing");
  writeFileSync(authPath, JSON.stringify({ version: 1, credentials: {
    anysearch: { type: "api_key", key: "YOUR_ANYSEARCH_API_KEY" },
  } }), "utf8");
  const placeholder = resolver.resolve({ source: "web-search", credentialId: "anysearch" });
  assert.equal(placeholder.state, "missing");
  assert.match(placeholder.issue!, /Replace YOUR_ANYSEARCH_API_KEY/);
  for (const value of [{ type: "oauth", access: "fixture-secret" }, { type: "api_key", key: "!echo fixture-secret" },
    { type: "api_key", key: "fixture-secret", env: {} }]) {
    const result = new CredentialResolver(authPath, () => value).resolve({ source: "pi", providerId: "deepseek" });
    assert.equal(result.state, "invalid"); assert.ok(!result.issue?.includes("fixture-secret"));
  }
  writeFileSync(authPath, "broken fixture-secret", "utf8");
  assert.equal(selectedProvider(repository.load()).adapter.id, "deepseek", "unrelated independent-store corruption does not disable Pi source");
  assert.throws(() => selectedProvider(repository.load(), "anysearch"), /credential store/);
  reset();
  piKey = { type: "oauth", access: "fixture-secret" };
  assert.equal(selectedProvider(repository.load()).adapter.id, "anysearch", "Auto skips an unusable preferred credential");
  piKey = undefined;
  assert.equal(selectedProvider(repository.load()).adapter.id, "anysearch");
  reset();
  const disable = JSON.parse(readFileSync(configPath, "utf8"));
  disable.providers.deepseek.enabled = false;
  write(configPath, disable);
  assert.equal(selectedProvider(repository.load()).adapter.id, "anysearch");
  assert.throws(() => selectedProvider(repository.load(), "deepseek"), /disabled/);
  reset();

  const keyBytes = readFileSync(authPath);
  let baseline = repository.load();
  const saved = await repository.save(baseline, { kind: "override", mode: "anysearch" }, { ...anysearchPresets.developer });
  assert.equal(saved.mode, "anysearch");
  assert.deepEqual(saved.raw.keep, { untouched: true });
  assert.equal((saved.raw.providers as any).anysearch.keep, "provider metadata");
  assert.equal(saved.settings.providers.anysearch.baseUrl, "https://any.example/mount");
  assert.deepEqual(readFileSync(authPath), keyBytes, "saving never writes keys");
  assert.deepEqual(saved.settings.providers.anysearch.plan, { tier: "developer" });
  await assert.rejects(repository.save(baseline, { kind: "default" }, { ...anysearchPresets.free }), ConfigurationConflict);
  baseline = repository.load();
  const restored = await repository.save(baseline, { kind: "default" }, { tier: "custom", dailyRequests: 3500, qps: 12 });
  assert.equal(restored.raw.provider, undefined);
  assert.equal(restored.mode, "auto");
  assert.deepEqual(restored.settings.providers.anysearch.plan, { tier: "custom", dailyRequests: 3500, qpsPerKey: 12 });
  writeFileSync(configPath, new Uint8Array([0xff]));
  assert.match(repository.load().issue!, /UTF-8/);

  // Production coordinator: fixed route identity, switch gate, fees and free caches.
  reset("deepseek");
  const calls: { url: string; auth: string | null }[] = [];
  const rawPage = String.raw`Regex \d+\.\d+ and literal \|`;
  let release!: (response: Response) => void;
  let hold = true;
  const client = new SearchClient({ repository, dailyLimit: 20, fetchImpl: async (url, init) => {
    const address = String(url);
    calls.push({ url: address, auth: new Headers(init?.headers).get("Authorization") });
    assert.equal(init?.redirect, "error");
    if (hold) return new Promise<Response>(resolve => { release = resolve; });
    return address.includes("deep.example") ? Response.json({ results: [{ title: "Deep", url: "https://example.com", snippet: "x", summary: "x", rerank_score: 2, authority: 3 }] }) :
      Response.json({ code: 0, data: address.endsWith("extract") ? { title: "Text", content: rawPage } : { results: [{ title: "Any", url: "https://example.com" }] } });
  } });
  let changed = 0;
  const charges: string[] = [];
  client.onCharge(charge => charges.push(charge.provider));
  const runtime = new ProviderRuntime(client, repository, () => { changed++; });
  const state = new ProviderManagerState(await runtime.open(), runtime);
  assert.ok(!JSON.stringify(state.snapshot).includes("fixture-any-key"));
  state.choose("anysearch");
  const inFlight = client.search("first");
  const beforeBusy = readFileSync(configPath);
  assert.equal(await state.apply(), "busy");
  assert.deepEqual(readFileSync(configPath), beforeBusy);
  release(Response.json({ results: [{ title: "Deep", url: "https://example.com", snippet: "x", summary: "x", rerank_score: 2, authority: 3 }] }));
  await inFlight;
  hold = false;
  assert.equal(await state.apply(), "applied");
  assert.equal(client.provider, "anysearch");
  assert.equal(changed, 1);
  assert.equal(client.stats().dailyBilled, 1);
  assert.equal(client.stats().knownCostCny, 0.005);
  assert.deepEqual(charges, ["deepseek"]);
  await client.search("first");
  assert.equal(calls.at(-1)!.url, "https://any.example/mount/v1/search");
  assert.equal(calls.at(-1)!.auth, "Bearer fixture-any-key");
  assert.equal(client.stats().unknownCalls, 1);
  assert.equal(client.stats().byProvider.deepseek.calls, 1);
  assert.equal(client.stats().byProvider.anysearch.calls, 1);
  assert.equal(client.stats().estimatedCostCny, null);
  const page = await client.fetchPage("https://example.com");
  assert.equal(createFetchDetails(page, "https://example.com").text, rawPage, "AnySearch literal backslashes survive tools and preview");
  assert.equal(createFetchDetails(await client.fetchPage("https://example.com"), "https://example.com").text, rawPage);
  const currentCalls = calls.length;
  assert.equal(await state.apply(), undefined);
  assert.equal(calls.length, currentCalls, "no-op Apply does not send remote requests");

  // Same endpoint, rotated file key: refresh marks pending and invalidates old caches on Apply.
  write(authPath, { version: 1, credentials: { anysearch: { type: "api_key", key: "fixture-rotated-key" } } });
  await state.refresh();
  assert.equal(state.snapshot.pendingApply, true);
  assert.equal(client.credentialSource, "web_search_auth.json");
  assert.equal(await state.apply(), "applied");
  await client.search("first");
  assert.equal(calls.at(-1)!.auth, "Bearer fixture-rotated-key");
  assert.equal(changed, 2);
  const gate = client.acquireSwitch()!;
  await assert.rejects(client.search("first"), /being applied/);
  gate();

  // Conflict is sticky until an explicit refresh/reopen; a second Apply cannot overwrite it.
  const conflict = new ProviderManagerState(await runtime.open(), runtime);
  conflict.choose("deepseek");
  const outside = JSON.parse(readFileSync(configPath, "utf8")); outside.keep = { external: true }; write(configPath, outside);
  assert.equal(await conflict.apply(), "conflict");
  assert.equal(await conflict.apply(), "conflict");
  await conflict.refresh();
  assert.equal(conflict.dirty, true, "refresh never discards drafts");
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")).keep, { external: true });

  // Save can finish after a session ends, but it must not publish into the retired runtime.
  reset("deepseek");
  let current = true;
  class EndingRepository extends ConfigurationRepository {
    override async save(...args: Parameters<ConfigurationRepository["save"]>): Promise<LoadedConfiguration> {
      const result = await super.save(...args); current = false; return result;
    }
  }
  const endingRepo = new EndingRepository({ agentDir: root, readPiCredential: () => piKey });
  const endingClient = new SearchClient({ repository: endingRepo, fetchImpl: async () => { throw new Error("No remote checks"); } });
  const ending = new ProviderRuntime(endingClient, endingRepo, undefined, () => current);
  const opened = await ending.open();
  const partial = await ending.apply({ kind: "override", mode: "anysearch" }, opened.revision, { ...anysearchPresets.free });
  assert.equal(partial.outcome, "savedPendingApply");
  assert.equal(partial.snapshot.pendingApply, true);
  assert.equal(endingClient.provider, "deepseek");
  assert.equal(endingRepo.load().mode, "anysearch");

  // A server echo must not disclose the selected key; safe IDs survive every error surface.
  const requestId = "5a3f8c27-1e64-4b90-a752-6d9e2f41c083";
  const failing = new SearchClient({ apiKey: "fixture-secret-key", fetchImpl: async () =>
    Response.json({ error: { message: "Rejected fixture-secret-key" }, request_id: requestId }, { status: 401 }) });
  let searchTool: any;
  webSearch({ on() {}, registerCommand() {}, registerTool: (tool: any) => { if (tool.name === "web_search") searchTool = tool; } } as any, failing);
  const failure = await searchTool.execute("safe-error", { query: "failure" }, undefined, undefined, {});
  assert.equal(failure.isError, true);
  assert.equal(failure.details.request_id, requestId);
  assert.ok(failure.content[0].text.includes(requestId));
  assert.ok(failing.stats().lastError!.includes(requestId));
  assert.ok(!JSON.stringify(failure).includes("fixture-secret-key"));
  assert.ok(!failing.stats().lastError!.includes("fixture-secret-key"));

  // Defaults remain writable even when an ignored .env exists beside the JSON files.
  rmSync(configPath);
  const defaultsAgain = repository.load();
  assert.equal(defaultsAgain.source, "defaults");
  assert.equal(defaultsAgain.mode, "auto");
  assert.equal(selectedProvider(defaultsAgain).apiKey, "fixture-deep-key");
  await repository.save(defaultsAgain, { kind: "override", mode: "anysearch" }, { ...anysearchPresets.free });
  assert.equal(repository.load().source, "json");
  assert.equal(readFileSync(ignoredEnvPath, "utf8"), "provider=anysearch\napi_key=ignored-fixture-key");
  console.log("Web Search JSON: credentials, roots/prefixes, strict parsing, persistence, conflicts, switch snapshots, quota/fees and ignored obsolete files passed");
} finally { rmSync(root, { recursive: true, force: true }); }
