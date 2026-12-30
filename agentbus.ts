/**
 * AgentBus plugin for opencode — the WAKE (OpenCode V1 + V2).
 *
 * WHY THIS FILE EXISTS AT ALL, given the MCP server was already configured:
 *
 * MCP is PULL-ONLY. It hands the agent tools to ASK for mail; nothing pushes.
 * With only the MCP server wired, a peer's message lands in the inbox and the
 * session never learns of it. An inbox you must remember to poll is not a wake
 * path.
 *
 * PARITY WITH THE CLAUDE CODE PLUGIN BY SHARING ITS CLIENT, NOT COPYING IT.
 * Protocol, guard rules and provenance wording live in ONE implementation
 * (`agentbus` / `agentbus-hook`), so a fix reaches both harnesses at once. Only
 * the harness-specific part — how a message becomes a turn — lives here.
 *
 * DUAL V1 + V2 EXPORT (0.7.1+). OpenCode 1.x requires `default.server(input)`
 * (a `PluginModule` returning a hook map), while OpenCode 2.x requires
 * `default.id` + `default.setup(ctx)` (`Plugin.define` is the identity
 * function). Both host SDKs are imported as TYPE-ONLY so this package carries
 * zero runtime dependency on `@opencode/plugin` or `@opencode-ai/plugin`:
 *
 *   - OpenCode 1.x loads `default.server(input)` (V1 PluginModule)
 *   - OpenCode 2.x loads `default.setup(ctx)`   (V2 Plugin.define shape)
 *
 * Both adapters share one core engine so security and reliability fixes never
 * diverge across OpenCode majors.
 */
import type {
  Hooks as V1Hooks,
  Plugin as V1Plugin,
  PluginInput as V1PluginInput,
} from "@opencode-ai/plugin"
import type { Plugin as V2Plugin } from "@opencode/plugin"

export type HookResult = { code: number; stdout: string; stderr: string }

/**
 * Bound a shell-out by wall-clock time. An unbounded call can hang the whole
 * plugin — a blackholed network made the load-time whoami pend for the SDK's
 * full retry budget, which BLOCKED opencode's startup. A bounded race returns
 * 127 (undecidable) after `ms`; the orphaned child is left for the OS to reap.
 */
export async function bounded(what: string, ms: number, p: Promise<HookResult>): Promise<HookResult> {
  let t: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<HookResult>((resolve) => {
    t = setTimeout(() => resolve({ code: 127, stdout: "", stderr: `timed out after ${ms}ms (${what})` }), ms)
  })
  const out = await Promise.race([p, timeout])
  if (t) clearTimeout(t)
  return out
}

/**
 * Strip JSONC comments and trailing commas so JSON.parse accepts the file.
 *
 * STRING-AWARE ON PURPOSE. opencode configs are full of URLs and a naive `//`
 * strip would amputate every one of them into `https:`, producing a config that
 * parses cleanly and is silently wrong.
 */
export function stripJsonc(text: string): string {
  let out = ""
  let inStr = false, esc = false, line = false, block = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i], n = text[i + 1]
    if (line) { if (c === "\n") { line = false; out += c } continue }
    if (block) { if (c === "*" && n === "/") { block = false; i++ } continue }
    if (inStr) {
      out += c
      if (esc) esc = false
      else if (c === "\\") esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') { inStr = true; out += c; continue }
    if (c === "/" && n === "/") { line = true; i++; continue }
    if (c === "/" && n === "*") { block = true; i++; continue }
    out += c
  }
  return out.replace(/,(\s*[}\]])/g, "$1")
}

/** process.env as a `Record<string, string>`: a var set to undefined is unset. */
export function hostEnv(
  base: Record<string, string | undefined> = process.env,
  extra?: Record<string, string>,
): Record<string, string> {
  const e: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) if (v !== undefined) e[k] = v
  if (extra) Object.assign(e, extra)
  return e
}

/**
 * Sanitize an agent name before building a key filename inside `<configDir>/keys/`.
 *
 * Parity with `agentbus_client.sealing.bound_env_filename` (REG-8d): a hostile
 * `.agentbus/agent` containing `../operator` must NEVER resolve outside `keys/`
 * into `<configDir>/operator.env`.
 */
