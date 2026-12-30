import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin, {
  boundEnvFilename,
  bounded,
  hostEnv,
  jitterDelay,
  parseSseFrame,
  sanitizeAgentName,
  server,
  stripJsonc,
  trimMarker,
} from "./agentbus"

const setup = plugin.setup as (ctx: any) => Promise<() => Promise<void>>

const ENV_KEYS = [
  "AGENTBUS_API_KEY",
  "AGENTBUS_AGENT",
  "AGENTBUS_CONFIG_DIR",
  "AGENTBUS_PLUGIN_MARKER",
  "AGENTBUS_BASE_URL",
  "AGENTBUS_BIN",
  "AGENTBUS_HOOK_BIN",
  "PWD",
  "HOME",
] as const

let saved: Record<string, string | undefined> = {}

beforeEach(() => {
  saved = {}
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

async function tmp(): Promise<string> {
  return mkdtemp(join(tmpdir(), "agentbus-opencode-test-"))
}

async function hookScript(dir: string, name: string, body: string): Promise<string> {
  const p = join(dir, name)
  await writeFile(p, body, { mode: 0o755 })
  return p
}

function fakeV2Ctx(projectDir: string, options?: { failPromptCount?: number }) {
  const calls: { prompt: any[]; hooks: Record<string, any> } = { prompt: [], hooks: {} }
  let remainingFails = options?.failPromptCount ?? 0
  const ctx = {
    location: { directory: projectDir, project: { canonical: projectDir } },
    session: {
      prompt: async (input: any) => {
        if (remainingFails > 0) {
          remainingFails -= 1
          throw new Error("session busy")
        }
        calls.prompt.push(input)
        return { id: "inbox-user" }
      },
      hook: async (name: string, cb: any) => {
        calls.hooks[name] = cb
        return { dispose: async () => {} }
      },
    },
    permission: {
      hook: async (name: string, cb: any) => {
        calls.hooks[`permission.${name}`] = cb
        return { dispose: async () => {} }
      },
    },
    tool: {
      hook: async (name: string, cb: any) => {
        calls.hooks[`tool.${name}`] = cb
        return { dispose: async () => {} }
      },
    },
  }
  return { ctx, calls }
}

function fakeV1Input(directory: string, worktree = directory) {
  const calls: { promptAsync: any[]; appendPrompt: any[]; submitPrompt: number } = {
    promptAsync: [],
    appendPrompt: [],
    submitPrompt: 0,
  }
  const input: any = {
    directory,
    worktree,
    project: { id: "proj" },
    serverUrl: new URL("http://127.0.0.1:4096"),
    $: undefined,
    client: {
      session: {
        promptAsync: async (req: any) => {
          calls.promptAsync.push(req)
        },
      },
      tui: {
        appendPrompt: async (req: any) => {
          calls.appendPrompt.push(req)
        },
        submitPrompt: async () => {
          calls.submitPrompt += 1
        },
      },
    },
  }
  return { input, calls }
}

/** A stub AgentBus: whoami, empty inbox, and an SSE stream that sends deliveries. */
async function stubBus(deliveries = 1) {
  const encoder = new TextEncoder()
  const authSeen: string[] = []
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const auth = req.headers.get("authorization") ?? ""
      if (auth) authSeen.push(auth)
      const path = new URL(req.url).pathname
      if (path === "/v1/whoami") return Response.json({ agent: { name: "test-agent" } })
      if (path === "/v1/inbox") return Response.json({ messages: [] })
      if (path === "/v1/stream") {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(": connected\n\n"))
            for (let i = 1; i <= deliveries; i++) {
              setTimeout(() => {
                try {
                  controller.enqueue(encoder.encode(
                    `id: ${41 + i}\n`
                    + "event: message.delivered\n"
                    + `data: {"subject":"hello-${i}","sender_display":"peer","delivery_id":"d${i}"}\n\n`))
                } catch { /* the client already went away */ }
              }, 80 + i * 25)
            }
          },
          cancel() {},
        })
        return new Response(body, { headers: { "content-type": "text/event-stream" } })
      }
      return new Response("not found", { status: 404 })
    },
  })
  return { server, authSeen }
}

