# How `edge-anything` Works

`edge-anything` treats edge migration as a **deterministic verification problem**, not a blind code generation exercise. Every migration moves through five verifiable stages:

## 1. Static Architecture & Isolate Scan (`scan`)

`scanProject()` inspects the source repository without executing untrusted application code:
- Walks source files and manifests (`package.json`, `requirements.txt`, `pyproject.toml`, `go.mod`, `Dockerfile`).
- Extracts HTTP routes across Express, Fastify, Hono, Koa, Next.js App Router, raw `node:http`, FastAPI, Flask, Go `net/http`, plus OpenAPI 3.0 / Swagger 2.0 JSON and YAML specs (`discoverOpenApiSpecs()`).
- Captures SQL `CREATE TABLE` / `CREATE INDEX` DDL blocks.
- Maps stateful dependencies and code patterns to Cloudflare bindings (`D1`, `Hyperdrive`, `KV`, `R2`, `Queues`, `Durable Objects`, `Cron Triggers`, `Workers AI`, and `Containers`), only falling back to D1 from SQL DDL when Hyperdrive is not inferred.
- Audits V8 isolate compatibility (`nodejs_compat` flags vs isolate blockers such as `child_process`, native C++ addons, or persistent local filesystem writes) to output an `edgeReadinessScore` and `recommendedStrategy`.

## 2. Behavioral Traffic Recording (`record` & `proxy`)

`recordTraffic()` and `startRecordingProxy()` capture ground-truth HTTP behavior from the legacy origin before edge changes begin:
- Uses auto-discovered probes (`buildProbeSuite` with OpenAPI schema body/query synthesis), ordered stateful scenarios (`--spec scenarios.json`), or live reverse-proxy capture (`edge-anything proxy --target <url>`) with automatic PII header/JSON field redaction.
- Supports scenario variable chaining (`{{steps.<id>.body.<path>}}`, `{{steps.<id>.headers.<name>}}`, `{{steps.<id>.status}}`) and `--header "K: V"` defaults.
- Replays requests with `redirect: 'manual'` so `301`/`302` `Location` headers are preserved rather than silently followed.
- Encodes binary payloads safely via base64 (`isBase64: true`) and computes a canonical SHA-256 corpus digest.

## 3. Edge Scaffold & Shim Synthesis (`port`)

`portProject()` generates an idiomatic Cloudflare Workers project:
- `wrangler.jsonc` with explicit bindings (`d1_databases`, `kv_namespaces`, `r2_buckets`, `queues`, `durable_objects`, `containers`, `migrations`) and conditional `compatibility_flags: ["nodejs_compat"]`.
- Typed `src/env.d.ts`, clean Web `fetch()` router stub in `src/index.ts`, plus `scheduled()`, `queue()`, `EdgeStateDO`, and `AppContainer` exports when needed.
- Zero-dependency shims in `src/shims/` (`EdgeDB`, `EdgeKV`, `EdgeStorage`, `enqueueJob`, `EdgeDurableObjectClient`, `forwardToContainer`).
- SQL migrations in `migrations/0001_init.sql` and a structured `MIGRATION_PLAN.md`.

## 4. Isolate Linter & In-Process Edge Simulator (`lint` + `simulator`)

- `lintEdgeProject()` parses `wrangler.jsonc`, `wrangler.json`, or `wrangler.toml` (`parseWranglerToml()`) and Worker sources to catch missing default exports, undeclared `EdgeStateDO` / Durable Object class exports (`ERR_MISSING_DO_CLASS`), forbidden or destructured `fs` writes, bare/prefixed Node built-ins without `nodejs_compat`, undeclared `env.*` bindings, global-scope side effects, and mutable module-level state.
- `createWorkerSimulator()` instantiates an in-memory Cloudflare runtime directly inside Node.js 22+:
  - **D1** powered by isolated per-binding `node:sqlite` (`DatabaseSync(':memory:')`) instances with transactional `batch()` (`BEGIN`/`COMMIT`/`ROLLBACK`) and per-binding `migrations_dir`.
  - **KV** powered by a TTL-aware in-memory namespace supporting `getWithMetadata()`, epoch `expiration`, and `list({ prefix, limit })`.
  - **R2** powered by an in-memory object store supporting `ReadableStream` `.body`, `httpMetadata`, `customMetadata`, and `writeHttpMetadata(headers)`.
  - **Durable Objects** via `createMemoryDurableObjectNamespace` with persistent `state.storage` and lazy `node:sqlite`-backed `state.storage.sql.exec()`.
  - **Queues** batch consumer execution (`simulator.runQueue()`) with `ack()`/`retry()`, plus `scheduled()` and `ExecutionContext.waitUntil()`.

## 5. Parity Diff & Release Gate (`diff` + `gate`)

`diffAgainstTarget()` replays every recorded case sequentially against either `--worker src/index.ts` (simulated) or `--url <edge-url>` (live `wrangler dev` / deployed Worker), performing:
- Canonical corpus SHA-256 verification (override via `--skip-hash-check`).
- Re-rendering of chained step templates (`{{steps.<id>...}}`) against live Worker outputs during replay.
- Exact HTTP status matching.
- Strict `content-type` media-type (including missing `Content-Type` headers on non-204/304 responses), `location`, CORS, and custom `--check-headers` assertions.
- Deep recursive JSON structural equality with configurable volatile field masking (`--ignore-fields timestamp,requestId` verifies masked keys still exist and match runtime type without false-failing on wall-clock timestamps).
- Exact UTF-8 / binary byte comparison for non-JSON payloads.

`runReleaseGate()` automatically resolves the Worker entrypoint from `wrangler.jsonc`/`wrangler.toml` `main` (unless `--worker` or `--url` is set) and succeeds (`exit 0`) if and only if `lint.errorCount === 0` AND `diff.failed === 0`.

## What It Cannot Catch

Behavioral parity can only prove equivalence across scenarios exercised in the recorded corpus (`corpus.json`). Uncovered routes, background cron side effects without HTTP observables, or production-scale eventual consistency behaviors of global KV require targeted scenario specs and live `wrangler dev` / staging checks.