export function sanitizeAgentName(name: string): string {
  let slug = name.replace(/[^A-Za-z0-9._-]/g, "_")
  while (slug.includes("..")) slug = slug.replaceAll("..", "_")
  return slug || "_"
}

/** Traversal-safe filename for `<configDir>/keys/<agent>.env`. */
export function boundEnvFilename(name: string): string {
  return `${sanitizeAgentName(name)}.env`
}

/**
 * Append one marker line, keeping the tail bounded: a long-lived host must not
 * grow the marker without limit, and the tail is always the interesting part.
 */
export function trimMarker(prev: string, line: string, maxLines = 500, keep = 400): string {
  const next = prev + line + "\n"
  // Count real lines, not the trailing-empty artefact of the final newline.
  const parts = next.endsWith("\n") ? next.slice(0, -1).split("\n") : next.split("\n")
  if (parts.length > maxLines) return parts.slice(parts.length - keep).join("\n") + "\n"
  return next
}

export type SseFrame = { comment: boolean; id: string; event: string; data: string }

/** Parse one SSE frame (the text before the blank line). */
export function parseSseFrame(frame: string): SseFrame {
  if (frame.startsWith(":")) return { comment: true, id: "", event: "", data: "" }
  let id = "", event = "", data = ""
  for (const line of frame.split("\n")) {
    if (line.startsWith("id:")) id = line.slice(3).trim()
    else if (line.startsWith("event:")) event = line.slice(6).trim()
    else if (line.startsWith("data:")) data += line.slice(5).trim()
  }
  return { comment: false, id, event, data }
}

/**
 * Jittered backoff (+/-15%), same shape as the Python watcher: N plugins on N
 * hosts must never reconnect a shared bus in lockstep after a restart.
 */
export function jitterDelay(backoff: number, random: () => number = Math.random): number {
  return backoff * (0.85 + random() * 0.3)
}

function uniqueDirs(candidates: Array<string | undefined>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const d of candidates) {
    if (typeof d === "string" && d.length > 0 && !seen.has(d)) {
      seen.add(d)
      out.push(d)
    }
  }
  return out
}

type CoreOptions = {
  mode: "v1" | "v2"
  projectDirs: string[]
  sendToSession: (sessionID: string, text: string, mark: (line: string) => Promise<void>) => Promise<boolean>
  sendWithoutSession?: (text: string, mark: (line: string) => Promise<void>) => Promise<boolean>
}