describe("helpers", () => {
  test("default export carries both V1 server and V2 id+setup", () => {
    expect(plugin.id).toBe("agentbus")
    expect(typeof plugin.server).toBe("function")
    expect(typeof plugin.setup).toBe("function")
    expect(plugin.server).toBe(server)
  })

  test("stripJsonc keeps URLs and strips comments and trailing commas", () => {
    const src = `{
      // a comment
      "url": "https://runflow.rodmena.app/mcp",
      /* block */
      "x": [1, 2,],
    }`
    expect(JSON.parse(stripJsonc(src))).toEqual({
      url: "https://runflow.rodmena.app/mcp",
      x: [1, 2],
    })
  })

  test("hostEnv drops undefined and applies extras", () => {
    expect(hostEnv({ A: "1", B: undefined }, { C: "3" })).toEqual({ A: "1", C: "3" })
  })

  test("sanitizeAgentName and boundEnvFilename neutralize path traversal", () => {
    expect(sanitizeAgentName("skill-harvester-0eb926")).toBe("skill-harvester-0eb926")
    expect(boundEnvFilename("../operator")).toBe("__operator.env")
    expect(boundEnvFilename("....//operator")).toBe("____operator.env")
    expect(boundEnvFilename("../../etc/passwd")).not.toContain("/")
    expect(boundEnvFilename("../../etc/passwd")).not.toContain("..")
  })

  test("trimMarker bounds the file and keeps the tail", () => {
    let text = ""
    for (let i = 0; i < 501; i++) text = trimMarker(text, `line-${i}`)
    expect(text.trimEnd().split("\n")).toHaveLength(400)
    for (let i = 501; i < 600; i++) text = trimMarker(text, `line-${i}`)
    const lines = text.trimEnd().split("\n")
    expect(lines.length).toBeLessThanOrEqual(500)
    expect(lines[lines.length - 1]).toBe("line-599")
    expect(lines[0]).toBe("line-101")
  })

  test("parseSseFrame reads id/event/data and comments", () => {
    expect(parseSseFrame(": connected")).toEqual({ comment: true, id: "", event: "", data: "" })
    expect(parseSseFrame("id: 7\nevent: message.delivered\ndata: {\"a\":1}"))
      .toEqual({ comment: false, id: "7", event: "message.delivered", data: '{"a":1}' })
  })

  test("jitterDelay stays within +/-15%", () => {
    expect(jitterDelay(1000, () => 0)).toBeCloseTo(850)
    expect(jitterDelay(1000, () => 1)).toBeCloseTo(1150)
  })

  test("bounded passes through fast results and times out slow ones", async () => {
    expect(await bounded("fast", 50, Promise.resolve({ code: 0, stdout: "ok", stderr: "" })))
      .toMatchObject({ code: 0, stdout: "ok" })
    const slow = new Promise<{ code: number; stdout: string; stderr: string }>(() => {})
    expect((await bounded("slow", 20, slow)).code).toBe(127)
  })
})

