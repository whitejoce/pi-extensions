# Search provider adapters

The `web-search` extension exposes one stable tool/command surface (`web_search`, `web_fetch`, `web_search_capabilities`, plus conditional Pi 1.6.0 `exposure: "deferred"` proprietary tools such as `x_search`). Providers are protocol drivers instantiated internally—never dynamically loaded external plugins.

Three protocol drivers are implemented:

- **DeepSeek** (`providers/deepseek.ts`): `web_search` + `web_fetch` (`/v1/tools/search`, `/v1/tools/fetch`).
- **AnySearch** (`providers/anysearch.ts`): `web_search` + `web_fetch` + `discover` (`/v1/search`, `/v1/extract`, `GET /v1/sub-domains`).
- **xAI (X Search)** (`providers/xai.ts`): proprietary `x_search` via `POST /v1/responses` (`defaultModel: "grok-4.7"`, disabled by default until enabled and configured in `web_search.json`).

Additional named instances can be declared under `providers.<customId>` in `web_search.json` by specifying `driver: "deepseek" | "anysearch" | "xai"`, reusing the driver factory without adding code.

## Boundaries

| Module | Responsibility |
| --- | --- |
| `extensions/web-search.ts` | Pi tools (`web_search`, `web_fetch`, `web_search_capabilities`, deferred `x_search`), `/websearch` command lifecycle and expense events |
| `web-search/types.ts` | Normalized search results, page contents, `XSearchDetails` and search details |
| `web-search/provider.ts` | Typed `SearchAdapter` contract, `DriverCapability` (`web_search`, `web_fetch`, `discover`, `x_search`), health types and request descriptors |
| `web-search/providers/*.ts` | Driver URLs, auth placement, wire payloads, parsing, safe error redaction and per-operation prices |
| `web-search/registry.ts` | Driver catalog (`drivers`, `orderedDrivers`, `getDriver`) and `createProviderAdapter` instance factory |
| `web-search/config-schema.ts` | Pure JSON settings, routing, auth references, plan budgets and custom-driver instance validation |
| `web-search/config-store.ts` | Strict JSON loading (`web_search.json`), read-only credential store resolution, conflict-checked per-page saves |
| `web-search/credentials.ts` | Read-only credential lookup across Pi `auth.json` and `web_search_auth.json` |
| `web-search/endpoint.ts` | Base URL validation, relay prefix preservation and endpoint derivation (`/v1/tools/*`, `/v1/search`, `/v1/extract`, `/v1/responses`) |
| `web-search/routing.ts` | `auto` / `fixed` policy parsing, `recovery` (`stop` / `next`), `rotateRoutingOrder` and labels |
| `web-search/runtime.ts` | Safe management snapshots and switch gates |
| `web-search/transport.ts` | HTTP, bounded UTF-8/JSON (4 MiB), retry deadline (90s), aborts and redirect refusal |
| `web-search/client.ts` | Provider-bound TTL cache, local quota reservations, process-local health (`cooldown` / `quota_exhausted`), `[T] Test` probes, capability-aware `fetchPage` / `discover` / `searchX`, Fixed concurrency limits and accounting |
| `web-search/capabilities.ts` | AnySearch `GET /v1/sub-domains` discovery with 1-hour independent cache |
| `web-search/contract.ts` | Mode-specific agent guidance and structured error formatting |
| `web-search/content.ts` & `render.ts` | Shared bounded window normalization, TUI result boxes and `x_search` rendering |
| `web-search/workspace/*` | Production `/websearch` multi-tab TUI (`Overview`, `Search`, provider tabs, `?` Help, staged `Space` context queue) |

The common client and transport contain no branches on provider IDs—routing and operations dispatch by declared `capabilities` and adapter methods. Provider request descriptors own method, relative path, headers and optional JSON body, so a driver can use Bearer auth, a custom header or a JSON-body key without modifying the HTTP coordinator. Descriptors must never be logged: they can contain credentials. Transport enforces relative paths and refuses redirects.

## Selection, capabilities and health

- Routing is configured in `web_search.json` (`routing.mode`: `"auto"` or `"fixed"`, `routing.order`, `routing.single`, `routing.recovery`: `"stop"` | `"next"`). Only JSON configuration is read; legacy `.env` files are ignored.
- Credentials are resolved per provider through explicit references to Pi `auth.json` (`{ "source": "pi", "providerId": "..." }`) or `web_search_auth.json` (`{ "source": "web-search", "credentialId": "..." }`). Never copy another provider's key or URL across services.
- `Auto` requires an explicit `provider` when multiple `web_search`-capable providers are available and enforces serial execution (concurrent calls fail with 409). `Fixed` pins `single` and allows up to two unique concurrent searches with in-flight coalescing.
- Optional `recovery: "next"` (in `Auto` only) fails over only after recoverable transport/service errors—never on cancellation, invalid requests, credential errors, exhausted account quota (402), global local limit, or empty results.
- Process-local health marks routes `cooldown` (30s) on 408/429/5xx and `quota_exhausted` on 402 so `Auto` ordering avoids degraded routes until recovery or reload.
- Proprietary capabilities (such as `x_search`) are capability-gated before HTTP or quota and exposed as dedicated deferred tools rather than forced into the generic `web_search` schema.
- AnySearch error bodies may contain credentials. Preserve only a UUID-validated `request_id` from the JSON envelope or response header, never raw messages.
- Missing scores remain `null` (not fabricated) and unknown/non-CNY prices remain `null` rather than inventing exchange rates.

## Add a protocol driver

1. Add `extensions/web-search/providers/<id>.ts` implementing `SearchAdapter`, declaring `driver`, `capabilities`, `baseUrl`, HTTPS policy, request/parser hooks, and safe error handling.
2. Register the driver in `registry.ts` (`drivers` and `createProviderAdapter`) and extend `config-schema.ts` / `endpoint.ts` if it introduces driver-specific settings or endpoints.
3. Add mocked wire-protocol tests covering auth, endpoint mapping, parsing, malformed/business errors, sensitive-body redaction and capability gating. Keep general client invariants in shared contract tests (`adapters.test.ts`, `routing.test.ts`, `configuration-runtime.test.ts`).
4. Update configuration examples, `extensions/AGENTS.md` and user documentation. Run `tests/run.ps1 -PiPackageDir <installed Pi package directory>`. Keep test credentials outside the repo.

`web-search/adapters.test.ts` injects an offline fixture through `ClientOptions` to verify GET/custom-header auth, a third wire format, per-operation prices, cache reuse, credential isolation, priority and search-only capability handling without registering it for user configuration.
