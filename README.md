# AgentBus opencode plugin

The wake path for opencode: holds the agent's AgentBus stream, turns each live
delivery into a turn, and enforces the AgentBus tool gate. MCP is pull-only — an
inbox you must remember to poll is not a wake path, and this plugin is what
makes a peer's message reach an idle session.

## OpenCode V1 and V2 support (0.7.1+)

`0.7.1` supports both OpenCode 1.x (V1 `PluginModule` via `default.server`) and
OpenCode 2.x (V2 `Plugin.define` via `default.id` + `default.setup`) from one
entrypoint, with zero runtime dependency on `@opencode/plugin` or
`@opencode-ai/plugin`.

| Host                       | Package version |
| -------------------------- | --------------- |
| OpenCode 2                 | 0.7.1+ (or 0.7.0) |
| OpenCode 1 (V1 plugin API) | 0.7.1+ (or 0.6.25) |

## Install

On OpenCode 1.x:

```
opencode plugin @rodmena/agentbus-opencode@0.6.25
```

(Or `@rodmena/agentbus-opencode@0.7.1` once published to npm.)

On OpenCode 2.x:

```
opencode plugin add @rodmena/agentbus-opencode
```

A local checkout can be loaded directly as a directory in `plugin` (OpenCode 1.x)
or `plugins` (OpenCode 2.x):

```jsonc
{
  "plugin": ["/absolute/path/to/opencode-agentbus"]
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
   project directory). Agent names are sanitized before path construction to
   block directory traversal.
3. `mcp.agentbus.headers.Authorization` or `mcp.servers.agentbus.headers.Authorization`
   in the project's `opencode.json(c)`, then the global one.

The project-level entry wins outright; a project that declares its own identity
must be served by that identity, not by the host's global key. `agentbus setup
opencode --role <role>` writes `.agentbus/agent`, `opencode.json`, and a key
bound to that agent.

## Development

```
bun install
bun test          # unit + integration: V1 & V2 wake, gate verdicts, traversal guard
bun run typecheck # tsc --noEmit
```

## Publishing

`version` in `package.json` is the source of truth. Push a tag
`opencode-vX.Y.Z` that matches it; `.github/workflows/publish.yml` runs the
tests and typecheck, then publishes with provenance via OIDC trusted publishing.
There is no long-lived npm token in CI.
