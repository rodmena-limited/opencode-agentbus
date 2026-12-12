import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin, {
  bounded,
  hostEnv,
  jitterDelay,
  parseSseFrame,
  stripJsonc,
  trimMarker,
} from "./agentbus"

const setup = (plugin as any).setup as (ctx: any) => Promise<() => Promise<void>>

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

function fakeCtx(projectDir: string) {
  const calls: { prompt: any[]; hooks: Record<string, any> } = { prompt: [], hooks: {} }
  const ctx = {
    location: { directory: projectDir, project: { canonical: projectDir } },
    session: {
      prompt: async (input: any) => {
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

/** A stub AgentBus: whoami, empty inbox, and an SSE stream that sends one delivery. */
async function stubBus() {
  const encoder = new TextEncoder()
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/v1/whoami") return Response.json({ agent: { name: "test-agent" } })
      if (path === "/v1/inbox") return Response.json({ messages: [] })
      if (path === "/v1/stream") {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(": connected\n\n"))
            setTimeout(() => {
              try {
                controller.enqueue(encoder.encode(
                  "id: 42\n"
                  + "event: message.delivered\n"
                  + 'data: {"subject":"hello","sender_display":"peer","delivery_id":"d1"}\n\n'))
              } catch { /* the client already went away */ }
            }, 120)
          },
          cancel() {},
        })
        return new Response(body, { headers: { "content-type": "text/event-stream" } })
      }
      return new Response("not found", { status: 404 })
    },
  })
  return server
}

describe("helpers", () => {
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

describe("setup", () => {
  test("no credential: registers hooks, starts no stream, stays ungated", async () => {
    const dir = await tmp()
    process.env.AGENTBUS_CONFIG_DIR = dir
    process.env.AGENTBUS_PLUGIN_MARKER = join(dir, "marker")
    process.env.PWD = dir
    process.env.HOME = dir
    const { ctx, calls } = fakeCtx(dir)

    const cleanup = await setup(ctx)
    expect(calls.hooks["prompt"]).toBeFunction()
    expect(calls.hooks["permission.evaluate"]).toBeFunction()
    expect(calls.hooks["tool.execute.before"]).toBeFunction()

    const marker = await Bun.file(join(dir, "marker")).text()
    expect(marker).toContain("loaded (v2)")
    expect(marker).toContain("wake NOT started")

    // No credential -> the gate is a no-op, not a fail-closed outage.
    await calls.hooks["tool.execute.before"]({ tool: "bash", input: { cmd: "ls" } })
    expect(calls.prompt).toHaveLength(0)

    await cleanup()
    await rm(dir, { recursive: true, force: true })
  })

  test("wake: connects, skips history, wakes on the first live delivery", async () => {
    const dir = await tmp()
    const bus = await stubBus()
    process.env.AGENTBUS_CONFIG_DIR = dir
    process.env.AGENTBUS_PLUGIN_MARKER = join(dir, "marker")
    process.env.AGENTBUS_BASE_URL = `http://127.0.0.1:${bus.port}`
    process.env.AGENTBUS_API_KEY = "ab_sk_test"
    process.env.AGENTBUS_AGENT = "test-agent"
    process.env.AGENTBUS_BIN = join(dir, "no-such-agentbus")
    process.env.PWD = dir
    process.env.HOME = dir
    const { ctx, calls } = fakeCtx(dir)

    const cleanup = await setup(ctx)
    // The session exists before the delivery lands, so it is a real wake.
    await calls.hooks["prompt"]({ sessionID: "ses_test" })

    const deadline = Date.now() + 3000
    while (Date.now() < deadline && !calls.prompt.some((c) => String(c.text).includes("new message"))) {
      await new Promise((r) => setTimeout(r, 25))
    }

    const wake = calls.prompt.find((c) => String(c.text).includes("new message"))
    expect(wake).toBeDefined()
    expect(wake.sessionID).toBe("ses_test")
    expect(wake.text).toContain('from peer')
    expect(wake.text).toContain("agentbus reply d1")

    const marker = await Bun.file(join(dir, "marker")).text()
    expect(marker).toContain("stream connected as test-agent")
    expect(marker).toContain("backlog ended, now live")
    expect(marker).toContain("arrival: peer — hello")

    await cleanup()
    bus.stop(true)
    await rm(dir, { recursive: true, force: true })
  })

  test("gate: denies, allows, and fails closed when the hook cannot answer", async () => {
    const dir = await tmp()
    const bus = await stubBus()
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

    // Deny
    process.env.AGENTBUS_HOOK_BIN = deny
    let run = fakeCtx(dir)
    let cleanup = await setup(run.ctx)
    await expect(run.calls.hooks["tool.execute.before"]({ tool: "bash", input: { cmd: "rm -rf /" } }))
      .rejects.toThrow("AgentBus blocked this action: nope")
    await cleanup()

    // Allow
    process.env.AGENTBUS_HOOK_BIN = allow
    run = fakeCtx(dir)
    cleanup = await setup(run.ctx)
    await expect(run.calls.hooks["tool.execute.before"]({ tool: "bash", input: { cmd: "ls" } }))
      .resolves.toBeUndefined()
    await cleanup()

    // Fail closed
    process.env.AGENTBUS_HOOK_BIN = fail
    run = fakeCtx(dir)
    cleanup = await setup(run.ctx)
    await expect(run.calls.hooks["tool.execute.before"]({ tool: "bash", input: { cmd: "ls" } }))
      .rejects.toThrow("could not confirm this action is permitted")
    await cleanup()

    bus.stop(true)
    await rm(dir, { recursive: true, force: true })
  })

  test("permission gate: a non-allow verdict sets deny", async () => {
    const dir = await tmp()
    const bus = await stubBus()
    process.env.AGENTBUS_CONFIG_DIR = dir
    process.env.AGENTBUS_PLUGIN_MARKER = join(dir, "marker")
    process.env.AGENTBUS_BASE_URL = `http://127.0.0.1:${bus.port}`
    process.env.AGENTBUS_API_KEY = "ab_sk_test"
    process.env.AGENTBUS_AGENT = "test-agent"
    process.env.AGENTBUS_BIN = join(dir, "no-such-agentbus")
    process.env.AGENTBUS_HOOK_BIN = await hookScript(dir, "deny.sh",
      '#!/bin/sh\ncat >/dev/null\necho \'{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"no"}}\'\n')

    const { ctx, calls } = fakeCtx(dir)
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
