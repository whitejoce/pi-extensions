import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import extension from "../web-search.js";
import { SearchClient, LimitError } from "./client.js";
import { fixtureRepository } from "./test-fixtures.js";
import { defaultPolicy, routingFor, searchModes, type RoutingPolicy } from "./routing.js";
import { parseSettings } from "./config-schema.js";
import { ConfigurationRepository } from "./config-store.js";
import { ProviderManagerState } from "./workspace/state.js";
import { WorkspaceBackend } from "./workspace/backend.js";
import { SearchSession } from "./workspace/search-state.js";
import { ProviderManagerScreen } from "./workspace/screen.js";
import { ProviderStyle } from "./workspace/style.js";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

const autoPolicy: RoutingPolicy = { ...defaultPolicy(), mode: "auto" };
const deep = (q = "deep") => ({ results: [{ title: q, url: "https://example.com/common#deep", summary: "Deep summary", snippet: "Deep summary", rerank_score: 2, authority: 3, date: null, site_name: null }] });
const any = () => ({ code: 0, data: { results: [{ title: "Any", url: "https://example.com/common#any", snippet: "Any summary" }] } });
const metadata = { code: 0, data: { domains: [{ domain: "finance", sub_domains: [{ sub_domain: "finance.quote", description: "Quotes", params: { type: { description: "Asset type", required: true, sort_order: 0 } } }] }] } };
const make = (policy: RoutingPolicy, http: typeof fetch, dailyLimit = 0) => new SearchClient({ configuration: fixtureRepository({ deepseekKey: "fixture-deep", anysearchKey: "fixture-any", config: { version: 1, routing: policy } }).load(), fetchImpl: http, dailyLimit });
assert.throws(() => parseSettings({ version: 1, provider: "auto" }), /unsupported/);
assert.throws(() => parseSettings({ version: 1, provider: "anysearch", routing: autoPolicy }), /unsupported/);
assert.deepEqual(searchModes, ["auto", "fixed"]);
assert.equal(routingFor(parseSettings({ version: 1 })).mode, "auto");
assert.equal(parseSettings({ version: 1 }).providers.deepseek.searchCount, 5);
for (const searchCount of [0, 11, 2.5, "8", null]) {
  assert.throws(() => parseSettings({ version: 1, providers: { deepseek: { searchCount } } }), /providers\.deepseek\.searchCount/);
}
assert.throws(() => parseSettings({ version: 1, routing: { ...autoPolicy, mode: "model" } }), /routing/);
assert.throws(() => parseSettings({ version: 1, routing: { ...autoPolicy, mode: "priority" } }), /routing/);
assert.throws(() => parseSettings({ version: 1, routing: { ...autoPolicy, order: ["deepseek", "deepseek"] } }));
let calls = 0;
const client = make(autoPolicy, (async (url, init) => { calls++; return Response.json(String(url).includes("deepseek") ? deep() : any()); }) as typeof fetch);
const charges: string[] = []; client.onCharge(charge => charges.push(charge.provider));
const anyFirst = await client.search("compare", 5, undefined, { provider: "anysearch" });
const deepSecond = await client.search("refine", 5, undefined, { provider: "deepseek" });
assert.equal(anyFirst.provider, "anysearch");
assert.equal(deepSecond.provider, "deepseek");
assert.equal(anyFirst.costCny, null); assert.equal(client.stats().unknownCalls, 1); assert.deepEqual(charges, ["deepseek"]);
await client.search("compare", 5, undefined, { provider: "anysearch" });
assert.equal(calls, 2, "Repeated provider query uses its cache");
assert.equal(client.activeOperations, 0);
await assert.rejects(client.search("bad", 5, undefined, { provider: "typo" }), /Unknown search provider/);
const fixed = make({ ...autoPolicy, mode: "fixed" }, (async () => Response.json(deep())) as typeof fetch);
assert.equal((await fixed.search("old selection", 5, undefined, { provider: "anysearch" })).provider, "deepseek");
await assert.rejects(fixed.search("specialized conflict", 5, undefined, { provider: "anysearch", tag: "finance.quote" }), /AnySearch-specific/);
const autoChoice = make(defaultPolicy(), (async url => Response.json(String(url).includes("deepseek") ? deep() : any())) as typeof fetch);
assert.equal((await autoChoice.search("explicit choice", 5, undefined, { provider: "anysearch" })).provider, "anysearch");
let fallbackCalls = 0;
const recovered = make({ ...defaultPolicy(), recovery: "next" }, (async url => { fallbackCalls++; return String(url).includes("deepseek") ? new Response("unavailable", { status: 503 }) : Response.json(any()); }) as typeof fetch);
const recoveredResult = await recovered.search("recover", 5, undefined, { provider: "deepseek" });
assert.equal(recoveredResult.provider, "anysearch");
assert.equal(recoveredResult.errors?.[0].status, 503);
assert.equal(fallbackCalls, 4, "Three transport attempts precede cross-provider recovery");
const limited = make(autoPolicy, (async () => Response.json(deep())) as typeof fetch, 1);
await limited.search("quota one", 5, undefined, { provider: "deepseek" });
await assert.rejects(limited.search("quota two", 5, undefined, { provider: "deepseek" }), LimitError);
assert.equal(limited.stats().dailyPending, 0); assert.equal(limited.activeOperations, 0);

