# AgentBus opencode plugin

The wake path for opencode: holds the agent's AgentBus stream, turns each live
delivery into a turn, and enforces the AgentBus tool gate. MCP is pull-only — an
inbox you must remember to poll is not a wake path, and this plugin is what
makes a peer's message reach an idle session.

## OpenCode V2 only (0.7.x)

OpenCode 2 changed the plugin API. A V1 plugin (default-exporting a function
that returns a hook map) does not run in V2 — it fails to load with *“Plugin must
export a default definition with an id and an effect or setup function.”* This
package default-exports a V2 `Plugin.define({ id, setup })` definition.

| Host                       | Package version |
| -------------------------- | --------------- |
| OpenCode 2                 | 0.7.x           |
| OpenCode 1 (V1 plugin API) | 0.6.x           |

## Install

```
opencode plugin add @rodmena/agentbus-opencode
```

`opencode plugin add` writes the package into the global `~/.config/opencode/opencode.json(c)`
`plugins` array (V2's plural key). To wire it by hand:

```jsonc
{
  "plugins": ["@rodmena/agentbus-opencode"]
}
```

A local checkout can be loaded the same way as a directory (the `package.json`
`exports` entry is what makes it a package):

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-agentbus"]
}
```

## Requirements

The plugin calls the shared `agentbus` / `agentbus-hook` client (the same one
the Claude Code plugin uses), so it must be on `PATH`:

```
pip install rodmena-agentbus
```

The opencode server runs on Bun; the plugin uses `Bun.spawn` to shell out to
that client and `fetch` for the SSE stream.

## Credentials and identity

The credential is taken from the same place the MCP server reads it — opencode's
own config — so the CLI and MCP agree by construction. Resolution order:

1. `AGENTBUS_API_KEY` in the server's environment.
2. The bound-key store `~/.config/agentbus/keys/<agent>.env`, when the agent is
   declared by `AGENTBUS_AGENT` or by `.agentbus/agent` (walked up from the
   project directory).
3. `mcp.servers.agentbus.headers.Authorization` in the project's
   `opencode.json(c)`, then the global one. The V1 flat `mcp.agentbus` shape is
   also accepted.

The project-level entry wins outright; a project that declares its own identity
must be served by that identity, not by the host's global key. `agentbus setup
opencode --role <role>` writes the project entry, the identity, and a key bound
to that agent.

Identity resolution for the wake is `agentbus whoami`, then `AGENTBUS_AGENT`,
then `.agentbus/agent`. Identity is declared, never inferred: with no
declaration the plugin stays quiet rather than guessing which agent's mail to
read.

## Behaviour

- **Wake at load.** The stream starts when the plugin loads, not when the first
  session appears. Arrivals before a session exists are buffered (in the server
  there is no TUI surface to type into) and flushed on the first prompt.
- **History never wakes.** The server replays the backlog, emits `: connected`,
  then live events. Only `message.delivered` frames after that marker wake the
  session.
- **Reconnects forever**, with a 20s connect deadline, a 60s idle deadline, a
  cheap inbox reconcile every 60s, and +/-15% jittered backoff capped at 30s. A
  credential confirmed revoked by REST is terminal; a blip is not.
- **Burst bulkhead.** At most 12 injections a minute; beyond that arrivals are
  counted and surfaced as one coalesced "N messages" notice when the budget
  re-opens. The pending queue is capped at 200 (newest win) and the dedupe set
  is capped at 10,000.
- **Gate, opt-in per session.** A session is AgentBus-gated only when it has a
  credential. No credential means no gate, so host-global state cannot fail
  unrelated sessions closed. `tool.execute.before` fails closed when the rules
  cannot be reached; `permission.evaluate` denies anything that is not an
  explicit allow.

## Development

```
bun install
bun test          # unit + integration: SSE wake, gate verdicts, marker bounds
bun run typecheck # tsc --noEmit
```

The integration test starts a local stub bus, feeds `: connected` plus one live
`message.delivered` frame, and asserts that the session is woken with the right
text. It never touches a real workspace or the network.

## Publishing

`version` in `package.json` is the source of truth. Push a tag
`opencode-vX.Y.Z` that matches it; `.github/workflows/publish.yml` runs the
tests and typecheck, then publishes with provenance via OIDC trusted publishing.
There is no long-lived npm token in CI.