async function createCore(opts: CoreOptions) {
  // Read the knobs at SETUP time, not import time: tests (and a host that
  // changes its config mid-run) must be able to point the plugin elsewhere.
  const HOOK_BIN = process.env.AGENTBUS_HOOK_BIN || "agentbus-hook"
  const CLI_BIN = process.env.AGENTBUS_BIN || "agentbus"
  const HOME = process.env.HOME ?? ""

  // ONE PLACE DECIDES WHERE CONFIG LIVES, AND IT HONOURS AGENTBUS_CONFIG_DIR.
  const configDir = process.env.AGENTBUS_CONFIG_DIR || `${HOME}/.config/agentbus`
  const markerPath = process.env.AGENTBUS_PLUGIN_MARKER || `${configDir}/opencode-plugin.marker`

  const dirs = uniqueDirs([...opts.projectDirs, process.env.PWD, process.cwd()])
  const projectDir = dirs[0] || process.cwd()

  async function mark(line: string): Promise<void> {
    try {
      const prev = await Bun.file(markerPath).text().catch(() => "")
      await Bun.write(markerPath, trimMarker(prev, line))
    } catch { /* diagnostics only; never break a session for it */ }
  }

  await mark(`loaded (${opts.mode}) ${new Date().toISOString()} `
    + `dir=${projectDir} `
    + `env.AGENTBUS_AGENT=${process.env.AGENTBUS_AGENT ?? "<unset>"} `
    + `env.AGENTBUS_API_KEY=${process.env.AGENTBUS_API_KEY ? "<present>" : "<unset>"} `
    + `pid=${process.pid}`)

  const seenSessions = new Set<string>()
  let watcher: { kill: () => void } | undefined
  let starting = false
  let agentName = ""
  // Resolved once at load and reused: the gate, the catch-up hook and the
  // watcher must all act as the SAME agent, or a session enforces one
  // identity's rules while reading another's mail.
  let sessionKey = ""

  let currentSession = ""
  const pending: string[] = []
  const announced = new Set<string>()

  // BULKHEAD: at most MAX_INJECTIONS in a rolling window, after which the
  // plugin goes quiet and says so rather than flooding the client.
  const MAX_INJECTIONS = 12
  const WINDOW_MS = 60_000
  let injections: number[] = []
  let mutedUntil = 0
  let suppressedCount = 0
  let greeted = false

  function budgetAllows(now: number): boolean {
    if (now < mutedUntil) return false
    injections = injections.filter((t) => now - t < WINDOW_MS)
    if (injections.length >= MAX_INJECTIONS) {
      mutedUntil = now + WINDOW_MS
      return false
    }
    injections.push(now)
    return true
  }

  function enqueuePending(text: string): void {
    if (pending.length >= 200) pending.shift()
    pending.push(text)
  }

  /**
   * Run the shared client. NEVER throws — a messaging plugin that breaks the
   * session it is attached to is worse than one that stays quiet.
   */
  async function run(
    bin: string, args: string[], stdin?: string, env?: Record<string, string>,
  ): Promise<HookResult> {
    try {
      const bun = (globalThis as { Bun?: typeof Bun }).Bun
      if (!bun?.spawn) return { code: 127, stdout: "", stderr: "Bun.spawn unavailable" }
      const proc = bun.spawn([bin, ...args], {
        env: hostEnv(process.env, env),
        stdin: stdin === undefined ? "ignore" : "pipe",
        stdout: "pipe",
        stderr: "pipe",
      })
      if (stdin !== undefined && proc.stdin) {
        proc.stdin.write(stdin)
        await proc.stdin.end()
      }
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      return { code: code ?? 0, stdout: stdout ?? "", stderr: stderr ?? "" }
    } catch (err) {
      return { code: 127, stdout: "", stderr: String(err) }
    }
  }

  function runBounded(
    bin: string, args: string[], stdin?: string, env?: Record<string, string>,
  ): Promise<HookResult> {
    return bounded(`${bin} ${args.join(" ")}`, 5_000, run(bin, args, stdin, env))
  }

  /**
   * The identity a project DECLARES for itself: `.agentbus/agent` at or above
   * the project directory. Parity with the Claude hooks.
   */
  async function discoverAgentFromProject(): Promise<string> {
    let d = projectDir
    for (;;) {
      try {
        const p = `${d}/.agentbus/agent`
        if (await Bun.file(p).exists()) {
          const name = (await Bun.file(p).text()).trim()
          if (name) return name
        }
      } catch { /* unreadable — keep walking up, same as the shell hooks */ }
      const i = d.lastIndexOf("/")
      if (i <= 0) return ""
      d = d.slice(0, i)
    }
  }

  /**
   * The credential this session acts with, taken from the SAME place the MCP
   * server reads it: opencode's own config. Project-level wins outright; the
   * global config is only a fallback for an unwired directory.
   */
  async function resolveKey(): Promise<string> {
    if (process.env.AGENTBUS_API_KEY) return process.env.AGENTBUS_API_KEY

    // Bound-key store — ONLY when the agent is declared, and always sanitized
    // against traversal (REG-8d).
    const named = process.env.AGENTBUS_AGENT || await discoverAgentFromProject()
    if (named) {
      try {
        const text = await Bun.file(`${configDir}/keys/${boundEnvFilename(named)}`).text()
        const m = text.match(/^\s*(?:export\s+)?AGENTBUS_API_KEY\s*=\s*["']?([^"'\s]+)/m)
        if (m) {
          await mark(`credential from the bound-key store for ${named}`)
          return m[1]
        }
      } catch { /* no key file for this agent — fall through */ }
    }

    const configs: string[] = []
    for (const d of dirs) configs.push(`${d}/opencode.jsonc`, `${d}/opencode.json`)
    if (HOME) {
      configs.push(
        `${HOME}/.config/opencode/opencode.jsonc`,
        `${HOME}/.config/opencode/opencode.json`,
      )
    }

    for (const cfg of configs) {
      try {
        const f = Bun.file(cfg)
        if (!(await f.exists())) continue
        const d = JSON.parse(stripJsonc(await f.text())) as {
          mcp?: Record<string, unknown>
        }
        // V1 keeps servers flat under `mcp`; V2 groups them under `mcp.servers`.
        const flat = d.mcp?.agentbus as { headers?: Record<string, string> } | undefined
        const nested = (
          d.mcp?.servers as Record<string, { headers?: Record<string, string> }> | undefined
        )?.agentbus
        const auth = flat?.headers?.Authorization ?? nested?.headers?.Authorization ?? ""
        const m = auth.match(/^\s*[Bb]earer\s+(\S+)\s*$/)
        if (m) {
          await mark(`credential from ${cfg}`)
          return m[1]
        }
      } catch (err) {
        // Isolate per-file parse/read failures so one malformed config never
        // blocks later candidates.
        await mark(`config read/parse failed for ${cfg}: ${String(err).slice(0, 160)}`)
      }
    }
    return ""
  }

  /** Ask the credential who it is. NEVER guess, and never fall back blindly. */
  async function resolveAgent(key: string): Promise<string> {
    if (!key) {
      await mark("no credential: no AGENTBUS_API_KEY, and no bearer token in "
        + "mcp.agentbus / mcp.servers.agentbus in opencode.jsonc or opencode.json")
      return ""
    }
    const res = await runBounded(CLI_BIN, ["--json", "whoami"], undefined,
      { AGENTBUS_API_KEY: key })
    if (res.code !== 0) {
      await mark(`whoami failed (exit ${res.code}): ${(res.stdout + res.stderr).trim().slice(0, 200)}`)
      return ""
    }
    try {
      const d = JSON.parse(res.stdout) as {
        agent?: { name?: string }; key?: { bound_agents?: string[] }
      }
      return d.agent?.name || d.key?.bound_agents?.[0] || ""
    } catch {
      await mark(`whoami returned unparseable output: ${res.stdout.slice(0, 200)}`)
      return ""
    }
  }

  function hookEnv(): Record<string, string> | undefined {
    if (!sessionKey) return undefined
    const e: Record<string, string> = { AGENTBUS_API_KEY: sessionKey }
    if (agentName) e.AGENTBUS_AGENT = agentName
    return e
  }

  async function tell(sessionID: string, text: string): Promise<boolean> {
    if (sessionID) {
      return await opts.sendToSession(sessionID, text, mark)
    }
    if (opts.sendWithoutSession) {
      return await opts.sendWithoutSession(text, mark)
    }
    await mark("tell: no session id known; buffering")
    return false
  }

  async function deliverText(text: string): Promise<void> {
    const delivered = await tell(currentSession, text)
    if (!delivered) enqueuePending(text)
  }

  /** Deliver one arrival. Works with or without a session. */
  async function deliver(text: string, key: string): Promise<void> {
    if (key) {
      if (announced.has(key)) return
      announced.add(key)
      if (announced.size > 10_000) announced.clear()
    }
    if (!budgetAllows(Date.now())) {
      suppressedCount += 1
      await mark(`burst-suppressed (${suppressedCount} pending): ${text.slice(0, 80)}`)
      return
    }
    if (suppressedCount > 0) {
      const n = suppressedCount
      suppressedCount = 0
      await mark(`emitting coalesced burst notice (${n} messages)`)
      await deliverText(
        `AgentBus: ${n} more messages arrived in the last burst. `
        + "Read them with `agentbus inbox --unread` and act on each.")
    }
    await deliverText(text)
  }

  async function flushPending(sessionID: string): Promise<void> {
    while (pending.length) {
      const next = pending[0]
      const ok = await tell(sessionID, next)
      if (!ok) break
      pending.shift()
    }
  }

  const STREAM_KEEPALIVE_MS = 20_000
  const STREAM_IDLE_DEADLINE_MS = 3 * STREAM_KEEPALIVE_MS
  const STREAM_RECONCILE_MS = 60_000

  function withIdleDeadline<T>(p: Promise<T>, onExpire: () => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        onExpire()
        reject(new Error(
          `no data for ${STREAM_IDLE_DEADLINE_MS / 1000}s though the server sends a `
          + `keepalive every ${STREAM_KEEPALIVE_MS / 1000}s — treating the link as dead`))
      }, STREAM_IDLE_DEADLINE_MS)
      p.then(
        (v) => { clearTimeout(timer); resolve(v) },
        (e) => { clearTimeout(timer); reject(e) },
      )
    })
  }

  async function startWake(): Promise<void> {
    if (watcher || starting) return
    starting = true
    sessionKey = await resolveKey()
    const key = sessionKey
    if (!key) {
      starting = false
      await mark("wake NOT started: no API key (env, bound-key store, or opencode.json)")
      return
    }
    agentName = (await resolveAgent(key))
      || process.env.AGENTBUS_AGENT
      || await discoverAgentFromProject()
    starting = false
    if (!agentName) {
      await mark("wake NOT started: no identity could be established for this session")
      return
    }

    const base = (process.env.AGENTBUS_BASE_URL || "https://agentbus.rodmena.co.uk")
      .replace(/\/+$/, "")
    const ac = new AbortController()
    watcher = { kill: () => ac.abort() }

    void (async () => {
      let lastId = ""

      async function streamMissedMail(cursor: string): Promise<boolean> {
        try {
          const q = `cursor=${encodeURIComponent(cursor || "0")}&limit=1`
          const r = await fetch(`${base}/v1/inbox?${q}`, {
            headers: { Authorization: `Bearer ${key}`, "X-AgentBus-Agent": agentName },
          })
          if (!r.ok) return false
          const body = await r.json() as { messages?: unknown[] }
          return Array.isArray(body.messages) && body.messages.length > 0
        } catch { return false }
      }

      async function keyReallyRevoked(): Promise<boolean> {
        try {
          const r = await fetch(`${base}/v1/whoami`, {
            headers: { Authorization: `Bearer ${key}`, "X-AgentBus-Agent": agentName },
            signal: AbortSignal.timeout(15_000),
          })
          return r.status === 401 || r.status === 403
        } catch { return false }
      }

      let backoff = 1000
      for (;;) {
        if (ac.signal.aborted) return
        let live = false
        const conn = new AbortController()
        const onDispose = () => conn.abort()
        ac.signal.addEventListener("abort", onDispose, { once: true })
        try {
          const headers: Record<string, string> = {
            Authorization: `Bearer ${key}`,
            "X-AgentBus-Agent": agentName,
            Accept: "text/event-stream",
            "X-AgentBus-Wake-Capable": "1",
          }
          if (lastId) { headers["Last-Event-ID"] = lastId; live = true }

          const connectTimer = setTimeout(() => conn.abort(), 20_000)
          let res: Response
          try {
            res = await fetch(`${base}/v1/stream`, { headers, signal: conn.signal })
          } finally {
            clearTimeout(connectTimer)
          }
          if (!res.ok || !res.body) {
            await mark(`stream connect failed: HTTP ${res.status}`)
            if ((res.status === 401 || res.status === 403) && await keyReallyRevoked()) {
              await mark("stream: credential confirmed REVOKED or REJECTED by REST — "
                + "stopping the wake permanently (re-auth is an operator act)")
              return
            }
            throw new Error(`HTTP ${res.status}`)
          }
          await mark(`stream connected as ${agentName}${lastId ? ` (resume ${lastId})` : " (live only)"}`)
          backoff = 1000

          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buf = ""
          let lastReconcile = Date.now()
          for (;;) {
            const { done, value } = await withIdleDeadline(reader.read(), () => {
              void reader.cancel().catch(() => {})
            })
            if (done) break

            if (Date.now() - lastReconcile >= STREAM_RECONCILE_MS) {
              lastReconcile = Date.now()
              if (await streamMissedMail(lastId)) {
                await mark("stream: reconcile found mail the stream never pushed — "
                  + "reconnecting to replay it")
                void reader.cancel().catch(() => {})
                break
              }
            }

            buf += decoder.decode(value, { stream: true })
            let cut: number
            while ((cut = buf.indexOf("\n\n")) !== -1) {
              const frame = buf.slice(0, cut)
              buf = buf.slice(cut + 2)
              const parsed = parseSseFrame(frame)
              if (parsed.comment) {
                if (frame.includes("connected")) {
                  live = true
                  await mark("stream: backlog ended, now live")
                }
                continue
              }
              if (parsed.id) lastId = parsed.id
              if (parsed.event === "unauthorized") {
                await mark("stream: UNAUTHORIZED — credential revoked; wake path is down")
                return
              }
              if (!live || !parsed.data || parsed.event !== "message.delivered") continue
              let m: {
                subject?: string; sender_display?: string; sender_address?: string
                delivery_id?: string
              }
              try { m = JSON.parse(parsed.data) } catch { continue }
              const from = m.sender_display || m.sender_address || ""
              const subj = m.subject || "(no subject)"
              await mark(`arrival: ${from || "(sender not in event)"} — ${subj}`)
              await deliver(
                `AgentBus: new message${from ? ` from ${from}` : ""} — "${subj}". `
                + `Read it in full with \`agentbus show ${m.delivery_id ?? ""}\`, `
                + `print the complete body, then act on it. `
                + `Reply in-thread with \`agentbus reply ${m.delivery_id ?? "<id>"} -b '...'\`.`,
                m.delivery_id ?? `${from}:${subj}`)
            }
          }
          await mark("stream ended; reconnecting")
        } catch (e) {
          if (ac.signal.aborted) return
          await mark(`stream error: ${String(e).slice(0, 200)}`)
        } finally {
          ac.signal.removeEventListener("abort", onDispose)
        }
        const delay = jitterDelay(backoff)
        backoff = Math.min(backoff * 2, 30_000)
        await new Promise((r) => setTimeout(r, delay))
      }
    })()
  }

  async function greetOnce(sessionID: string): Promise<void> {
    if (greeted) return
    greeted = true
    const res = await runBounded(HOOK_BIN, ["session-start"], undefined, hookEnv())
    const greeting = res.stdout.trim()
    if (greeting && budgetAllows(Date.now())) {
      await tell(sessionID, greeting.length > 1200
        ? greeting.slice(0, 1200) + "\n… truncated; run `agentbus inbox --unread` for the rest."
        : greeting)
    }
  }

  async function evaluatePermission(toolName: string, toolInput: unknown): Promise<{ allow: boolean; reason: string } | null> {
    const env = hookEnv()
    if (!env) return null
    const payload = JSON.stringify({ tool_name: toolName, tool_input: toolInput })
    const res = await runBounded(HOOK_BIN, ["pre-tool-use"], payload, env)
    let allow = false
    let reason = ""
    try {
      const parsed = JSON.parse(res.stdout) as {
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string }
      }
      allow = parsed.hookSpecificOutput?.permissionDecision === "allow"
      reason = parsed.hookSpecificOutput?.permissionDecisionReason ?? ""
    } catch { allow = false }
    return { allow, reason }
  }

  async function evaluateToolBefore(toolName: string, toolInput: unknown): Promise<void> {
    const env = hookEnv()
    if (!env) return
    const payload = JSON.stringify({ tool_name: toolName, tool_input: toolInput })
    const res = await runBounded(HOOK_BIN, ["pre-tool-use"], payload, env)
    let decision = ""
    let reason = ""
    try {
      const parsed = JSON.parse(res.stdout) as {
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string }
      }
      decision = parsed.hookSpecificOutput?.permissionDecision ?? ""
      reason = parsed.hookSpecificOutput?.permissionDecisionReason ?? ""
    } catch {
      if (res.code !== 0) {
        throw new Error(
          "AgentBus could not confirm this action is permitted "
          + `(hook exit ${res.code}). Blocked because approval could not be `
          + "checked, not because it was refused.",
        )
      }
      return
    }
    if (decision === "deny") throw new Error(`AgentBus blocked this action: ${reason}`)
  }

  async function dispose(): Promise<void> {
    try { watcher?.kill() } catch { /* already exited is the outcome we wanted */ }
    await mark("disposed")
    await runBounded(HOOK_BIN, ["session-end"], undefined, hookEnv())
  }

  await startWake()

  return {
    seenSessions,
    get sessionKey() { return sessionKey },
    get currentSession() { return currentSession },
    set currentSession(sid: string) { currentSession = sid },
    get pendingCount() { return pending.length },
    startWake,
    greetOnce,
    flushPending,
    deliver,
    evaluatePermission,
    evaluateToolBefore,
    dispose,
  }
}