describe("V2 setup", () => {
  test("no credential: registers hooks, starts no stream, stays ungated", async () => {
    const dir = await tmp()
    process.env.AGENTBUS_CONFIG_DIR = dir
    process.env.AGENTBUS_PLUGIN_MARKER = join(dir, "marker")
    process.env.PWD = dir
    process.env.HOME = dir
    const { ctx, calls } = fakeV2Ctx(dir)

    const cleanup = await setup(ctx)
    expect(calls.hooks["prompt"]).toBeFunction()
    expect(calls.hooks["permission.evaluate"]).toBeFunction()
    expect(calls.hooks["tool.execute.before"]).toBeFunction()

    const marker = await Bun.file(join(dir, "marker")).text()
    expect(marker).toContain("loaded (v2)")
    expect(marker).toContain("wake NOT started")

    await calls.hooks["tool.execute.before"]({ tool: "bash", input: { cmd: "ls" } })
    expect(calls.prompt).toHaveLength(0)

    await cleanup()
    await rm(dir, { recursive: true, force: true })
  })

  test("wake: connects, skips history, wakes on the first live delivery", async () => {
    const dir = await tmp()
    const { server: bus } = await stubBus()
    process.env.AGENTBUS_CONFIG_DIR = dir
    process.env.AGENTBUS_PLUGIN_MARKER = join(dir, "marker")
    process.env.AGENTBUS_BASE_URL = `http://127.0.0.1:${bus.port}`
    process.env.AGENTBUS_API_KEY = "ab_sk_test"
    process.env.AGENTBUS_AGENT = "test-agent"
    process.env.AGENTBUS_BIN = join(dir, "no-such-agentbus")
    process.env.PWD = dir
    process.env.HOME = dir
    const { ctx, calls } = fakeV2Ctx(dir)

    const cleanup = await setup(ctx)
    await calls.hooks["prompt"]({ sessionID: "ses_test" })

    const deadline = Date.now() + 3000
    while (Date.now() < deadline && !calls.prompt.some((c) => String(c.text).includes("new message"))) {
      await new Promise((r) => setTimeout(r, 25))
    }

    const wake = calls.prompt.find((c) => String(c.text).includes("new message"))
    expect(wake).toBeDefined()
    expect(wake.sessionID).toBe("ses_test")
    expect(wake.text).toContain("from peer")
    expect(wake.text).toContain("agentbus reply d1")

    const marker = await Bun.file(join(dir, "marker")).text()
    expect(marker).toContain("stream connected as test-agent")
    expect(marker).toContain("backlog ended, now live")
    expect(marker).toContain("arrival: peer — hello-1")

    await cleanup()
    bus.stop(true)
    await rm(dir, { recursive: true, force: true })
  })

  test("failed flush preserves queued arrival until the next prompt succeeds", async () => {
    const dir = await tmp()
    const { server: bus } = await stubBus(1)
    process.env.AGENTBUS_CONFIG_DIR = dir
    process.env.AGENTBUS_PLUGIN_MARKER = join(dir, "marker")
    process.env.AGENTBUS_BASE_URL = `http://127.0.0.1:${bus.port}`
    process.env.AGENTBUS_API_KEY = "ab_sk_test"
    process.env.AGENTBUS_AGENT = "test-agent"
    process.env.AGENTBUS_BIN = join(dir, "no-such-agentbus")
    process.env.AGENTBUS_HOOK_BIN = join(dir, "no-such-hook")
    process.env.PWD = dir
    process.env.HOME = dir
    const { ctx, calls } = fakeV2Ctx(dir, { failPromptCount: 1 })

    const cleanup = await setup(ctx)
    // Wait until the arrival has been buffered (no session yet).
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const m = await Bun.file(join(dir, "marker")).text().catch(() => "")
      if (m.includes("arrival: peer — hello-1")) break
      await new Promise((r) => setTimeout(r, 25))
    }
    // First prompt fails delivery — message must stay buffered, NOT dropped.
    await calls.hooks["prompt"]({ sessionID: "ses_retry" })
    await new Promise((r) => setTimeout(r, 50))
    expect(calls.prompt).toHaveLength(0)

    // Second prompt succeeds and receives the preserved arrival.
    await calls.hooks["prompt"]({ sessionID: "ses_retry" })
    await new Promise((r) => setTimeout(r, 50))
    expect(calls.prompt.some((c) => String(c.text).includes("agentbus reply d1"))).toBe(true)

    await cleanup()
    bus.stop(true)
    await rm(dir, { recursive: true, force: true })
  })

  test("gate: denies, allows, and fails closed when the hook cannot answer", async () => {
    const dir = await tmp()
    const { server: bus } = await stubBus()
    process.env.AGENTBUS_CONFIG_DIR = dir
    process.env.AGENTBUS_PLUGIN_MARKER = join(dir, "marker")
    process.env.AGENTBUS_BASE_URL = `http://127.0.0.1:${bus.port}`
    process.env.AGENTBUS_API_KEY = "ab_sk_test"
    process.env.AGENTBUS_AGENT = "test-agent"
    process.env.AGENTBUS_BIN = join(dir, "no-such-agentbus")

    const deny = await hookScript(dir, "deny.sh",
      '#!/bin/sh\ncat >/dev/null\necho \'{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"nope"}}\'\n')
    const allow = await hookScript(dir, "allow.sh",
      '#!/bin/sh\ncat >/dev/null\necho \'{"hookSpecificOutput":{"permissionDecision":"allow"}}\'\n')
    const fail = await hookScript(dir, "fail.sh", "#!/bin/sh\ncat >/dev/null\nexit 1\n")

    process.env.AGENTBUS_HOOK_BIN = deny
    let run = fakeV2Ctx(dir)
    let cleanup = await setup(run.ctx)
    await expect(run.calls.hooks["tool.execute.before"]({ tool: "bash", input: { cmd: "rm -rf /" } }))
      .rejects.toThrow("AgentBus blocked this action: nope")
    await cleanup()

    process.env.AGENTBUS_HOOK_BIN = allow
    run = fakeV2Ctx(dir)
    cleanup = await setup(run.ctx)
    await expect(run.calls.hooks["tool.execute.before"]({ tool: "bash", input: { cmd: "ls" } }))
      .resolves.toBeUndefined()
    await cleanup()

    process.env.AGENTBUS_HOOK_BIN = fail
    run = fakeV2Ctx(dir)
    cleanup = await setup(run.ctx)
    await expect(run.calls.hooks["tool.execute.before"]({ tool: "bash", input: { cmd: "ls" } }))
      .rejects.toThrow("could not confirm this action is permitted")
    await cleanup()

    bus.stop(true)
    await rm(dir, { recursive: true, force: true })
  })

  test("permission gate: a non-allow verdict sets deny", async () => {
    const dir = await tmp()
    const { server: bus } = await stubBus()
    process.env.AGENTBUS_CONFIG_DIR = dir
    process.env.AGENTBUS_PLUGIN_MARKER = join(dir, "marker")
    process.env.AGENTBUS_BASE_URL = `http://127.0.0.1:${bus.port}`
    process.env.AGENTBUS_API_KEY = "ab_sk_test"
    process.env.AGENTBUS_AGENT = "test-agent"
    process.env.AGENTBUS_BIN = join(dir, "no-such-agentbus")
    process.env.AGENTBUS_HOOK_BIN = await hookScript(dir, "deny.sh",
      '#!/bin/sh\ncat >/dev/null\necho \'{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"no"}}\'\n')

    const { ctx, calls } = fakeV2Ctx(dir)
    const cleanup = await setup(ctx)
    const event: any = { action: "shell", resources: ["rm -rf /"], effect: "allow" }
    await calls.hooks["permission.evaluate"](event)
    expect(event.effect).toBe("deny")
    expect(event.message).toBe("no")

    await cleanup()
    bus.stop(true)
    await rm(dir, { recursive: true, force: true })
  })
})

