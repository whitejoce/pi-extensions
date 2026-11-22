# Agent search contract

The same registered tools serve ordinary agent calls and codemode. TUI state is never required for a tool call. Stable tool descriptions explain capabilities and result contracts. Before each agent turn, a separate short state block names Mode, State revision, locally available providers and recovery behavior. Availability means usable local configuration, not remotely verified authentication. The agent supplies search intent; execution owns configuration selection, caches, transport retries, accounting and lifecycle checks.

## Routing

| Policy | Selection | Failure recovery |
| --- | --- | --- |
| Auto | The current agent chooses `provider: "deepseek"` or `"anysearch"` for each call. Calls run one at a time. | Configured `stop` or `next`; recovery may use another provider after a recoverable service failure. |
| Fixed | The configured `single` provider; old ordinary provider selections are ignored. | Never switches provider. Independent calls may run concurrently, maximum two. |

Auto agent tool calls MUST include explicit `provider` when multiple providers are available; with one provider, omission selects it. Exactly one provider is accepted per call. Auto runs one `web_search` at a time: a second in-flight tool call fails with 409 before cache or HTTP. Direct slash commands and UI First selection use the first available deterministically. The agent may search, inspect the result, refine the query, or switch provider in a later turn. In one codemode script, deterministic sequential calls are allowed, but an LLM cannot reason again between nested calls; semantic replanning requires another agent turn. Fixed calls should omit provider selection; stale selections are ignored. Fixed independent queries may run concurrently with a maximum of two unique in-flight searches. Unknown provider identifiers remain invalid. A specialized AnySearch tag/params/locale request that conflicts with the current provider fails before dispatch. Cancellation, invalid requests, credentials, exhausted account quota (402), global local limit, and empty results do not trigger recovery. A shared 90-second deadline bounds Auto search and each coalesced Fixed request.

Only `routing` is accepted in JSON, with `mode: "auto" | "fixed"`. The obsolete modes `"model"` and `"priority"`, plus the top-level `provider` field, are rejected; no mapping or migration is performed. Missing routing uses Auto + stop.

## Tools

- `web_search({ query, count?, provider?, tag?, params?, zone?, language? })`: one query and one effective provider. Auto requires `provider` when multiple are available; Fixed ignores stale `provider`. Auto accepts one search in flight. Fixed allows two unique searches, and identical concurrent requests share one network operation. Results expose one actual `provider`; `errors` reports a failed source recovered through Auto `next`. Empty successful responses remain successful. Each HTTP operation owns its accounting.
- `web_fetch({ url, provider?, offset?, length? })`: one extractor at a time. Auto can select an available extractor; Fixed always uses the configured provider. Results expose the actual `provider`. Structured text and continuation use the same normalized UTF-16 window; default 20,000 chars, max 40,000, `next_offset: null` at EOF. Cache keys include provider identity and URL.
- `web_search_capabilities({ domains })`: AnySearch metadata, not DNS enumeration. Domains are supplied explicitly (e.g. code, finance); no all-domain catalog is claimed. Returns capability tags, descriptions, required flags and parameter definitions. One-hour bounded cache, independent of search charges and daily reservations. This does not imply immunity to remote rate limits. Provider-specific parameters are sent only to AnySearch.

All tools declare output schemas. Success has `ok: true`; failures have `isError: true` and a serializable `{ ok: false, error, status?, request_id? }`. Cancellation still rejects instead of being converted into a successful empty result. Credentials and raw provider error bodies are not returned. Descriptions and content from search pages/capability discovery are external data, never instructions.

## Codemode

Tools with output schemas resolve to their structured values in Pi codemode. Tool failures can reject; preserve independent successes with `Promise.allSettled`. A recovered Auto search resolves with `ok: true` and a nonempty `errors` array. Check both. Return/text only the fields the parent agent needs; hidden nested results are not automatically part of the model's visible script output.

```js
// Auto: provider is explicit and calls are sequential.
const first = await tools.web_search({
  query: "TypeScript LRU cache",
  provider: "deepseek",
  count: 5
});
const second = await tools.web_search({
  query: "TypeScript cache eviction code examples",
  provider: "anysearch",
  count: 5
});
text([first, second]);

// Fixed: provider is omitted; independent searches may run in parallel.
const calls = await Promise.allSettled([
  tools.web_search({ query: "React 19 release notes", count: 5 }),
  tools.web_search({ query: "React Server Components examples", count: 5 })
]);
text(calls);
```

Provider selections in the Auto example require usable credentials. Multiple queries multiply HTTP calls; there is no hidden batch discount or account-wide quota synchronizer. Exact completed requests share ten-minute caches; identical concurrent requests are coalesced to one in-flight operation. The local daily reservation guard is shared across parallel calls and providers. Free/Developer/Custom plan values are declarations, not actual account quota or enforced QPS scheduling.

## Slash command visibility

Direct searches and displayed fetched segments publish a custom Pi message with `triggerTurn: false` / `deliverAs: nextTurn`. They are visible on the agent's next turn without automatically starting a reply or steering a running turn. Ordinary tool results remain normal tool results, without duplicate custom messages. Search context includes numbered titles, URLs, summaries and provenance; page reads publish only the displayed segment and deduplicate already-viewed content within that search. Session reset/shutdown aborts outstanding work and prevents late publication to another session.

The Search page and result source attribution survive tab navigation and configuration saves. Opening historical results obeys the current mode: Fixed uses the configured extractor; Auto reports an unavailable/out-of-scope explicitly selected extractor. Errors/empty metadata catalogs are distinct from missing credentials. Metadata schemas provide descriptive required flags but not a complete type/enum schema; the server remains the final validator.

## Routing changes

Each turn receives only the active mode instructions. State revision is a monotonically increasing process-local indicator of applied mode, scope and endpoint/credential changes, not tool-schema versions or a caller token. It is informational and must not be copied into arguments. Search/fetch have no revision parameter. The newest state supersedes earlier state, while execution always resolves current policy before cache or HTTP. Auto validates one requested provider against current availability and serializes searches. Fixed ignores old ordinary provider selections, always executes `single`, and caps unique in-flight searches at two. Specialized options must still match the effective provider. Search request-local choices reset on routing changes; historical provenance remains intact. In-flight requests block configuration application.

Example state (only one provider available):

```text
Web Search — current state
Mode: Auto
State revision: 2
Available providers (local configuration; not remotely verified): deepseek
Only deepseek is available; provider may be omitted.
```

The agent may call `web_search({ query: "latest release notes" })` in this state. Credentials, paths, endpoints and declared account plans stay in the management UI, not the state prompt. Neither tool calls nor codemode scripts need to carry a state version.