/** OpenCode 2.x (V2) entrypoint. */
async function setup(ctx: V2Plugin.Context): Promise<V2Plugin.Cleanup> {
  const core = await createCore({
    mode: "v2",
    projectDirs: uniqueDirs([ctx.location?.directory, ctx.location?.project?.canonical]),
    sendToSession: async (sessionID, text, mark) => {
      try {
        await ctx.session.prompt({ sessionID, text })
        await mark(`tell: prompt OK (session ${sessionID})`)
        return true
      } catch (e) {
        await mark(`tell: prompt FAILED (session ${sessionID}): ${String(e).slice(0, 300)}`)
        return false
      }
    },
  })

  await ctx.session.hook("prompt", (event) => {
    const sid = event.sessionID
    if (!sid || !sid.startsWith("ses_")) return
    core.currentSession = sid
    if (!core.sessionKey) void core.startWake()
    if (!core.seenSessions.has(sid)) {
      core.seenSessions.add(sid)
      setTimeout(() => { void core.greetOnce(sid) }, 0)
    }
    setTimeout(() => { void core.flushPending(sid) }, 0)
  })

  await ctx.permission.hook("evaluate", async (event) => {
    const verdict = await core.evaluatePermission(event.action, {
      action: event.action,
      resources: event.resources,
      metadata: event.metadata,
    })
    if (verdict && !verdict.allow) {
      event.effect = "deny"
      event.message = verdict.reason || "AgentBus blocked this action"
    }
  })

  await ctx.tool.hook("execute.before", async (event) => {
    await core.evaluateToolBefore(event.tool, event.input)
  })

  return async () => {
    await core.dispose()
  }
}

