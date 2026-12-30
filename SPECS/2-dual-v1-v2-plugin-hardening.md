# #2: Dual OpenCode V1/V2 plugin export and security hardening

- Ticket: issuedb #2
- Status: closed 2026-12-30

## EARS SPEC

- [REQ-01] The plugin module shall default-export an object containing `id`, `server`, and `setup`.
  - Why: OpenCode 1.x requires `default.server(input)` and OpenCode 2.x requires `default.id` and `default.setup(ctx)`.
- [REQ-02] The plugin package shall import `@opencode/plugin` and `@opencode-ai/plugin` as types only, with zero runtime dependency on either package.
  - Why: OpenCode 1.x lacks `@opencode/plugin` and OpenCode 2.x rejects plugins loading `@opencode/plugin` from plugin `node_modules`.
- [REQ-03] When OpenCode 1.x invokes `default.server(input)`, the plugin shall resolve project identity and config from `input.directory` before `input.worktree` and `process.env.PWD`.
  - Why: OpenCode 1.x launched with a project path argument sets `input.directory` while `process.env.PWD` stays at the caller directory.
- [REQ-04] When OpenCode 1.x or OpenCode 2.x resolves a bound key file, the plugin shall sanitize the agent name to `[A-Za-z0-9._-]` without `..`.
  - Why: an unsanitized `.agentbus/agent` value such as `../operator` read `<configDir>/operator.env` outside `<configDir>/keys/`.
- [REQ-05] If one candidate `opencode.jsonc` or `opencode.json` file fails JSON parsing, then `resolveKey` shall log the failure and read the next candidate file.
  - Why: a single malformed project config aborted the entire lookup loop before reaching fallback configs.
- [REQ-06] When an SSE connection attempt finishes or throws, the plugin shall remove its `abort` listener from the plugin `AbortController` signal.
  - Why: leaving `onDispose` registered on every reconnect leaked listeners and `AbortController` closures over long sessions.
- [REQ-07] If a coalesced burst notice cannot be delivered to an active session, then the plugin shall append that notice to `pending`.
  - Why: calling `tell` with an empty session id returned false and dropped the burst notice.
- [REQ-08] If `tell` returns false while flushing `pending`, then `flushPending` shall keep the undelivered message in `pending` and stop flushing.
  - Why: shifting before checking delivery success permanently lost queued arrivals on transient session errors.
- [REQ-09] The plugin shall load in real `opencode` 1.19.6 without plugin load errors and pass `bun test` and `bun run typecheck`. [no threshold applies]

## SYNTHESIS

### Technical Problems

1. Dual-host ESM entrypoint compatibility across OpenCode 1.x (`PluginModule`) and OpenCode 2.x (`Plugin.define`) without runtime SDK imports (REQ-01, REQ-02, REQ-03, REQ-09).
2. Path-traversal containment on untrusted workspace identity files (REQ-04).
3. Fault isolation and resource cleanup across config parsing, SSE reconnect loops, and pending delivery queues (REQ-05, REQ-06, REQ-07, REQ-08).

### Solution Domains

- OpenCode V1 `PluginModule` (`@opencode-ai/plugin/dist/index.d.ts`) and V2 `Plugin.define` (`@opencode/plugin/dist/promise/plugin.js` + `dist/runtime.js`): V2 `define()` is an identity function returning `{ id, setup }`, and V1 loads `{ id, server }` from `default`.
- Filename sanitization: `agentbus-client` `sealing.bound_env_filename` rule (`/[^A-Za-z0-9._-]/g -> "_"`, `.. -> "_"`).
- Bounded queue peek-then-shift and `try/finally` listener teardown (standard JS/Bun async lifecycle).

### Alternatives

- Dual entrypoint format:
  - `[CHOSEN]` Single default export `{ id: "agentbus", server, setup }` with shared core engine and type-only SDK imports (satisfies REQ-01, REQ-02, REQ-03, REQ-09; proven live on OpenCode 1.19.6).
  - `[REJECTED]` Separate 0.6.x and 0.7.x git branches: forces every security and reliability fix to be ported twice and already caused `0.6.26` to drift unshipped while `0.7.0` broke OpenCode 1.x.
- Bound-key path safety:
  - `[CHOSEN]` Sanitize agent name via `boundEnvFilename()` matching `agentbus-client` `sealing.bound_env_filename` (satisfies REQ-04 with identical cross-client contract).
  - `[REJECTED]` Allowlist only regex-valid names and return empty on mismatch: equivalent security, but reusing the exact sanitizer keeps behavior consistent with the Python client and hooks.
- Pending flush error recovery:
  - `[CHOSEN]` Peek `pending[0]`, shift only after `tell` returns true, and break on false (satisfies REQ-07, REQ-08).
  - `[REJECTED]` Retry in a tight loop inside `flushPending`: blocks the prompt hook if the session is not ready yet.

## VERIFICATION

- [x] REQ-01: `bun test` passed `helpers > default export carries both V1 server and V2 id+setup` (asserts `plugin.id === "agentbus"`, `typeof plugin.server === "function"`, `typeof plugin.setup === "function"`).
- [x] REQ-02: `package.json` has zero runtime `dependencies` (`@opencode/plugin` and `@opencode-ai/plugin` in `devDependencies` only); `agentbus.ts` uses `import type` only; `bun run typecheck` (`bun x tsc --noEmit`) exited 0.
- [x] REQ-03: `bun test` passed `V1 server and security hardening > V1 server resolves project from input.directory (not PWD) and wakes via promptAsync` with `PWD` set to an unrelated directory.
- [x] REQ-04: `bun test` passed `helpers > sanitizeAgentName and boundEnvFilename neutralize path traversal` and `V1 server and security hardening > hostile .agentbus/agent traversal cannot read operator.env` (`authSeen` empty, marker logged `wake NOT started`).
- [x] REQ-05: `bun test` passed `V1 server and security hardening > malformed opencode.jsonc does not block reading valid opencode.json` (marker logged `config read/parse failed` and loaded credential from `opencode.json`).
- [x] REQ-06: `bun test` passed `V1 server and security hardening > SSE reconnect removes abort listener in finally block` (asserts `removed >= added >= 1` after HTTP 503 attempt before disposal).
- [x] REQ-07: `bun test` passed `V1 server and security hardening > undeliverable coalesced burst notice is buffered in pending and flushed later` (coalesced notice for 2 suppressed messages buffered with no active session and delivered on `prompt` hook).
- [x] REQ-08: `bun test` passed `V2 setup > failed flush preserves queued arrival until the next prompt succeeds` (first prompt threw, second prompt delivered `agentbus reply d1`).
- [x] REQ-09: `bun test` passed 18/18 tests (54 assertions), `bun run typecheck` exited 0, and real `opencode` 1.19.6 (`opencode agent list --print-logs --log-level WARN` with isolated project referencing `file:///home/farshid/develop/opencode-agentbus/agentbus.ts`) exited 0 with empty stderr, wrote `loaded (v1)` + `stream connected as live-v1-probe (live only)` to `opencode-plugin.marker`, and connected to `/v1/stream` with the project bearer token.
