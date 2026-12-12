/**
 * AgentBus plugin for opencode — the WAKE (OpenCode V2).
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
 * V2 MIGRATION (0.7.x). OpenCode 2 does not run V1 plugin implementations: a V1
 * plugin default-exports a function returning a hook map, while V2 requires
 * `export default Plugin.define({ id, setup(ctx) })`. This file is that rewrite;
 * the behaviour is ported hook for hook:
 *
 *   V1 `event` (session discovery)  -> ctx.session.hook("prompt") + greeting
 *   V1 `chat.message`               -> ctx.session.hook("prompt")
 *   V1 `permission.ask`             -> ctx.permission.hook("evaluate")
 *   V1 `tool.execute.before`        -> ctx.tool.hook("execute.before")
 *   V1 `dispose`                    -> cleanup returned from setup
 *   V1 `$` Bun shell helper         -> Bun.spawn (the server runs on Bun)
 *   V1 `client.session.promptAsync` -> ctx.session.prompt
 *   V1 `client.tui.*` fallback      -> none in the server; arrivals buffer
 */
import { Plugin } from "@opencode/plugin"

type HookResult = { code: number; stdout: string; stderr: string }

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

export default Plugin.define({
  id: "agentbus",
  async setup(ctx) {
    // Read the knobs at SETUP time, not import time: tests (and a host that
    // changes its config mid-run) must be able to point the plugin elsewhere.
    const HOOK_BIN = process.env.AGENTBUS_HOOK_BIN || "agentbus-hook"
    const CLI_BIN = process.env.AGENTBUS_BIN || "agentbus"
    const HOME = process.env.HOME ?? ""

    // ONE PLACE DECIDES WHERE CONFIG LIVES, AND IT HONOURS AGENTBUS_CONFIG_DIR.
    // With the env var ignored, a probe cannot give the plugin an isolated
    // config, so every test either touches the real credential store or cannot
    // exercise the credential path at all.
    const configDir = process.env.AGENTBUS_CONFIG_DIR || `${HOME}/.config/agentbus`
    const markerPath = process.env.AGENTBUS_PLUGIN_MARKER || `${configDir}/opencode-plugin.marker`

    const projectDir = ctx.location?.directory
      || process.env.PWD
      || process.cwd()

    async function mark(line: string): Promise<void> {
      try {
        const prev = await Bun.file(markerPath).text().catch(() => "")
        await Bun.write(markerPath, trimMarker(prev, line))
      } catch { /* diagnostics only; never break a session for it */ }
    }

    await mark(`loaded (v2) ${new Date().toISOString()} `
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

    // The wake starts at LOAD, not on the first session: an idle opencode has
    // no session yet, and waking only after the human types is the moment a
    // wake is not needed. Arrivals before a session exists are buffered (the
    // V2 server has no TUI surface to type into).
    let currentSession = ""
    const pending: string[] = []

    // NEVER ANNOUNCE THE SAME DELIVERY TWICE. Cheap, and it makes a duplicate
    // stream (a replayed cursor) harmless instead of doubling every wake.
    const announced = new Set<string>()

    // BULKHEAD: at most MAX_INJECTIONS in a rolling window, after which the
    // plugin goes quiet and says so rather than flooding the client.
    const MAX_INJECTIONS = 12
    const WINDOW_MS = 60_000
    let injections: number[] = []
    let mutedUntil = 0
    // Burst suppression must never DROP a wake: count arrivals and emit ONE
    // coalesced "N messages waiting" the moment the budget re-opens.
    let suppressedCount = 0
    // One greeting per PROCESS.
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

    /**
     * Run the shared client. NEVER throws — a messaging plugin that breaks the
     * session it is attached to is worse than one that stays quiet. The ONE
     * exception is the gate, which converts failure into a DENY at its call
     * site, because a gate that cannot reach its rules must not permit.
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
        // Absent or unrunnable binary: non-zero so the gate treats it as
        // undecidable rather than as permission.
        return { code: 127, stdout: "", stderr: String(err) }
      }
    }

    /** Bounded wrapper for a shell-out; the gate and the wake must never hang. */
    function runBounded(
      bin: string, args: string[], stdin?: string, env?: Record<string, string>,
    ): Promise<HookResult> {
      return bounded(`${bin} ${args.join(" ")}`, 5_000, run(bin, args, stdin, env))
    }

    /**
     * The identity a project DECLARES for itself: `.agentbus/agent` at or above
     * the working directory. Parity with the Claude hooks: opencode's server is
     * not launched from the shell that runs them, so AGENTBUS_AGENT is
     * routinely ABSENT here while being present for Claude.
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
     * global config is only a fallback for an unwired directory, and a
     * send-scoped key there is a finding (use read scope for an inherited slot).
     */
    async function resolveKey(): Promise<string> {
      if (process.env.AGENTBUS_API_KEY) return process.env.AGENTBUS_API_KEY

      // Bound-key store — ONLY when the agent is declared. Picking one of
      // several key files would be guessing which agent this session is, and
      // identity is declared, never inferred.
      const named = process.env.AGENTBUS_AGENT || await discoverAgentFromProject()
      if (named) {
        try {
          const text = await Bun.file(`${configDir}/keys/${named}.env`).text()
          const m = text.match(/^\s*(?:export\s+)?AGENTBUS_API_KEY\s*=\s*["']?([^"'\s]+)/m)
          if (m) {
            await mark(`credential from the bound-key store for ${named}`)
            return m[1]
          }
        } catch { /* no key file for this agent — fall through */ }
      }

      try {
        const dirs = [
          projectDir,
          ctx.location?.project?.canonical,
        ].filter((d): d is string => typeof d === "string" && d.length > 0)
        const configs: string[] = []
        for (const d of dirs) configs.push(`${d}/opencode.jsonc`, `${d}/opencode.json`)
        configs.push(
          `${HOME}/.config/opencode/opencode.jsonc`,
          `${HOME}/.config/opencode/opencode.json`,
        )
        for (const cfg of configs) {
          const f = Bun.file(cfg)
          if (!(await f.exists())) continue
          const d = JSON.parse(stripJsonc(await f.text())) as {
            mcp?: Record<string, unknown>
          }
          // V1 kept servers flat under `mcp`; V2 groups them under `mcp.servers`.
          const flat = d.mcp?.agentbus as { headers?: Record<string, string> } | undefined
          const nested = (d.mcp?.servers as Record<string, { headers?: Record<string, string> }> | undefined)?.agentbus
          const auth = flat?.headers?.Authorization ?? nested?.headers?.Authorization ?? ""
          const m = auth.match(/^\s*[Bb]earer\s+(\S+)\s*$/)
          if (m) {
            await mark(`credential from ${cfg}`)
            return m[1]
          }
        }
        return ""
      } catch { return "" }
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

    /** Credentials for every shared-client invocation, empty when unresolved. */
    function hookEnv(): Record<string, string> | undefined {
      if (!sessionKey) return undefined
      const e: Record<string, string> = { AGENTBUS_API_KEY: sessionKey }
      if (agentName) e.AGENTBUS_AGENT = agentName
      return e
    }

    /** Surface text in the session by admitting a prompt. */
    async function tell(sessionID: string, text: string): Promise<boolean> {
      if (!sessionID) {
        await mark("tell: no session id known; buffering")
        return false
      }
      try {
        await ctx.session.prompt({ sessionID, text })
        await mark(`tell: prompt OK (session ${sessionID})`)
        return true
      } catch (e) {
        await mark(`tell: prompt FAILED (session ${sessionID}): ${String(e).slice(0, 300)}`)
        return false
      }
    }

    /** Deliver one arrival. Works with or without a session. */
    async function deliver(text: string, key: string): Promise<void> {
      if (key) {
        if (announced.has(key)) return
        announced.add(key)
        // Cap the dedupe set so a long-lived host does not leak memory.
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
        await tell(
          currentSession,
          `AgentBus: ${n} more messages arrived in the last burst. `
          + "Read them with `agentbus inbox --unread` and act on each.")
      }
      if (currentSession) {
        const ok = await tell(currentSession, text)
        if (!ok) {
          if (pending.length >= 200) pending.shift()
          pending.push(text)
        }
        return
      }
      if (pending.length >= 200) pending.shift()
      pending.push(text)
    }

    async function flushPending(sessionID: string): Promise<void> {
      while (pending.length) await tell(sessionID, pending.shift() as string)
    }

    // Server keepalive is 20s (api/routes_messages.py). Three missed beats
    // before we call the link dead: a healthy quiet stream must never trip this.
    const STREAM_KEEPALIVE_MS = 20_000
    const STREAM_IDLE_DEADLINE_MS = 3 * STREAM_KEEPALIVE_MS
    // The reconcile is a CHEAP inbox check, NOT a periodic reconnect.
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

    /**
     * Read this agent's SSE stream directly and turn each live delivery into a
     * turn. Skipping history is exact: the server replays the backlog, emits a
     * literal `: connected`, then live events. Only after that marker does
     * `message.delivered` wake anyone.
     */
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
      // The CLI `whoami` names the credential's own agent; offline (bus down at
      // startup) it cannot, so the DECLARED identities are the fallback: env,
      // then the project's own `.agentbus/agent`. Identity is declared, never
      // inferred — the watcher must start with the bus down and back off.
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

      // Reconnect forever with backoff. A wake path that gives up after N tries
      // goes quiet exactly like a working one with an empty inbox.
      void (async () => {
        let lastId = ""

        /**
         * Did the server accept mail this stream never pushed us? One inbox GET
         * for a single row after `lastId`. It deliberately does NOT deliver:
         * waking from two code paths is how a message arrives twice.
         */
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

        /**
         * Second opinion before giving up for good: is the credential actually
         * revoked/rejected by REST, or was the stream's 401 a blip? Only
         * 401/403 from whoami counts as a verdict; could-not-tell never stops
         * the wake.
         */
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
          let live = false          // have we passed the `: connected` marker?
          try {
            const headers: Record<string, string> = {
              Authorization: `Bearer ${key}`,
              "X-AgentBus-Agent": agentName,
              Accept: "text/event-stream",
              // Parity with the Python watcher: tell the server this is a wake
              // channel (not a recorder), so reachability counts the subscriber.
              "X-AgentBus-Wake-Capable": "1",
            }
            // A RESUME wants what was missed, so the cursor is sent and
            // everything after it counts as live. Only the FIRST connection of
            // a process discards history.
            if (lastId) { headers["Last-Event-ID"] = lastId; live = true }

            // CONNECT DEADLINE — the idle deadline wraps reader.read(), which
            // never runs if the fetch itself pends. A per-attempt controller is
            // aborted by BOTH a timer (cleared when connect succeeds) and the
            // plugin's dispose signal, so after connect only dispose can end it.
            const conn = new AbortController()
            const onDispose = () => conn.abort()
            ac.signal.addEventListener("abort", onDispose, { once: true })
            const connectTimer = setTimeout(() => conn.abort(), 20_000)
            let res: Response
            try {
              res = await fetch(`${base}/v1/stream`, { headers, signal: conn.signal })
            } finally {
              clearTimeout(connectTimer)
            }
            if (!res.ok || !res.body) {
              ac.signal.removeEventListener("abort", onDispose)
              await mark(`stream connect failed: HTTP ${res.status}`)
              if ((res.status === 401 || res.status === 403) && await keyReallyRevoked()) {
                // A CONFIRMED revoked credential is TERMINAL. Retrying would
                // hammer the bus with a key that will never work.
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
                // Free the socket before the reconnect, or each outage leaks one.
                void reader.cancel().catch(() => {})
              })
              if (done) break

              // Keepalives are the only reliable clock on an idle link.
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
                // ONLY DELIVERIES WAKE. Without this filter every event on the
                // agent's channel — acks, presence, lifecycle — became a wake.
                if (!live || !parsed.data || parsed.event !== "message.delivered") continue
                let m: {
                  subject?: string; sender_display?: string; sender_address?: string
                  delivery_id?: string
                }
                try { m = JSON.parse(parsed.data) } catch { continue }
                const from = m.sender_display || m.sender_address || ""
                const subj = m.subject || "(no subject)"
                await mark(`arrival: ${from || "(sender not in event)"} — ${subj}`)
                // The notice names BOTH verbs: "read it" alone taught agents
                // half the loop — they read peer mail and never answered.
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
          }
          const delay = jitterDelay(backoff)
          backoff = Math.min(backoff * 2, 30_000)
          await new Promise((r) => setTimeout(r, delay))
        }
      })()
    }

    // START LISTENING NOW — not on the first session, not on the first prompt.
    await startWake()

    /**
     * Session hook: learn where to deliver and flush what the stream queued.
     * It must NOT inject the backlog — an injection is itself a prompt, and a
     * loop here once turned one arrival into thousands of messages.
     */
    await ctx.session.hook("prompt", (event) => {
      const sid = event.sessionID
      if (!sid || !sid.startsWith("ses_")) return
      currentSession = sid
      // A credential may have been written after this instance loaded (setup
      // can run mid-session), and config edits do not re-run plugin setup.
      // Retrying on the next prompt is the safe moment to pick it up.
      if (!sessionKey) void startWake()
      if (!seenSessions.has(sid)) {
        seenSessions.add(sid)
        // One greeting per process, deferred so it cannot race admission.
        if (!greeted) {
          greeted = true
          setTimeout(() => {
            void (async () => {
              const res = await runBounded(HOOK_BIN, ["session-start"], undefined, hookEnv())
              const greeting = res.stdout.trim()
              if (greeting && budgetAllows(Date.now())) {
                await tell(sid, greeting.length > 1200
                  ? greeting.slice(0, 1200) + "\n… truncated; run `agentbus inbox --unread` for the rest."
                  : greeting)
              }
            })()
          }, 0)
        }
      }
      setTimeout(() => { void flushPending(sid) }, 0)
    })

    /**
     * THE GATE, verdict form. FAILS CLOSED: anything other than an explicit
     * allow denies. Only a session with its own credential is consulted, so
     * host-global state cannot fail unrelated sessions closed.
     */
    await ctx.permission.hook("evaluate", async (event) => {
      const env = hookEnv()
      if (!env) return
      const payload = JSON.stringify({
        tool_name: event.action,
        tool_input: { action: event.action, resources: event.resources, metadata: event.metadata },
      })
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
      if (!allow) {
        event.effect = "deny"
        event.message = reason || "AgentBus blocked this action"
      }
    })

    /**
     * THE GATE, enforcement form. Fires for EVERY tool call, including the ones
     * the permission hook never sees. Enforces by throwing, because a tool
     * hook's output carries only `args`. Fails closed when the rules cannot be
     * reached.
     */
    await ctx.tool.hook("execute.before", async (event) => {
      const env = hookEnv()
      if (!env) return  // no credential for THIS session: not AgentBus, ungated
      const payload = JSON.stringify({ tool_name: event.tool, tool_input: event.input })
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
        // Unparseable is undecidable, and undecidable denies — UNLESS the
        // client exited 0, which is how it reports "nothing to enforce".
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
    })

    /** SessionEnd equivalent — stop the wake rather than leaving it orphaned. */
    return async () => {
      try { watcher?.kill() } catch { /* already exited is the outcome we wanted */ }
      await mark("disposed")
      await runBounded(HOOK_BIN, ["session-end"], undefined, hookEnv())
    }
  },
})