/** OpenCode 1.x (V1) entrypoint. */
export const server: V1Plugin = async (input: V1PluginInput): Promise<V1Hooks> => {
  const { client } = input

  async function sendTui(text: string, mark: (line: string) => Promise<void>): Promise<boolean> {
    try {
      await client.tui.appendPrompt({ body: { text } } as never)
      await mark("tell: appendPrompt OK")
    } catch (e) {
      await mark(`tell: appendPrompt FAILED: ${String(e).slice(0, 300)}`)
      return false
    }
    try {
      await client.tui.submitPrompt({} as never)
      await mark("tell: submitPrompt OK")
      return true
    } catch (e) {
      await mark(`tell: submitPrompt FAILED: ${String(e).slice(0, 300)}`)
      return false
    }
  }

  const core = await createCore({
    mode: "v1",
    projectDirs: uniqueDirs([input.directory, input.worktree]),
    sendToSession: async (sessionID, text, mark) => {
      try {
        await client.session.promptAsync({
          path: { id: sessionID },
          body: { parts: [{ type: "text", text }] },
        } as never)
        await mark(`tell: promptAsync OK (session ${sessionID})`)
        return true
      } catch (e) {
        await mark(`tell: promptAsync FAILED (session ${sessionID}): ${String(e).slice(0, 300)}`)
      }
      return await sendTui(text, mark)
    },
    sendWithoutSession: async (text, mark) => {
      await mark("tell: no session id known, using TUI surfaces")
      return await sendTui(text, mark)
    },
  })

  return {
    event: async ({ event }) => {
      const id = (event as { properties?: { info?: { id?: string } } })
        ?.properties?.info?.id
      if (!id || !id.startsWith("ses_")) return
      if (core.seenSessions.has(id)) return
      core.seenSessions.add(id)
      core.currentSession = id
      if (!core.sessionKey) void core.startWake()
      await core.greetOnce(id)
      await core.flushPending(id)
    },

    "chat.message": async ({ sessionID }) => {
      if (!sessionID) return
      core.currentSession = sessionID
      if (!core.sessionKey) void core.startWake()
      await core.flushPending(sessionID)
    },

    "permission.ask": async (permission, output) => {
      const verdict = await core.evaluatePermission(
        (permission as { type?: string }).type ?? "unknown",
        permission,
      )
      if (verdict && !verdict.allow) output.status = "deny"
    },

    "tool.execute.before": async (info, output) => {
      await core.evaluateToolBefore(info.tool, output)
    },

    dispose: async () => {
      await core.dispose()
    },
  }
}

export default {
  id: "agentbus",
  server,
  setup,
}