let parallelFetchCalls = 0;
const releases: Array<() => void> = [];
const fixedParallel = make({ ...autoPolicy, mode: "fixed", single: "deepseek" },
  (async () => new Promise<Response>(resolve => { parallelFetchCalls++; releases.push(() => resolve(Response.json(deep()))); })) as typeof fetch);
const fixedA = fixedParallel.search("same fixed query");
const fixedADuplicate = fixedParallel.search("same fixed query");
const fixedB = fixedParallel.search("different fixed query");
await new Promise<void>(resolve => setImmediate(resolve));
await assert.rejects(fixedParallel.search("third fixed query"), /at most two concurrent/);
assert.equal(parallelFetchCalls, 2, "Fixed parallel limit counts unique requests and coalesces duplicates");
for (const release of releases) release();
const [fixedAResult, fixedADuplicateResult, fixedBResult] = await Promise.all([fixedA, fixedADuplicate, fixedB]);
assert.equal(fixedAResult.provider, "deepseek");
assert.equal(fixedADuplicateResult.provider, "deepseek");
assert.equal(fixedBResult.provider, "deepseek");
assert.equal(fixedParallel.activeOperations, 0);

let discoveryCalls = 0, searchBody: any;
const specialized = make(autoPolicy, (async (url, init) => {
  if (String(url).includes("sub-domains")) { discoveryCalls++; assert.match(String(url), /domain=code&domain=finance/); return Response.json(metadata); }
  searchBody = JSON.parse(String(init?.body)); return Response.json(any());
}) as typeof fetch);
assert.equal((await specialized.discover(["finance", "code", "code"])).length, 1);
await specialized.discover(["code", "finance"]); assert.equal(discoveryCalls, 1);
assert.equal(specialized.stats().billed, 0); assert.equal(specialized.stats().dailyBilled, 0);
await specialized.search("quote", 5, undefined, { provider: "anysearch", tag: "finance.quote", params: { type: "stock" } });
assert.equal(searchBody.tag, "finance.quote"); assert.deepEqual(searchBody.params, { type: "stock" });

// Serializable schema results, parallel tool calls and non-UI contexts are the codemode contract.
const tools = new Map<string, any>(), events = new Map<string, Function>(), published: any[] = [];
let command: any;
extension({ registerTool: (t: any) => tools.set(t.name, t), registerCommand: (_n: string, c: any) => { command = c; }, on: (n: string, h: Function) => events.set(n,h), appendEntry() {}, sendMessage: (m: any, options: any) => published.push({ m, options }) } as any, client);
const parallel = await Promise.all(["one", "two"].map(query => tools.get("web_search").execute(query, { query, provider: "deepseek" }, undefined, undefined, {})));
assert.equal(parallel.filter(result => result.structuredContent.ok).length, 1, "Auto permits one search in flight");
const blocked = parallel.find(result => !result.structuredContent.ok)!;
assert.equal(blocked.structuredContent.status, 409);
assert.match(blocked.structuredContent.error, /Auto runs one web_search at a time/);
validateToolArguments({ name: "output", parameters: tools.get("web_search").outputSchema } as any,
  { name: "output", arguments: parallel.find(result => result.structuredContent.ok)!.structuredContent } as any);