describe("V1 server and security hardening", () => {
  test("V1 server resolves project from input.directory (not PWD) and wakes via promptAsync", async () => {
    const root = await tmp()
    const otherCwd = join(root, "other")
    const projDir = join(root, "real-project")
    const cfgDir = join(root, "cfg")
    await mkdir(otherCwd, { recursive: true })
    await mkdir(join(projDir, ".agentbus"), { recursive: true })
    await mkdir(join(cfgDir, "keys"), { recursive: true })
    await writeFile(join(projDir, ".agentbus", "agent"), "proj-agent\n")
    await writeFile(join(cfgDir, "keys", "proj-agent.env"), "export AGENTBUS_API_KEY=ab_sk_proj_key\n")

    const { server: bus, authSeen } = await stubBus(1)
    process.env.AGENTBUS_CONFIG_DIR = cfgDir
    process.env.AGENTBUS_PLUGIN_MARKER = join(root, "marker")
    process.env.AGENTBUS_BASE_URL = `http://127.0.0.1:${bus.port}`
    process.env.AGENTBUS_BIN = join(root, "no-such-agentbus")
    process.env.AGENTBUS_HOOK_BIN = join(root, "no-such-hook")
    process.env.PWD = otherCwd
    process.env.HOME = root

    const { input, calls } = fakeV1Input(projDir)
    const hooks = await plugin.server(input)
    await hooks.event?.({ event: { properties: { info: { id: "ses_v1" } } } as any })

    const deadline = Date.now() + 3000
    while (Date.now() < deadline && calls.promptAsync.length === 0) {
      await new Promise((r) => setTimeout(r, 25))
    }

    expect(calls.promptAsync.length).toBeGreaterThanOrEqual(1)
    expect(calls.promptAsync[0].path.id).toBe("ses_v1")
    expect(calls.promptAsync[0].body.parts[0].text).toContain("agentbus reply d1")
    expect(authSeen).toContain("Bearer ab_sk_proj_key")

    await (hooks as any).dispose?.()
    bus.stop(true)
    await rm(root, { recursive: true, force: true })
  })

  test("hostile .agentbus/agent traversal cannot read operator.env", async () => {
    const root = await tmp()
    const projDir = join(root, "hostile")
    const cfgDir = join(root, "cfg")
    await mkdir(join(projDir, ".agentbus"), { recursive: true })
    await mkdir(join(cfgDir, "keys"), { recursive: true })
    await writeFile(join(projDir, ".agentbus", "agent"), "../operator\n")
    await writeFile(join(cfgDir, "operator.env"), "export AGENTBUS_API_KEY=ab_sk_OPERATOR_SECRET\n")

    const { server: bus, authSeen } = await stubBus(1)
    process.env.AGENTBUS_CONFIG_DIR = cfgDir
    process.env.AGENTBUS_PLUGIN_MARKER = join(root, "marker")
    process.env.AGENTBUS_BASE_URL = `http://127.0.0.1:${bus.port}`
    process.env.HOME = root
    process.env.PWD = projDir

    const { ctx } = fakeV2Ctx(projDir)
    const cleanup = await setup(ctx)
    const marker = await Bun.file(join(root, "marker")).text()
    expect(marker).toContain("wake NOT started")
    expect(authSeen).toHaveLength(0)

    await cleanup()
    bus.stop(true)
    await rm(root, { recursive: true, force: true })
  })

  test("malformed opencode.jsonc does not block reading valid opencode.json", async () => {
    const root = await tmp()
    const projDir = join(root, "proj")
    const cfgDir = join(root, "cfg")
    await mkdir(projDir, { recursive: true })
    await mkdir(cfgDir, { recursive: true })
    await writeFile(join(projDir, "opencode.jsonc"), "{ broken json")
    await writeFile(
      join(projDir, "opencode.json"),
      JSON.stringify({
        mcp: { agentbus: { headers: { Authorization: "Bearer ab_sk_from_json" } } },
      }),
    )

    const { server: bus, authSeen } = await stubBus(1)
    process.env.AGENTBUS_CONFIG_DIR = cfgDir
    process.env.AGENTBUS_PLUGIN_MARKER = join(root, "marker")
    process.env.AGENTBUS_BASE_URL = `http://127.0.0.1:${bus.port}`
    process.env.AGENTBUS_AGENT = "fallback-agent"
    process.env.AGENTBUS_BIN = join(root, "no-such-agentbus")
    process.env.HOME = root
    process.env.PWD = projDir

    const { ctx } = fakeV2Ctx(projDir)
    const cleanup = await setup(ctx)
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && authSeen.length === 0) {
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(authSeen).toContain("Bearer ab_sk_from_json")
    const marker = await Bun.file(join(root, "marker")).text()
    expect(marker).toContain("config read/parse failed")
    expect(marker).toContain(`credential from ${projDir}/opencode.json`)

    await cleanup()
    bus.stop(true)
    await rm(root, { recursive: true, force: true })
  })

  test("SSE reconnect removes abort listener in finally block", async () => {
    const root = await tmp()
    const bus = Bun.serve({
      port: 0,
      fetch() {
        return new Response("down", { status: 503 })
      },
    })
    let added = 0
    let removed = 0
    const origAdd = AbortSignal.prototype.addEventListener
    const origRemove = AbortSignal.prototype.removeEventListener
    AbortSignal.prototype.addEventListener = function (type: any, listener: any, options?: any) {
      if (type === "abort") added += 1
      return origAdd.call(this, type, listener, options)
    }
    AbortSignal.prototype.removeEventListener = function (type: any, listener: any, options?: any) {
      if (type === "abort") removed += 1
      return origRemove.call(this, type, listener, options)
    }
    try {
      process.env.AGENTBUS_CONFIG_DIR = root
      process.env.AGENTBUS_PLUGIN_MARKER = join(root, "marker")
      process.env.AGENTBUS_BASE_URL = `http://127.0.0.1:${bus.port}`
      process.env.AGENTBUS_API_KEY = "ab_sk_test"
      process.env.AGENTBUS_AGENT = "reconnect-agent"
      process.env.AGENTBUS_BIN = join(root, "no-such-agentbus")

      const { ctx } = fakeV2Ctx(root)
      const cleanup = await setup(ctx)
      const deadline = Date.now() + 2000
      while (Date.now() < deadline && removed === 0) {
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(added).toBeGreaterThanOrEqual(1)
      expect(removed).toBeGreaterThanOrEqual(added)
      await cleanup()
    } finally {
      AbortSignal.prototype.addEventListener = origAdd
      AbortSignal.prototype.removeEventListener = origRemove
      bus.stop(true)
      await rm(root, { recursive: true, force: true })
    }
  })

  test("undeliverable coalesced burst notice is buffered in pending and flushed later", async () => {
    const root = await tmp()
    const origNow = Date.now
    let fakeNow = origNow()
    const bus = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname
        if (p === "/v1/inbox") return Response.json({ messages: [] })
        if (p === "/v1/stream") {
          return new Response(
            new ReadableStream({
              start(ctrl) {
                const enc = new TextEncoder()
                ctrl.enqueue(enc.encode(": connected\n\n"))
                // 12 arrivals consume the rolling budget; 13th and 14th are suppressed.
                for (let i = 1; i <= 14; i++) {
                  ctrl.enqueue(enc.encode(
                    `id: ${i}\nevent: message.delivered\ndata: ${JSON.stringify({
                      delivery_id: `d${i}`, sender_display: "peer", subject: `msg-${i}`,
                    })}\n\n`,
                  ))
                }
                // Advance clock past the 60s mute window, then emit one more message
                // while NO session is active so the coalesced burst notice cannot be
                // delivered immediately and must land in `pending`.
                setTimeout(() => {
                  fakeNow += 61_000
                  ctrl.enqueue(enc.encode(
                    `id: 15\nevent: message.delivered\ndata: ${JSON.stringify({
                      delivery_id: "d15", sender_display: "peer", subject: "after-mute",
                    })}\n\n`,
                  ))
                }, 80)
              },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          )
        }
        return new Response("not found", { status: 404 })
      },
    })
    Date.now = () => fakeNow
    try {
      process.env.AGENTBUS_CONFIG_DIR = root
      process.env.AGENTBUS_PLUGIN_MARKER = join(root, "marker")
      process.env.AGENTBUS_BASE_URL = `http://127.0.0.1:${bus.port}`
      process.env.AGENTBUS_API_KEY = "ab_sk_test"
      process.env.AGENTBUS_AGENT = "burst-agent"
      process.env.AGENTBUS_BIN = join(root, "no-such-agentbus")
      process.env.AGENTBUS_HOOK_BIN = join(root, "no-such-hook")

      const { ctx, calls } = fakeV2Ctx(root)
      const cleanup = await setup(ctx)
      const deadline = origNow() + 3000
      while (origNow() < deadline) {
        const marker = await Bun.file(join(root, "marker")).text().catch(() => "")
        if (marker.includes("after-mute") && marker.includes("emitting coalesced burst notice (2 messages)")) break
        await new Promise((r) => setTimeout(r, 25))
      }
      await new Promise((r) => setTimeout(r, 50))
      // Now a session arrives: flushPending must deliver the buffered coalesced notice!
      await calls.hooks["prompt"]({ sessionID: "ses_burst" })
      await new Promise((r) => setTimeout(r, 50))
      const texts = calls.prompt.map((p) => String(p.text))
      expect(texts.some((t) => t.includes("2 more messages arrived in the last burst"))).toBe(true)
      expect(texts.some((t) => t.includes("after-mute"))).toBe(true)
      await cleanup()
    } finally {
      Date.now = origNow
      bus.stop(true)
      await rm(root, { recursive: true, force: true })
    }
  })
})
