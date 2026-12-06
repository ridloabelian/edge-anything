# Changelog

All notable changes to `edge-anything` are documented in this file.

## [1.1.0] - 2026-12-06

### Added
- **Live Recording Proxy (`edge-anything proxy` / `startRecordingProxy`)**: Transparent HTTP reverse proxy with automatic PII redaction for sensitive headers (`authorization`, `cookie`, `set-cookie`, `x-api-key`, `proxy-authorization`) and JSON fields (`password`, `token`, `accessToken`, `refreshToken`, `secret`, `apiKey`, `ssn`, `creditCard`), outputting SHA-256 verified replay corpora.
- **Scenario Variable Chaining (`{{steps.<id>.body.<path>}}`, `{{steps.<id>.headers.<name>}}`, `{{steps.<id>.status}}`)**: Resolves dynamic IDs and auth tokens both while recording against the legacy origin and while replaying against the ported Worker.
- **OpenAPI 3.0 & Swagger 2.0 Discovery**: `discoverOpenApiSpecs()` parses `openapi.json` / `swagger.json` / `openapi.yaml` route specs and synthesizes sample request payloads and query parameter probes in `buildProbeSuite()`.
- **`wrangler.toml` & Expanded Bindings Support**: Zero-dependency `parseWranglerToml()` plus support for `containers`, `assets`, `workflows`, `send_email`, `ratelimits`, and `queues.consumers`.
- **Full-Fidelity Edge Simulator**:
  - Transactional D1 `batch()` (`BEGIN` / `COMMIT` / `ROLLBACK`) and isolated per-binding `node:sqlite` databases with per-binding `migrations_dir`.
  - Durable Objects runtime (`createMemoryDurableObjectNamespace`) with persistent `state.storage` and lazy `node:sqlite`-backed `state.storage.sql.exec()`.
  - Queue consumer batch execution via `simulator.runQueue(bindingName?)` with `ack()`, `retry()`, `ackAll()`, and `retryAll()`.
  - R2 `ReadableStream` `.body`, `customMetadata`, and `writeHttpMetadata(headers)`.
  - KV `getWithMetadata()`, Unix epoch `expiration`, and `list({ prefix, limit })`.
- **CLI & MCP Enhancements**:
  - `edge-anything mcp --http [--host <host>] [--port <port>]` Streamable HTTP server listener (`startHttpMcpServer`).
  - `record --header "K: V" --cwd <dir> --timeout <ms>`.
  - `diff` / `gate` flags `--check-headers <csv>` and `--skip-hash-check`.
  - Expanded MCP `edge_binding_guide` (`cron`, `workers_ai`) and tool schemas (`edge_record`, `edge_diff`, `edge_gate`).
- **Stateful Realtime Example (`examples/stateful-realtime-port`)**: Demonstrates `wrangler.toml`, `RoomDO` Durable Object state, Queues producer + consumer batching, R2 `writeHttpMetadata()` streaming, and KV metadata.
- **CI Matrix**: Automated testing across Node.js `22` and `24`, plus `npm pack --dry-run` verification.

### Fixed
- **Scanner D1/Hyperdrive Precedence**: SQL DDL fallback now triggers D1 only when neither D1 nor Hyperdrive was matched.
- **Porter Scaffolding**: Fixed `./env.d.ts` import in generated `src/index.ts` and `examples/edge-worker-port/src/index.ts`; added `containers`, `durable_objects`, `migrations`, `src/shims/do.ts`, `src/shims/container.ts`, and DO/Container class exports.
- **CLI Flag Parsing**: Boolean flags (`--force`, `--json`, `--dry-run`, `--http`, `--skip-hash-check`) no longer consume subsequent positional arguments.
- **String-Safe JSONC & Stricter Isolate Lint**: Replaced global trailing-comma regex with quote-aware stripping; added destructured `fs` write detection, bare Node builtin checks (`crypto`, etc.), and `ERR_MISSING_DO_CLASS`.
- **Verifier Integrity & Headers**: Enforced canonical corpus SHA-256 verification before replay, flagged missing `Content-Type` headers, and resolved default `workerEntry` from `wrangler.jsonc`/`wrangler.toml` `main` in `runReleaseGate()`.

## [1.0.0] - 2026-11-20

### Added
- Initial release of `edge-anything` with 5-stage migration & behavioral parity pipeline (`scan`, `record`, `port`, `lint`, `diff`, `gate`), in-process Cloudflare Edge Simulator, dual-mode MCP server (`stdio` + `handleMcpHttpRequest`), universal `SKILL.md` installer, and `examples/legacy-node-api` → `examples/edge-worker-port` benchmark.