const firstProvider = await tools.get("web_search").execute("seq-any", { query: "sequential keywords", provider: "anysearch" }, undefined, undefined, {});
const secondProvider = await tools.get("web_search").execute("seq-deep", { query: "refined query", provider: "deepseek" }, undefined, undefined, {});
assert.equal(firstProvider.structuredContent.provider, "anysearch");
assert.equal(secondProvider.structuredContent.provider, "deepseek");
const denied = await tools.get("web_search").execute("denied", { query: "x", provider: "typo" }, undefined, undefined, {});
const undecided = await tools.get("web_search").execute("undecided", { query: "x" }, undefined, undefined, {});
assert.equal(undecided.isError, true);
assert.match(undecided.structuredContent.error, /Choose exactly one provider/);
assert.match(undecided.structuredContent.error, /"deepseek" or "anysearch"/);
assert.doesNotMatch(undecided.structuredContent.error, /current state|State revision/);
assert.equal(denied.isError, true); assert.equal(denied.structuredContent.ok, false);
validateToolArguments({ name: "output", parameters: tools.get("web_search").outputSchema } as any, { name: "output", arguments: denied.structuredContent } as any);
const beforeSections: Record<string, string> = {};
const beforeResult = events.get("before_agent_start")!({ systemPrompt: "base", systemPromptOptions: { sections: beforeSections } });
assert.equal(beforeResult, undefined, "web-search must write systemPromptOptions.sections.web_search without forcing systemPrompt");
const prompt = beforeSections.web_search;
assert.match(prompt, /Mode: Auto/); assert.match(prompt, /Available: deepseek, anysearch/);
assert.match(prompt, /rev \d+, informational only/); assert.doesNotMatch(prompt, /Pass route_revision|Web Search routing:/);
assert.match(prompt, /provider is required when multiple providers are available/);
assert.match(prompt, /run one web_search at a time/i); assert.match(prompt, /another agent turn/i);
assert.equal(tools.get("web_search").parameters.properties.providers, undefined);
assert.ok(tools.get("web_search").parameters.properties.provider);
for (const name of ["web_search", "web_fetch"]) assert.equal(tools.get(name).parameters.properties.route_revision, undefined);
// One-provider Auto requires no redundant selection from the agent.
const singleConfig = fixtureRepository({ deepseekKey: "fixture", config: { version: 1, routing: autoPolicy, providers: { anysearch: { enabled: false } } } }).load();
const singleClient = new SearchClient({ configuration: singleConfig, fetchImpl: (async () => Response.json(deep())) as typeof fetch });
const singleTools = new Map<string, any>();
extension({ registerTool: (t: any) => singleTools.set(t.name, t), registerCommand() {}, on() {}, appendEntry() {}, sendMessage() {} } as any, singleClient);
assert.equal((await singleTools.get("web_search").execute("single", { query: "one provider" }, undefined, undefined, {})).structuredContent.provider, "deepseek");
assert.match(singleClient.routingDescription(), /provider may be omitted/);
const ctx = { mode: "print", ui: { notify() {} } };
await command.handler("manual query", ctx);
assert.equal(published.length, 1); assert.equal(published[0].options.triggerTurn, false); assert.match(published[0].m.content, /manual query/);
let aborted = false;
const controller = new AbortController(), notes: string[] = [];
const session = new SearchSession(client, controller.signal, n => notes.push(n.content), () => {});
session.query = "page context";
const providerInfos = fixtureRepository({ deepseekKey: "fixture-deep", anysearchKey: "fixture-any" }).load().providers.map(p => ({ ...p.info, credentialSource: "Pi auth" as const, configurationFile: "fixture", authFile: "fixture", authReference: "fixture" }));
await session.run(autoPolicy, providerInfos); assert.equal(notes.length, 1);
controller.abort(); await session.run(autoPolicy, providerInfos); assert.equal(notes.length, 1, "An ended session cannot publish late results");

const root = mkdtempSync(join(tmpdir(), "pi-search-workspace-"));
try {
  const configPath = join(root, "web_search.json");
  writeFileSync(configPath, JSON.stringify({ version: 1, routing: autoPolicy, unrelated: "keep" }), "utf8");
  const repository = new ConfigurationRepository({ agentDir: root, readPiCredential: () => ({ type: "api_key", key: "fixture" }) });
  const requestedCounts: number[] = [];
  const managed = new SearchClient({ repository, fetchImpl: (async (_url, init) => {
    requestedCounts.push(JSON.parse(String(init?.body)).count);
    return Response.json(deep());
  }) as typeof fetch });
  const backend = new WorkspaceBackend(managed, repository, () => true);
  const state = new ProviderManagerState(await backend.open(), backend);
  state.choose("fixed"); state.discard(); assert.equal(state.draft.mode, "auto", "Switching discards unsaved routing");
  state.cycleTier(); state.draft.mode = "fixed";
  assert.equal(await state.apply("anysearch"), "applied");
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).routing.mode, "auto", "Provider save cannot commit another page's routing");
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).unrelated, "keep");
  state.choose("fixed"); state.cycleTier();
  assert.equal(await state.apply("overview"), "applied");
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).providers.anysearch.plan.tier, "developer", "Overview cannot commit another page's plan");
  const workspaceSearch = new SearchSession(managed, new AbortController().signal, () => {}, () => {});
  state.setDeepSeekSearchCount(8);
  state.cycleTier(); state.choose("auto");
  workspaceSearch.query = "workspace count";
  await workspaceSearch.run(state.snapshot.activePolicy, state.snapshot.providers);
  assert.equal(requestedCounts.at(-1), 5, "Unsaved count must not affect searches");
  assert.equal(await state.apply("deepseek"), "applied");
  const saved = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(saved.providers.deepseek.searchCount, 8);
  assert.equal(saved.providers.anysearch.plan.tier, "developer");
  assert.equal(saved.routing.mode, "fixed");
  assert.equal(saved.unrelated, "keep");
  await workspaceSearch.run(state.snapshot.activePolicy, state.snapshot.providers);
  assert.equal(requestedCounts.at(-1), 8, "Applied count must reach the provider, even on a repeated query");
  await managed.search("model count default");
  assert.equal(requestedCounts.at(-1), 5, "A workspace setting must not change the default tool count");
  const view = new ProviderManagerScreen(state, new ProviderStyle("dark"), () => 48, { page: "anysearch", search: new SearchSession(managed, new AbortController().signal, () => {}, () => {}) });
  const lines = view.render(104), text = lines.map(stripTerminalSequences).join("\n");
  assert.ok(text.indexOf("Plan & limits") < text.indexOf("Usage in Pi"));
  assert.match(text, /Connection\s+.*\[T\] Test/);
  assert.doesNotMatch(text, /web_search\.json/);
  assert.match(text, /Ctrl\+S save/); assert.doesNotMatch(text, /DEMO|Changes not applied|AnySearch\*/);
  assert.ok(lines.every(line => visibleWidth(line) <= 104));
  view.handleInput("\x1b[47:63;2u"); // Kitty CSI-u: Shift+/ -> '?'
  const helpText = view.render(104).map(stripTerminalSequences).join("\n");
  assert.match(helpText.replace(/\n/g, ""), /web_search\.json/);
  assert.match(helpText, /POST \/v1\/responses/);
  view.handleInput("\x1b[27;2;63~"); // xterm modifyOtherKeys: '?' closes help
  view.handleInput("\x1b[Z"); // Shift+Tab -> deepseek
  const dsText = view.render(104).map(stripTerminalSequences).join("\n");
  assert.match(dsText, /Search results\s+8$/m);
  assert.doesNotMatch(dsText, /8 in Search/);
  view.dispose();

  // Auto permits per-call choices; Fixed must override old selections and caches.
  writeFileSync(configPath, JSON.stringify({ version: 1, routing: defaultPolicy(), providers: { deepseek: { searchCount: 8 }, anysearch: { auth: { source: "pi", providerId: "anysearch" } } } }), "utf8");
  const dispatched: string[] = [];
  const anySearchCounts: number[] = [];
  const switching = new SearchClient({ repository, dailyLimit: 0, fetchImpl: (async (url, init) => {
    const address = String(url), provider = address.includes("deepseek") ? "deepseek" : "anysearch";
    dispatched.push(provider);
    if (provider === "anysearch" && address.endsWith("search")) anySearchCounts.push(JSON.parse(String(init?.body)).max_results);
    return Response.json(address.endsWith("search") ? provider === "deepseek" ? deep() : any() : provider === "deepseek" ? { title: "Page", content: "A" } : { code: 0, data: { title: "Page", content: "B" } });
  }) as typeof fetch });
  await switching.search("same query"); await switching.fetchPage("https://example.com/page");
  const pendingUi = new SearchSession(switching, new AbortController().signal, () => {}, () => {});
  pendingUi.query = "preserve query"; pendingUi.providerChoice = "deepseek"; pendingUi.tag = "code.snippet";
  const oldRevision = switching.routeRevision;
  const switchBackend = new WorkspaceBackend(switching, repository, () => true);
  const baseline = await switchBackend.open();
  const bFirst: RoutingPolicy = { ...defaultPolicy(), order: ["anysearch", "deepseek"] };
  assert.equal((await switchBackend.apply(bFirst, baseline.revision, baseline.anysearchLimits, "overview")).outcome, "applied");
  assert.ok(switching.routeRevision > oldRevision);
  pendingUi.syncRouting(); assert.equal(pendingUi.providerChoice, "policy"); assert.equal(pendingUi.tag, "");
  assert.equal(pendingUi.query, "preserve query", "A route switch resets options, not query text");
  assert.deepEqual(switching.availableProviders, ["anysearch", "deepseek"], "A remains configured and usable but is no longer first");
  assert.equal((await switching.search("same query")).provider, "anysearch");
  assert.equal((await switching.fetchPage("https://example.com/page")).content, "B");
  assert.deepEqual(dispatched.slice(-2), ["anysearch", "anysearch"]);
  await pendingUi.run(switching.routingPolicy, (await switchBackend.open()).providers);
  assert.equal(anySearchCounts.at(-1), 5, "AnySearch as the initial provider keeps its default count");
  assert.equal((await switching.search("explicit deep", 5, undefined, { provider: "deepseek" })).provider, "deepseek");
  assert.equal((await switching.fetchPage("https://example.com/page", undefined, "deepseek")).provider, "deepseek");
  assert.match(switching.routingDescription(), /provider is required when multiple providers are available/);
  assert.match(switching.routingDescription(), /another agent turn/);
  assert.doesNotMatch(switching.routingDescription(), /Priority order/);
  const fixedSnapshot = await switchBackend.open();
  assert.equal((await switchBackend.apply({ ...bFirst, mode: "fixed", single: "deepseek" }, fixedSnapshot.revision, fixedSnapshot.anysearchLimits, "overview")).outcome, "applied");
  assert.match(switching.routingDescription(), /Fixed provider: deepseek/);
  assert.doesNotMatch(switching.routingDescription(), /provider is required/);
  assert.equal((await switching.search("x", 5, undefined, { provider: "anysearch" })).provider, "deepseek");
  assert.equal((await switching.fetchPage("https://example.com/page", undefined, "anysearch")).provider, "deepseek");
  const beforeConflict = dispatched.length;
  await assert.rejects(switching.search("specific", 5, undefined, { provider: "anysearch", tag: "finance.quote", params: { type: "stock" } }), /AnySearch-specific/);
  assert.equal(dispatched.length, beforeConflict, "Specialized conflicts must fail before HTTP or cache");

  // Stage 1 + 2: Driver factory custom instance, order rotation, 402 health + [T] Test, xAI deferred x_search, selective TUI context.
  const customRoot = mkdtempSync(join(tmpdir(), "pi-search-stage2-"));
  try {
    const customConfigPath = join(customRoot, "web_search.json");
    writeFileSync(join(customRoot, "web_search_auth.json"), JSON.stringify({
      version: 1,
      credentials: { anysearch: { type: "api_key", key: "fixture-any-key" } },
    }), "utf8");
    writeFileSync(customConfigPath, JSON.stringify({
      version: 1,
      routing: { mode: "auto", order: ["deepseek_hk", "deepseek", "anysearch"], single: "deepseek_hk", recovery: "next" },
      providers: {
        deepseek_hk: { driver: "deepseek", label: "DeepSeek HK", baseUrl: "https://hk.example", searchCount: 3, auth: { source: "pi", providerId: "deepseek" } },
        xai: { enabled: true, baseUrl: "https://api.x.ai", allowedHandles: "@earendil_works", dateWindow: "7d", imageUnderstanding: true },
      },
    }), "utf8");
    let return402 = false;
    const seenUrls: string[] = [];
    const customRepo = new ConfigurationRepository({
      agentDir: customRoot,
      readPiCredential: id => id === "xai"
        ? { type: "api_key", key: "fixture-xai-secret" }
        : { type: "api_key", key: "fixture-ds-key" },
    });
    const customClient = new SearchClient({
      repository: customRepo,
      dailyLimit: 0,
      fetchImpl: (async (url, init) => {
        const u = String(url);
        seenUrls.push(u);
        if (u.includes("hk.example")) {
          if (return402) return Response.json({ error: { message: "insufficient balance" } }, { status: 402 });
          return Response.json(deep("hk"));
        }
        if (u.includes("sub-domains")) return Response.json(metadata);
        if (u.includes("api.x.ai/v1/responses")) {
          const body = JSON.parse(String(init?.body));
          assert.equal(body.model, "grok-4.7");
          assert.equal(body.tools[0].type, "x_search");
          assert.deepEqual(body.tools[0].allowed_x_handles, ["earendil_works"]);
          return Response.json({
            output_text: "Thread details",
            output: [{ type: "message", content: [{ type: "output_text", text: "Thread details", annotations: [{ type: "url_citation", url: "https://x.com/earendil_works/status/1", title: "Release thread" }] }] }],
          });
        }
        if (u.includes("api.deepseek.com/v1/tools/fetch")) {
          return Response.json({ error: { message: "failed to fetch URL" } }, { status: 404 });
        }
        return Response.json(u.includes("deepseek") ? deep("std") : any());
      }) as typeof fetch,
    });

    assert.equal((await customClient.search("hk route")).provider, "deepseek_hk");
    assert.ok(seenUrls.at(-1)!.startsWith("https://hk.example/v1/tools/search"));

    // 402 marks provider health as quota_exhausted (reflected in routingDescription); testConnection recovers health to healthy.
    return402 = true;
    await assert.rejects(customClient.search("quota test", 5, undefined, { provider: "deepseek_hk" }), /402/);
    assert.equal(customClient.providerHealth("deepseek_hk").status, "quota_exhausted");
    assert.match(customClient.routingDescription(), /deepseek_hk \(DeepSeek HK\) \[quota_exhausted\]/);
    assert.doesNotMatch(customClient.routingDescription({ xSearchRegistered: false }), /Deferred tools: x_search/);
    return402 = false;
    const probe = await customClient.testConnection("deepseek_hk");
    assert.equal(probe.ok, true);
    assert.equal(customClient.providerHealth("deepseek_hk").status, "healthy");

    // Overview rotateOrder updates persisted order.
    const cBackend = new WorkspaceBackend(customClient, customRepo, () => true);
    const cState = new ProviderManagerState(await cBackend.open(), cBackend);
    cState.rotateOrder(1);
    assert.deepEqual(cState.draft.order, ["deepseek", "anysearch", "deepseek_hk"]);
    assert.equal(await cState.apply("overview"), "applied");
    assert.deepEqual(customClient.availableProviders, ["deepseek", "anysearch", "deepseek_hk"]);

    // Deferred x_search registration when xai is enabled & configured.
    assert.equal(customClient.hasCapability("x_search"), true);
    const regTools = new Map<string, any>();
    extension({
      registerTool: (t: any) => regTools.set(t.name, t),
      registerCommand() {},
      on() {},
      appendEntry() {},
      sendMessage() {},
    } as any, customClient);
    const xTool = regTools.get("x_search");
    assert.ok(xTool, "x_search registers when xAI is enabled & configured");
    assert.equal(xTool.exposure, "deferred");
    const xRes = await xTool.execute("x1", { query: "Pi 1.6.0 release" }, undefined, undefined, {});
    assert.equal(xRes.structuredContent.ok, true);
    assert.equal(xRes.structuredContent.provider, "xai");
    assert.equal(xRes.structuredContent.summary, "Thread details");
    assert.equal(xRes.structuredContent.citations[0].url, "https://x.com/earendil_works/status/1");
    assert.ok(!JSON.stringify(xRes).includes("fixture-xai-secret"));
    const xBox = xTool.renderResult(xRes, { expanded: true, isPartial: false }, { fg: (_c: string, s: string) => s, bold: (s: string) => s }).render(96).join("\n");
    assert.match(xBox, /^┌─ xAI \(X Search\) · 1 引用/);

    // AnySearch expanded card keeps 3-space indent, omits empty errors, and avoids duplicate snippet/summary.
    const anyToolRes = await regTools.get("web_search").execute("any1", { query: "indented", provider: "anysearch" }, undefined, undefined, {});
    assert.equal(anyToolRes.structuredContent.errors, undefined);
    assert.equal(anyToolRes.structuredContent.results[0].snippet, "");
    const anyExpanded = regTools.get("web_search").renderResult(anyToolRes, { expanded: true, isPartial: false }, { fg: (_c: string, s: string) => s, bold: (s: string) => s }).render(96).join("\n");
    assert.match(anyExpanded, /\n│    example\.com\n/);

    // web_fetch error uses web_fetch prefix (no duplicate status) and suggests another provider in Auto mode.
    const fetchErr = await regTools.get("web_fetch").execute("f404", { url: "https://huggingface.co/moonshotai/Kimi-K3.1-Pro" }, undefined, undefined, {});
    assert.equal(fetchErr.isError, true);
    assert.equal(fetchErr.structuredContent.ok, false);
    assert.match(fetchErr.content[0].text, /^web_fetch failed via deepseek:/);
    assert.doesNotMatch(fetchErr.content[0].text, /web-search failed|\(status 404\).*\(HTTP 404\)/);
    assert.match(fetchErr.content[0].text, /provider="anysearch"/);
    const fetchCallText = regTools.get("web_fetch").renderCall({ url: "https://example.com", provider: "anysearch" }, { fg: (_c: string, s: string) => s, bold: (s: string) => s }).render(96).join("\n");
    assert.match(fetchCallText, /web_fetch AnySearch https:\/\/example\.com/);

    // Selective staged TUI SearchSession: custom domains + structured params + Space toggle + flush on close.
    const flushed: string[] = [];
    const stagedSession = new SearchSession(customClient, new AbortController().signal, n => flushed.push(n.content), () => {}, { staged: true });
    await stagedSession.loadCapabilities("academic, news");
    assert.ok(seenUrls.at(-1)!.includes("domain=academic&domain=news"));
    stagedSession.query = "pi";
    await stagedSession.run(customClient.routingPolicy, (await cBackend.open()).providers);
    assert.equal(flushed.length, 0, "Staged TUI search must not auto-publish before Space/A selection");
    stagedSession.toggleResultForContext(0);
    assert.equal(stagedSession.notes.length, 1);
    assert.equal(stagedSession.flushQueuedNotes(), 1);
    assert.equal(flushed.length, 1);
    assert.equal(stagedSession.flushQueuedNotes(), 0, "Already-flushed notes must not re-publish");
  } finally {
    rmSync(customRoot, { recursive: true, force: true });
  }
} finally { rmSync(root, { recursive: true, force: true }); }
console.log("Production routing/workspace: single-provider contracts, serial Auto, parallel Fixed, quotas, capability cache, context lifecycle and per-page saves passed");
