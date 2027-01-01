import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Stream } from "effect"
import {
  AgyNotFoundError,
  FALLBACK_MODELS,
  buildAgySpawnEnv,
  buildAgySpawnOptions,
  buildModelCatalog,
  discoverAcpModels,
  hasLiveModelCatalog,
  resolveAcpAuthMethod,
  resolveAgyBinary,
  type AcpDiscoveredModel,
  type AcpMcpServerHttp,
  type AcpSessionUpdate,
} from "../src/acp-client.js"
import {
  ACP_PROVIDER_ID,
  API_ERROR_ABORT_PATTERN,
  HANDOFF_HEADER,
  UNSAFE_INTERNAL_SIGNATURE,
  buildAcpSystemAppend,
  buildHandoff,
  buildThinAcpPromptBlocks,
  hasUnseenNonAcpAssistantHistory,
  outputSince,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
  stripUnsafeInternalLines,
} from "../src/history-sanitizer.js"
import plugin from "../src/index.js"
import { McpRelayServer } from "../src/mcp-relay.js"
import { elicitationToQuestions, parseQuestionToolAnswers } from "../src/question-bridge.js"
import { agyStore, checkpointStep } from "./agy-store.js"
import {
  SessionBridgeManager,
  quotaBucketForModel,
  resetSharedCatalogForTests,
} from "../src/session-bridge.js"

const bridgeEnv = [
  "ANTIGRAVITY_ACP_NATIVE_TOOLS",
  "ANTIGRAVITY_ACP_DEBUG_TOOLS",
  "ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE",
  "ANTIGRAVITY_ACP_PREAMBLE",
] as const
let previousBridgeEnv: (string | undefined)[]
beforeEach(() => {
  previousBridgeEnv = bridgeEnv.map((key) => process.env[key])
  for (const key of bridgeEnv) delete process.env[key]
  process.env.ANTIGRAVITY_ACP_PREAMBLE = "off"
})
afterEach(() => {
  for (const [index, key] of bridgeEnv.entries()) {
    const value = previousBridgeEnv[index]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function makeMockCtx(initialStorage?: Record<string, unknown>) {
  const store = new Map<string, unknown>(Object.entries(initialStorage ?? {}))
  return {
    location: { directory: "/tmp/acp-test-dir" },
    storage: {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => Effect.sync(() => void store.delete(k)),
    },
    session: {
      get: () => Effect.succeed({ location: { directory: "/tmp/acp-test-dir" } }),
      update: () => Effect.void,
    },
    permission: {
      assert: () => Effect.void,
    },
  } as any
}

async function readAllParts(stream: ReadableStream<any>) {
  const reader = stream.getReader()
  const parts: any[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition")
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe("resolveAgyBinary & missing binary handling", () => {
  test("respects AGY_BIN env override", () => {
    expect(resolveAgyBinary({ AGY_BIN: " /custom/path/agy " })).toBe("/custom/path/agy")
  })

  test("finds executable agy on PATH when present", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bin-test-"))
    try {
      const fakeBin = path.join(tmpDir, process.platform === "win32" ? "agy.exe" : "agy")
      fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n")
      fs.chmodSync(fakeBin, 0o755)
      expect(resolveAgyBinary({ PATH: tmpDir })).toBe(fakeBin)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("discoverAcpModels throws AgyNotFoundError on missing binary", async () => {
    await expect(
      discoverAcpModels("/tmp", { binaryPath: "/nonexistent/path/agy-missing-bin" }),
    ).rejects.toBeInstanceOf(AgyNotFoundError)
  })
})

describe("buildAgySpawnOptions", () => {
  test("hides the Windows console window and keeps stdio piped", () => {
    const opts = buildAgySpawnOptions({ cwd: "/tmp/acp-test-dir" }, "win32")
    expect(opts.windowsHide).toBe(true)
    expect(opts.detached).toBe(false)
    expect(opts.stdio).toEqual(["pipe", "pipe", "pipe"])
  })

  test("keeps detached on non-Windows platforms", () => {
    const opts = buildAgySpawnOptions({ cwd: "/tmp/acp-test-dir" }, "linux")
    expect(opts.windowsHide).toBe(true)
    expect(opts.detached).toBe(true)
  })

  test("tells agy when to compact", () => {
    const opts = buildAgySpawnOptions({ cwd: "/tmp/acp-test-dir", autoCompact: "400K" })
    expect(opts.env?.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("400K")
  })
})

describe("McpRelayServer", () => {
  test("supports start -> stop -> start, concurrent stop, auth, and tool scrubbing", async () => {
    const relay = new McpRelayServer({
      getTools: () => [
        {
          name: "mcp_oc_execute",
          description: "Run JS code.\ntools.opencode.session_move({})\nSafe tool line.",
          inputSchema: { type: "object", properties: { code: { type: "string" } } },
        },
      ],
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    })

    expect(() => relay.urlForSession("s1")).toThrow(/McpRelayServer has not started/)

    await relay.start()
    const url1 = relay.urlForSession("s1")
    expect(url1).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/s1$/)

    const unauth = await fetch(url1, { method: "POST", body: "{}" })
    expect(unauth.status).toBe(401)

    const listRes = await fetch(url1, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${relay.token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as any
    const desc = listJson.result.tools[0].description as string
    expect(UNSAFE_INTERNAL_SIGNATURE.test(desc)).toBe(false)
    expect(desc).toContain("Safe tool line.")

    await relay.stop()
    expect(() => relay.urlForSession("s1")).toThrow(/McpRelayServer has not started/)

    await relay.start()
    const url2 = relay.urlForSession("s1")
    expect(url2).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/s1$/)
    await relay.stop()

    const startP = relay.start()
    const stopP = relay.stop()
    await Promise.allSettled([startP, stopP])
    expect(() => relay.urlForSession("s1")).toThrow(/McpRelayServer has not started/)
  })
})

describe("SessionBridgeManager native ACP tool results", () => {
  test("refuses agy's own command tool in every shape, even where OpenCode's rules allow it", async () => {
    const options = [
      { optionId: "allow", kind: "allow_once" },
      { optionId: "deny", kind: "reject_once" },
    ]
    const toolCalls = [
      { name: "read_file", kind: "read", rawInput: { AbsolutePath: "/repo/a.ts" } },
      { name: "diagnostic_tool", rawInput: { CommandLine: "pwd" } },
      { name: "diagnostic_tool", kind: "execute", rawInput: {} },
      { name: "run_command", rawInput: { command: "pwd" } },
    ]
    const outcomes: unknown[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: ({ onPermissionRequest }) => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-refuse" }),
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        dispose: async () => {},
        prompt: async (sessionId: string) => {
          for (const toolCall of toolCalls) outcomes.push(await onPermissionRequest?.({ sessionId, toolCall, options }))
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    try {
      await readAllParts((await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Run pwd" }] }],
        headers: { "x-opencode-session-id": "refuse", "x-opencode-request-kind": "primary" },
      } as any)).stream)
      expect(outcomes.map((outcome: any) => outcome.optionId)).toEqual(["allow", "deny", "deny", "deny"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("dispatches generic oc MCP calls and returns the OpenCode result to ACP", async () => {
    const args = { code: "return 2;" }
    const rawInput = { ServerName: "oc", ToolName: "execute", Arguments: args }
    let server!: AcpMcpServerHttp
    let result: unknown
    const ctx = makeMockCtx()
    ctx.permission.assert = () => Effect.fail(new Error("Native tool denied"))
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
      createProc: ({ onUpdate, onPermissionRequest }) => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async ({ mcpServers }: { mcpServers: AcpMcpServerHttp[] }) => {
          server = mcpServers[0]
          return { sessionId: "acp-generic-relay" }
        },
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        dispose: async () => {},
        prompt: async (sessionId: string) => {
          const options = [
            { optionId: "allow", kind: "allow_once" },
            { optionId: "deny", kind: "reject_once" },
          ]
          const permission = await onPermissionRequest?.({
            sessionId, toolCall: { name: "call_mcp_tool", rawInput }, options,
          })
          expect(permission).toEqual({ outcome: "selected", optionId: "allow" })
          const otherPermission = await onPermissionRequest?.({
            sessionId, toolCall: { name: "call_mcp_tool", rawInput: { ...rawInput, ServerName: "other" } }, options,
          })
          expect(otherPermission).toEqual({ outcome: "selected", optionId: "deny" })
          onUpdate?.(sessionId, {
            sessionUpdate: "tool_call", toolCallId: "generic-relay", name: "call_mcp_tool",
            status: "in_progress", rawInput,
          })
          const response = await fetch(server.url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...Object.fromEntries((server.headers ?? []).map(({ name, value }) => [name, value])),
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: args } }),
            signal: AbortSignal.timeout(2_000),
          })
          result = (await response.json() as any).result
          onUpdate?.(sessionId, {
            sessionUpdate: "tool_call_update", toolCallId: "generic-relay", status: "completed",
          })
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": "generic-relay", "x-opencode-request-kind": "primary" }
    const user = { role: "user", content: [{ type: "text", text: "Run execute" }] }
    bridge.updateContextSnapshot("generic-relay", {
      systemText: "", agent: "build",
      tools: { execute: { description: "Run code", input: { type: "object", properties: { code: { type: "string" } } } } },
    })
    try {
      const first = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
      const calls = first.filter((part) => part.type === "tool-call")
      expect(calls.map((call) => [call.toolName, call.providerExecuted, JSON.parse(call.input)])).toEqual([
        ["execute", false, args],
      ])
      expect(first.at(-1)?.finishReason?.unified).toBe("tool-calls")
      const next = await readAllParts((await lm.doStream({
        prompt: [user, { role: "tool", content: [{ type: "tool-result", toolCallId: calls[0].toolCallId,
          toolName: "execute", output: { type: "text", value: "2" } }] }], headers,
      } as any)).stream)
      expect(result).toEqual({ content: [{ type: "text", text: "2" }], isError: false })
      expect(next.filter((part) => part.type === "tool-call" || part.type === "tool-result")).toEqual([])
      expect(next.at(-1)?.finishReason?.unified).toBe("stop")
    } finally {
      await bridge.disposeAll()
    }
  })

  test.each([0, 1, 2])("rejects late and %i queued relay calls after ACP settles while preserving dispatched results", async (count) => {
    let settle!: (value: any) => void
    const prompt = new Promise<any>((resolve) => { settle = resolve })
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => ({
        isClosed: false, initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-relay" }), setModel: async () => {},
        setMode: async () => {}, notifyCancel: () => {}, dispose: async () => {},
        prompt: () => prompt,
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": "relay-test", "x-opencode-request-kind": "primary" }
    const user = { role: "user", content: [{ type: "text", text: "Run tools" }] }
    const firstStream = (await lm.doStream({ prompt: [user], headers } as any)).stream
    const session = (bridge as any).sessions.get("relay-test")
    const turn = session.activeTurn
    const first = (bridge as any).handleIncomingMcpCall("relay-test", "execute", {}, new AbortController().signal)
    ;(bridge as any).tryFlushToolCalls(session, turn)
    const firstParts = await readAllParts(firstStream)
    const call = firstParts.find((p) => p.type === "tool-call")
    const abort = new AbortController()
    const queuedResults: any[] = []
    const queued = Array.from({ length: count }, () =>
      (bridge as any).handleIncomingMcpCall("relay-test", "execute", {}, abort.signal)
        .then((result: any) => { queuedResults.push(result) }),
    )
    settle({ stopReason: "end_turn" })
    await prompt
    await Promise.resolve()
    await Promise.resolve()
    let lateResult: any
    const late = (bridge as any).handleIncomingMcpCall("relay-test", "execute", {}, new AbortController().signal)
      .then((result: any) => { lateResult = result })
    await Promise.resolve()
    await Promise.resolve()
    try {
      expect(queuedResults.map((result) => result.isError)).toEqual(Array(count).fill(true))
      expect(lateResult?.isError).toBe(true)
      expect(turn.pendingMcpCalls.size).toBe(1)
      abort.abort()
      await Promise.all(queued)
      await late
      const next = await readAllParts((await lm.doStream({
        prompt: [user, { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId,
          toolName: "execute", output: { type: "text", value: "actual result" } }] }], headers,
      } as any)).stream)
      expect(await first).toEqual({ content: [{ type: "text", text: "actual result" }], isError: false })
      expect(next.filter((p) => p.type === "tool-call")).toHaveLength(0)
      expect(next.at(-1)?.finishReason?.unified).toBe("stop")
    } finally {
      await bridge.disposeAll()
    }
  })

  async function streamToolUpdates(updates: readonly AcpSessionUpdate[]) {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: ({ onUpdate }) => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-native-tools" }),
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        dispose: async () => {},
        prompt: async (sessionId: string) => {
          for (const update of updates) onUpdate?.(sessionId, update)
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Check the tool result" }] }],
        headers: { "x-opencode-session-id": "ses-native-tools", "x-opencode-request-kind": "primary" },
      })
      return await readAllParts(stream)
    } finally {
      await bridge.disposeAll()
    }
  }

  test("keeps the announced tool name on terminal updates with an omitted or changed name", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "read", name: "read_file", status: "pending", rawInput: { Path: "/repo/a" } },
      { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "in_progress", title: "Print directory", rawInput: { CommandLine: "pwd", WaitMsBeforeAsync: 1000 } },
      { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed", rawOutput: "file text" },
      { sessionUpdate: "tool_call_update", toolCallId: "run", name: "read_file", status: "failed", rawOutput: "command failed" },
    ])

    const calls = parts.filter((p) => p.type === "tool-call")
    expect(calls.map((p) => [p.toolCallId, p.toolName, JSON.parse(p.input), p.providerExecuted])).toEqual([
      ["read", "read", { path: "/repo/a" }, true],
      ["run", "shell", { command: "pwd" }, true],
    ])
    expect(calls.every((p) => p.providerMetadata?.["antigravity-acp"]?.acp === true)).toBe(true)
    expect(parts.filter((p) => p.type === "tool-input-start").every(
      (p) => p.providerMetadata?.["antigravity-acp"]?.acp === true,
    )).toBe(true)
    const results = parts.filter((p) => p.type === "tool-result")
    expect(results.map((p) => [p.toolCallId, p.toolName, p.result, p.isError])).toEqual([
      ["read", "read", "file text", false],
      ["run", "shell", "command failed", true],
    ])
  })

  test("does not emit mapped native parts for relayed MCP updates", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "relay", name: "mcp_oc_execute", kind: "execute" },
      { sessionUpdate: "tool_call_update", toolCallId: "relay", name: "run_command", status: "completed" },
    ])
    expect(parts.filter((p) => ["tool-input-start", "tool-call", "tool-result"].includes(p.type))).toEqual([])
  })

  test("a new turn sends every user message agy has not received", async () => {
    const prompts: unknown[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-unseen" }),
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        dispose: async () => {},
        prompt: async (_sessionId: string, blocks: unknown) => {
          prompts.push(blocks)
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": "unseen", "x-opencode-request-kind": "primary" }
    const text = (value: string) => ({ type: "text", text: value })
    const user = (value: string) => ({ role: "user", content: [text(value)] })
    const reply = {
      role: "assistant",
      content: [{ ...text("started"), providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }],
    }
    try {
      await readAllParts((await lm.doStream({ prompt: [user("start two subagents")], headers } as any)).stream)
      await readAllParts((await lm.doStream({
        prompt: [user("start two subagents"), reply, user("report A"), user("report B")], headers,
      } as any)).stream)
      expect(prompts).toEqual([[text("start two subagents")], [text("report A"), text("report B")]])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("agy closes after an idle stretch but not during a long turn, and the next message resumes the conversation", async () => {
    const ops: string[] = []
    let end!: () => void
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      idleCloseMs: 50,
      createProc: () => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => (ops.push("new"), { sessionId: "acp-idle" }),
        resumeSession: async ({ sessionId }: { sessionId: string }) => (ops.push(`resume ${sessionId}`), { sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        dispose: async () => {
          ops.push("closing")
          await Bun.sleep(20)
          ops.push("closed")
        },
        prompt: (_: string, blocks: any[]) => {
          ops.push(blocks.map((block) => block.text).join())
          return new Promise((resolve) => { end = () => resolve({ stopReason: "end_turn" }) })
        },
      } as any),
    })
    const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
    const reply = { role: "assistant", content: [{ type: "text", text: "ok", providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }] }
    const turn = async (...prompt: unknown[]) => readAllParts((await bridge.createLanguageModel("gemini-4-neon").doStream({
      prompt, headers: { "x-opencode-session-id": "idle", "x-opencode-request-kind": "primary" },
    } as any)).stream)
    try {
      const first = turn(user("run the experiment"))
      await Bun.sleep(150)
      expect(ops).toEqual(["new", "run the experiment"])
      end()
      await first
      await waitFor(() => ops.includes("closing"))
      const second = turn(user("run the experiment"), reply, user("it finished"))
      await waitFor(() => ops.includes("it finished"))
      end()
      await second
      expect(ops).toEqual(["new", "run the experiment", "closing", "closed", "resume acp-idle", "it finished"])
    } finally {
      await bridge.disposeAll()
    }
  })

  // agy works on its own tools until the test ends its prompt.
  async function workingTurn(sessionID: string) {
    const prompts: string[] = []
    let ended: ((result: unknown) => void) | undefined
    let update!: (update: Record<string, unknown>) => void
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: ({ onUpdate }) => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-work" }),
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => prompts.push("cancel"),
        dispose: async () => {},
        prompt: (sessionId: string, blocks: any[]) => {
          prompts.push(blocks.at(-1).text)
          update = (value) => onUpdate?.(sessionId, value as any)
          ended?.({ stopReason: "end_turn" })
          return new Promise((resolve) => { ended = resolve })
        },
      } as any),
    })
    const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
    const step = async (...prompt: unknown[]) => readAllParts((await bridge.createLanguageModel("gemini-4-neon").doStream({
      prompt, headers: { "x-opencode-session-id": sessionID, "x-opencode-request-kind": "primary" },
    } as any)).stream)
    const first = step(user("read them all"))
    while (prompts.length === 0) await Bun.sleep(1)
    const read = (id: string, status: string) =>
      update({ sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update", toolCallId: id, name: "read_file", kind: "read", status, rawInput: { Path: `/repo/${id}` } })
    const say = (text: string) => update({ sessionUpdate: "agent_message_chunk", messageId: `step-${text}`, content: { type: "text", text } })
    const think = (text: string) => update({ sessionUpdate: "agent_thought_chunk", messageId: `step-${text}`, content: { type: "text", text } })
    return { bridge, prompts, first, step, user, read, say, think, count: () => update({ sessionUpdate: "usage_update", used: 100 }), end: () => ended!({ stopReason: "end_turn" }) }
  }

  test("a message sent while agy runs its own tools reaches it once the running tool ends", async () => {
    const w = await workingTurn("waiting")
    try {
      w.read("a", "in_progress")
      w.bridge.noteWaitingInput("waiting", "msg_1", "steer")
      w.read("a", "completed")
      expect((await w.first).at(-1)?.finishReason?.unified).toBe("tool-calls")
      w.bridge.noteWaitingInput("waiting", "msg_1")
      const next = w.step(w.user("read them all"), w.user("stop reading"))
      while (w.prompts.length < 2) await Bun.sleep(1)
      w.say("stopped")
      w.count()
      w.end()
      expect((await next).filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["stopped"])
      expect(w.prompts).toEqual(["read them all", "stop reading"])
    } finally {
      await w.bridge.disposeAll()
    }
  })

  test("a turn whose waiting message was withdrawn goes on to its answer", async () => {
    const w = await workingTurn("withdrawn")
    try {
      w.read("a", "in_progress")
      w.read("a", "completed")
      expect(w.bridge.hasUnattendedTurn("withdrawn")).toBeFalse()
      w.bridge.noteWaitingInput("withdrawn", "msg_1", "steer")
      await w.first
      expect(w.bridge.hasUnattendedTurn("withdrawn")).toBeTrue()
      w.say("all read")
      w.count()
      w.end()
      await Bun.sleep(1)
      expect(w.bridge.hasUnattendedTurn("withdrawn")).toBeTrue()
      const next = await w.step(w.user("read them all"))
      expect(next.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["all read"])
    } finally {
      await w.bridge.disposeAll()
    }
  })

  test("a message sent after a finished reply gets in while agy holds the turn open", async () => {
    const w = await workingTurn("held")
    try {
      w.say("started")
      w.bridge.noteWaitingInput("held", "msg_queued", "queue")
      w.count()
      w.bridge.noteWaitingInput("held", "msg_1", "steer")
      expect((await w.first).at(-1)?.finishReason?.unified).toBe("tool-calls")
    } finally {
      await w.bridge.disposeAll()
    }
  })

  test("a message sent while agy only thinks waits for text, so no step ends empty", async () => {
    const w = await workingTurn("thinking")
    try {
      w.think("Planning.")
      w.bridge.noteWaitingInput("thinking", "msg_1", "steer")
      w.count()
      w.say("started")
      w.count()
      const step = await w.first
      expect(step.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["started"])
      expect(step.at(-1)?.finishReason?.unified).toBe("tool-calls")
    } finally {
      await w.bridge.disposeAll()
    }
  })

  test("a failure between two steps is reported by the next one, without another prompt", async () => {
    const w = await workingTurn("between")
    try {
      w.read("a", "in_progress")
      w.read("a", "completed")
      w.bridge.noteWaitingInput("between", "msg_1", "steer")
      await w.first
      w.say("\u26a0 Service Unavailable")
      w.end()
      await Bun.sleep(1)
      const next = await w.step(w.user("read them all"), w.user("stop reading"))
      expect(next.at(-1)?.error?.message).toBe("\u26a0 Service Unavailable")
      expect(w.prompts).toEqual(["read them all"])
    } finally {
      await w.bridge.disposeAll()
    }
  })

  test("agy's own error message fails the turn; a reply that quotes one does not", async () => {
    const quota = "\u26a0 Individual quota reached. RESOURCE_EXHAUSTED (code 429)"
    const quoting = await workingTurn("quoting")
    quoting.say(quota)
    quoting.count()
    quoting.end()
    const failing = await workingTurn("failing")
    failing.say(quota)
    failing.end()
    try {
      expect((await quoting.first).at(-1)?.finishReason?.unified).toBe("stop")
      expect(quoting.bridge.cooldownForModel("gemini-4-neon")).toBeUndefined()
      expect((await failing.first).at(-1)?.error?.message).toBe(quota)
      expect(failing.bridge.cooldownForModel("gemini-4-neon")).toBeDefined()
    } finally {
      await quoting.bridge.disposeAll()
      await failing.bridge.disposeAll()
    }
  })

  test("input delivered with a tool result steers the running turn", async () => {
    const args = { agent: "general", prompt: "work" }
    const rawInput = { ServerName: "oc", ToolName: "subagent", Arguments: args }
    const prompts: unknown[] = []
    let server!: AcpMcpServerHttp
    let endFirstPrompt!: () => void
    const firstPromptEnded = new Promise<void>((resolve) => { endFirstPrompt = resolve })
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: ({ onUpdate }) => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async ({ mcpServers }: { mcpServers: AcpMcpServerHttp[] }) => {
          server = mcpServers[0]
          return { sessionId: "acp-steer" }
        },
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        dispose: async () => {},
        prompt: async (sessionId: string, blocks: unknown) => {
          prompts.push(blocks)
          if (prompts.length === 2) {
            // agy ends the prompt a steer replaces at once and answers under the new one.
            endFirstPrompt()
            await new Promise((resolve) => setTimeout(resolve, 20))
            onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "saw the report" } })
            onUpdate?.(sessionId, { sessionUpdate: "usage_update", used: 105 })
            return { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 5, cachedReadTokens: 80, thoughtTokens: 1, totalTokens: 105 } }
          }
          onUpdate?.(sessionId, {
            sessionUpdate: "tool_call", toolCallId: "relay", name: "call_mcp_tool", status: "in_progress", rawInput,
          })
          await fetch(server.url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...Object.fromEntries((server.headers ?? []).map(({ name, value }) => [name, value])),
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "subagent", arguments: args } }),
            signal: AbortSignal.timeout(2_000),
          })
          onUpdate?.(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "relay", status: "completed" })
          await firstPromptEnded
          return { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 40, cachedReadTokens: 0, thoughtTokens: 10, totalTokens: 140 } }
        },
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": "steer", "x-opencode-request-kind": "primary" }
    const user = (value: string) => ({ role: "user", content: [{ type: "text", text: value }] })
    bridge.updateContextSnapshot("steer", {
      systemText: "", agent: "build",
      tools: { subagent: { description: "Start a subagent", input: { type: "object", properties: {} } } },
    })
    try {
      const first = await readAllParts((await lm.doStream({ prompt: [user("delegate")], headers } as any)).stream)
      const call = first.find((part) => part.type === "tool-call")
      const next = await readAllParts((await lm.doStream({
        prompt: [
          user("delegate"),
          { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "subagent", input: args,
            providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "subagent",
            output: { type: "text", value: "started" } }] },
          user("report from an earlier subagent"),
        ], headers,
      } as any)).stream)
      expect(prompts).toEqual([
        [{ type: "text", text: "delegate" }],
        [{ type: "text", text: "report from an earlier subagent" }],
      ])
      expect(next.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["saw the report"])
      expect(next.at(-1)?.finishReason?.unified).toBe("stop")
      // agy reports each prompt's tokens on its own; the turn used both.
      expect(next.at(-1)?.usage.outputTokens).toEqual({ total: 45, text: 34, reasoning: 11 })
      expect(next.at(-1)?.providerMetadata[ACP_PROVIDER_ID].agyUsage).toEqual({
        inputTokens: 120, outputTokens: 45, cachedReadTokens: 80, thoughtTokens: 11, totalTokens: 245,
      })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("a reply cut by Esc does not cost agy its conversation", async () => {
    const sessions: string[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: `acp-cut-${sessions.length + 1}` }),
        setModel: async () => {},
        setMode: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        dispose: async () => {},
        prompt: async (sessionId: string) => {
          sessions.push(sessionId)
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": "cut", "x-opencode-request-kind": "primary" }
    const user = (value: string) => ({ role: "user", content: [{ type: "text", text: value }] })
    // OpenCode replays a cut reply without the provider metadata that marks it as agy's.
    const cutReply = { role: "assistant", content: [{ type: "text", text: "Rivers are" }] }
    try {
      await readAllParts((await lm.doStream({ prompt: [user("write an essay")], headers } as any)).stream)
      await readAllParts((await lm.doStream({
        prompt: [user("write an essay"), cutReply, user("never mind")], headers,
      } as any)).stream)
      expect(sessions).toEqual(["acp-cut-1", "acp-cut-1"])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("a tool that outlasts agy's MCP limit delivers its result as a message", async () => {
    const args = { command: "make all" }
    const prompts: unknown[] = []
    let notice = ""
    let server!: AcpMcpServerHttp
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      mcpDeferMs: 150,
      createProc: ({ onUpdate }) => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async ({ mcpServers }: { mcpServers: AcpMcpServerHttp[] }) => {
          server = mcpServers[0]
          return { sessionId: "acp-slow" }
        },
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        dispose: async () => {},
        prompt: async (sessionId: string, blocks: unknown) => {
          prompts.push(blocks)
          if (prompts.length === 2) return { stopReason: "end_turn" }
          onUpdate?.(sessionId, {
            sessionUpdate: "tool_call", toolCallId: "relay", name: "call_mcp_tool", status: "in_progress",
            rawInput: { ServerName: "oc", ToolName: "shell", Arguments: args },
          })
          const response = await fetch(server.url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...Object.fromEntries((server.headers ?? []).map(({ name, value }) => [name, value])),
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "shell", arguments: args } }),
            signal: AbortSignal.timeout(2_000),
          })
          notice = (await response.json()).result.content[0].text
          onUpdate?.(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "relay", status: "completed" })
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": "slow", "x-opencode-request-kind": "primary" }
    const user = { role: "user", content: [{ type: "text", text: "build it" }] }
    bridge.updateContextSnapshot("slow", {
      systemText: "", agent: "build",
      tools: { shell: { description: "Run a command", input: { type: "object", properties: {} } } },
    })
    try {
      const first = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
      const call = first.find((part) => part.type === "tool-call")
      // OpenCode is still running the command when agy's limit comes up.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(notice).toContain("still running")
      await readAllParts((await lm.doStream({
        prompt: [
          user,
          { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "shell", input: args,
            providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "shell",
            output: { type: "text", value: "built 12 targets" } }] },
        ], headers,
      } as any)).stream)
      expect(prompts[1]).toEqual([
        { type: "text", text: '<background-result kind="tool" tool="shell" state="completed">\nbuilt 12 targets\n</background-result>' },
      ])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("a message cut before any reply is not sent to agy again", async () => {
    const prompts: unknown[] = []
    let cancelPrompt = () => {}
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-resend" }),
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        cancel: async () => cancelPrompt(),
        dispose: async () => {},
        prompt: async (_sessionId: string, blocks: unknown) => {
          prompts.push(blocks)
          if (prompts.length > 1) return { stopReason: "end_turn" }
          await new Promise<void>((resolve) => {
            cancelPrompt = resolve
          })
          return { stopReason: "cancelled" }
        },
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": "resend", "x-opencode-request-kind": "primary" }
    const user = (value: string) => ({ role: "user", content: [{ type: "text", text: value }] })
    const esc = new AbortController()
    try {
      const first = await lm.doStream({
        prompt: [user("delete the build dir")], headers, abortSignal: esc.signal,
      } as any)
      const reading = readAllParts(first.stream).catch(() => [])
      await new Promise((resolve) => setTimeout(resolve, 20))
      esc.abort()
      await reading
      // OpenCode leaves out an assistant message that was cut before it produced anything.
      await readAllParts((await lm.doStream({
        prompt: [user("delete the build dir"), user("no, stop")], headers,
      } as any)).stream)
      expect(prompts).toEqual([
        [{ type: "text", text: "delete the build dir" }],
        [{ type: "text", text: "no, stop" }],
      ])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("agy hears the text Esc cut from its reply once, also after a take-back", async () => {
    const prompts: unknown[] = []
    const ops: string[] = []
    let cancelPrompt = () => {}
    let written = () => {}
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: ({ onUpdate }) => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-cut" }),
        forkSession: async (params: { sessionId: string; messageId: string }) => {
          ops.push(`fork ${params.sessionId} at ${params.messageId}`)
          return { sessionId: "acp-fork" }
        },
        closeSession: async () => {},
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        cancel: async () => cancelPrompt(),
        dispose: async () => {},
        prompt: async (id: string, blocks: unknown) => {
          prompts.push(blocks)
          const update = (sessionUpdate: string, messageId: string, text: string) =>
            onUpdate?.(id, { sessionUpdate, content: { type: "text", text }, messageId })
          await Bun.sleep(1)
          if (prompts.length === 1) {
            update("agent_thought_chunk", "step-1", "Planning.")
            update("agent_message_chunk", "step-2", "The lighthouse ")
            update("agent_message_chunk", "step-2", "keeper climbed")
          } else if (prompts.length === 2) update("agent_thought_chunk", "step-4", "Thinking.")
          else if (prompts.length === 4) {
            update("agent_message_chunk", "step-9", "Listing the files.")
            onUpdate?.(id, { sessionUpdate: "tool_call", toolCallId: "call-1", title: "ls", kind: "execute", rawInput: { CommandLine: "ls" }, status: "pending" })
          } else return { stopReason: "end_turn" }
          written()
          await new Promise<void>((resolve) => (cancelPrompt = resolve))
          return { stopReason: "cancelled" }
        },
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": "cut", "x-opencode-request-kind": "primary" }
    const user = (value: string) => ({ role: "user", content: [{ type: "text", text: value }] })
    const send = async (prompt: any[]) => readAllParts((await lm.doStream({ prompt, headers } as any)).stream)
    const sendAndEsc = async (prompt: any[]) => {
      const id = bridge.beginRequest("cut")
      Object.assign(headers, { "x-acp-request": id })
      const writing = new Promise<void>((resolve) => (written = resolve))
      const reading = send(prompt).catch(() => [])
      await writing
      await bridge.stopExecution("cut", "Interrupted by user", id)
      Reflect.deleteProperty(headers, "x-acp-request")
      await reading
    }
    // OpenCode keeps the cut reply, and replays agy's step mark on all of it but the text Esc cut.
    const cut = {
      role: "assistant",
      content: [
        { type: "reasoning", text: "Planning.", providerOptions: { [ACP_PROVIDER_ID]: { agyStep: { line: "acp-cut", id: "step-1" } } } },
        { type: "text", text: "The lighthouse keeper climbed" },
      ],
    }
    const ok = { role: "assistant", content: [{ type: "text", text: "ok" }], providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }
    const cutText = { type: "text", text: "Your previous reply was interrupted by the user after this text:\n\nThe lighthouse keeper climbed" }
    try {
      await sendAndEsc([user("tell a story")])
      // Esc while agy thinks about the message that carried the cut text takes that message back, and the user sends
      // it again unchanged.
      await sendAndEsc([user("tell a story"), cut, user("go on")])
      bridge.noteRevert("cut", Date.now())
      await send([user("tell a story"), cut, user("go on")])
      await sendAndEsc([user("tell a story"), cut, user("go on"), ok, user("list the files")])
      await send([user("tell a story"), cut, user("go on"), ok, user("list the files"), user("thanks")])
      expect(ops).toEqual(["fork acp-cut at step-1"])
      expect(prompts.slice(1)).toEqual([
        [cutText, { type: "text", text: "go on" }],
        [cutText, { type: "text", text: "go on" }],
        [{ type: "text", text: "list the files" }],
        // agy keeps text finished before a tool call that Esc stopped.
        [{ type: "text", text: "thanks" }],
      ])
    } finally {
      await bridge.disposeAll()
    }
  })

  // context-compress sends agy's own `/compact` for `/compress manage`.
  test("agy runs a leading slash command: the bridge's own text waits for the next message", async () => {
    const prompts: Array<{ id: string; texts: string[] }> = []
    let sessions = 0
    let cancelPrompt = () => {}
    let written = () => {}
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      readPreamble: () => "opening",
      createProc: ({ onUpdate }) => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: `acp-${++sessions}` }),
        closeSession: async () => {},
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        cancel: async () => cancelPrompt(),
        dispose: async () => {},
        prompt: async (id: string, blocks: any[]) => {
          prompts.push({ id, texts: blocks.map((block) => block.text) })
          if (blocks.at(-1).text !== "tell a story") return { stopReason: "end_turn" }
          await Bun.sleep(1)
          onUpdate?.(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Once" }, messageId: "step-2" })
          written()
          await new Promise<void>((resolve) => (cancelPrompt = resolve))
          return { stopReason: "cancelled" }
        },
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": "command", "x-opencode-request-kind": "primary" }
    const user = (value: string) => ({ role: "user", content: [{ type: "text", text: value }] })
    const reply = (value: string, acp = true) => ({
      role: "assistant",
      content: [{ type: "text", text: value }],
      providerOptions: acp ? { [ACP_PROVIDER_ID]: { acp: true } } : undefined,
    })
    const send = async (prompt: any[]) => readAllParts((await lm.doStream({ prompt, headers } as any)).stream)
    try {
      const one = [user("/compact keep the names"), reply("Compacted.")]
      await send(one.slice(0, 1))
      const writing = new Promise<void>((resolve) => (written = resolve))
      const id = bridge.beginRequest("command")
      Object.assign(headers, { "x-acp-request": id })
      const reading = send([...one, user("tell a story")]).catch(() => [])
      await writing
      await bridge.stopExecution("command", "Interrupted by user", id)
      Reflect.deleteProperty(headers, "x-acp-request")
      await reading
      const two = [...one, user("tell a story"), reply("Once", false), user("/compact keep the story"), reply("Compacted.")]
      await send(two.slice(0, -1))
      await send([...two, user("go on")])
      bridge.noteOtherModelTurn("command", [{ id: "go on" }])
      bridge.noteAgyTurn("command", [{ id: "go on", role: "user" }, { role: "assistant" }])
      const three = [...two, user("go on"), reply("another model's reply", false), user("/compact")]
      await send(three)
      await send([...three, reply("Compacted."), user("thanks")])
      expect(prompts.filter((p) => !p.texts[0].startsWith("This conversation's transcript"))).toEqual([
        { id: "acp-1", texts: ["/compact keep the names"] },
        { id: "acp-1", texts: ["opening", "tell a story"] },
        { id: "acp-1", texts: ["/compact keep the story"] },
        { id: "acp-1", texts: ["Your previous reply was interrupted by the user after this text:\n\nOnce", "go on"] },
        { id: "acp-2", texts: ["/compact"] },
        { id: "acp-2", texts: ["opening", "thanks"] },
      ])
    } finally {
      await bridge.disposeAll()
    }
  })

  // agy numbers input and output steps in one sequence and marks its output chunks with them; a fork keeps the
  // turn holding the step it is given.
  const revertHarness = (fork?: (from: string, step: string) => string, idleCloseMs?: number) => {
    const prompts: Array<{ id: string; blocks: any[] }> = []
    const ops: string[] = []
    const modes: string[] = []
    let sessions = 0
    const steps = new Map<string, number>()
    const ctx = makeMockCtx()
    const start = () =>
      new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
        idleCloseMs,
        createProc: ({ onUpdate }) => ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => {
            const id = `acp-${++sessions}`
            ops.push(`new ${id}`)
            return { sessionId: id }
          },
          resumeSession: async (params: { sessionId: string }) => {
            ops.push(`resume ${params.sessionId}`)
            if (h.resumeError) throw h.resumeError
            return { sessionId: params.sessionId }
          },
          forkSession: async (params: { sessionId: string; messageId: string }) => {
            ops.push(`fork ${params.sessionId} at ${params.messageId}`)
            if (!fork) throw new Error("Method not found")
            const id = fork(params.sessionId, params.messageId)
            steps.set(id, Number(params.messageId.slice("step-".length)) + 1)
            return { sessionId: id }
          },
          closeSession: async (id: string) => void ops.push(`close ${id}`),
          setModel: async () => {},
          setMode: async (id: string, mode: string) => void modes.push(`${id} ${mode}`),
          notifyCancel: () => {},
          dispose: async () => void h.disposed++,
          prompt: async (id: string, blocks: any[]) => {
            prompts.push({ id, blocks })
            const next = (steps.get(id) ?? 0) + 2
            steps.set(id, next)
            // As from the real process, the updates arrive after the prompt went out.
            await Bun.sleep(1)
            onUpdate?.(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" }, messageId: `step-${next - 1}` })
            return { stopReason: "end_turn" }
          },
        } as any),
      })
    const h = {
      bridge: start(),
      prompts,
      ops,
      modes,
      disposed: 0,
      resumeError: undefined as Error | undefined,
      // Sends the history and returns it with agy's reply as OpenCode stores and replays it.
      send: async (prompt: any[]) => {
        const lm = h.bridge.createLanguageModel("gemini-4-neon")
        const parts = await readAllParts((await lm.doStream({ prompt, headers: { "x-opencode-session-id": "revert", "x-opencode-request-kind": "primary" } } as any)).stream)
        const delta = parts.find((part) => part.type === "text-delta")
        return [...prompt, {
          role: "assistant",
          content: [{ type: "text", text: "ok", providerOptions: { "antigravity-acp": { acp: true, ...delta?.providerMetadata?.["antigravity-acp"] } } }],
        }]
      },
      revert: (committedAt = Date.now()) => h.bridge.noteRevert("revert", committedAt),
      // A plugin reload: a new bridge that finds the stored agy session.
      reload: async () => {
        await h.bridge.disposeAll()
        h.bridge = start()
      },
    }
    return h
  }
  const revertUser = (value: string) => ({ role: "user", content: [{ type: "text", text: value }] })

  test("a revert forks agy's conversation before the reverted message, even for an identical resend", async () => {
    const h = revertHarness((from, step) => `${from}-${step}`)
    try {
      const one = await h.send([revertUser("remember ALPHA")])
      // A message taken back before it reached agy leaves nothing to cut.
      h.revert()
      const two = await h.send([...one, revertUser("write a poem")])
      await h.send([...two, revertUser("thanks")])
      // Rewind to the poem request and send the same text again.
      h.revert()
      const resent = await h.send([...one, revertUser("write a poem")])
      // Rewind two turns, to the first message.
      h.revert()
      await h.send([revertUser("remember BRAVO")])
      expect(h.ops).toEqual([
        "new acp-1",
        "fork acp-1 at step-1",
        "close acp-1",
        "close acp-1-step-1",
        "new acp-2",
      ])
      expect(h.prompts.map((p) => [p.id, p.blocks.map((b: any) => b.text)])).toEqual([
        ["acp-1", ["remember ALPHA"]],
        ["acp-1", ["write a poem"]],
        ["acp-1", ["thanks"]],
        ["acp-1-step-1", ["write a poem"]],
        ["acp-2", ["remember BRAVO"]],
      ])
      expect(resent.at(-1).content[0].providerOptions["antigravity-acp"].agyStep).toEqual({ line: "acp-1", id: "step-3" })
    } finally {
      await h.bridge.disposeAll()
    }
  })

  test("a revert after an idle close forks a conversation that was forked before", async () => {
    const h = revertHarness((from, step) => `${from}-${step}`, 60)
    try {
      const one = await h.send([revertUser("remember ALPHA")])
      await h.send([...one, revertUser("write a poem")])
      h.revert()
      await h.send([...one, revertUser("write a haiku")])
      await waitFor(() => h.disposed === 1)
      h.revert()
      await h.send([...one, revertUser("write a limerick")])
      expect(h.ops.slice(-3)).toEqual([
        "resume acp-1-step-1",
        "fork acp-1-step-1 at step-1",
        "close acp-1-step-1",
      ])
    } finally {
      await h.bridge.disposeAll()
    }
  })

  test("after a plugin reload a revert resumes agy's conversation and forks it", async () => {
    const h = revertHarness((from, step) => `${from}-${step}`)
    try {
      const one = await h.send([revertUser("remember ALPHA")])
      await h.send([...one, revertUser("write a poem")])
      await h.reload()
      h.revert()
      await h.send([...one, revertUser("write a haiku")])
      expect(h.ops.slice(1)).toEqual(["resume acp-1", "fork acp-1 at step-1", "close acp-1"])
      expect(h.prompts.at(-1)).toEqual({ id: "acp-1-step-1", blocks: [{ type: "text", text: "write a haiku" }] })
    } finally {
      await h.bridge.disposeAll()
    }
  })

  // Only in `default` mode does agy ask before running a command, which is where its command tool is refused.
  test("every attach puts agy in default mode", async () => {
    const h = revertHarness((from, step) => `${from}-${step}`)
    try {
      const one = await h.send([revertUser("remember ALPHA")])
      h.bridge.updateContextSnapshot("revert", { systemText: "new rules", agent: "build", tools: {} })
      await h.send([...one, revertUser("write a poem")])
      h.revert()
      const three = await h.send([...one, revertUser("write a haiku")])
      await h.reload()
      await h.send([...three, revertUser("thanks")])
      expect(h.ops).toEqual(["new acp-1", "resume acp-1", "fork acp-1 at step-1", "close acp-1", "resume acp-1-step-1"])
      expect(h.modes).toEqual(["acp-1 default", "acp-1 default", "acp-1-step-1 default", "acp-1-step-1 default"])
    } finally {
      await h.bridge.disposeAll()
    }
  })

  test("a failed resume after a reload ends the turn and keeps the revert for the next message", async () => {
    const h = revertHarness((from, step) => `${from}-${step}`)
    try {
      const one = await h.send([revertUser("remember ALPHA")])
      await h.send([...one, revertUser("write a poem")])
      await h.reload()
      h.revert()
      h.resumeError = Object.assign(new Error("quota"), { acpCode: -32603, acpData: { status: "RESOURCE_EXHAUSTED" } })
      await expect(h.send([...one, revertUser("write a haiku")])).rejects.toThrow("Could not resume")
      expect(h.ops.slice(1)).toEqual(["resume acp-1"])
      expect(h.prompts).toHaveLength(2)
      h.resumeError = undefined
      await h.send([...one, revertUser("write a haiku")])
      expect(h.ops.slice(2)).toEqual(["resume acp-1", "fork acp-1 at step-1", "close acp-1"])
      expect(h.prompts.at(-1)).toEqual({ id: "acp-1-step-1", blocks: [{ type: "text", text: "write a haiku" }] })
    } finally {
      await h.bridge.disposeAll()
    }
  })

  test("a revert whose event arrives after the next prompt went out hands agy the transcript", async () => {
    const h = revertHarness((from, step) => `${from}-${step}`)
    try {
      const one = await h.send([revertUser("remember ALPHA")])
      await h.send([...one, revertUser("the secret is BRAVO")])
      const committedAt = Date.now()
      await Bun.sleep(2)
      const three = await h.send([...one, revertUser("what is the secret?")])
      h.revert(committedAt)
      await h.send([...three, revertUser("thanks")])
      expect(h.ops).toEqual(["new acp-1", "close acp-1", "new acp-2"])
      const handedOver = JSON.stringify(h.prompts.filter((p) => p.id === "acp-2"))
      expect(handedOver).toContain("what is the secret?")
      expect(handedOver).not.toContain("BRAVO")
    } finally {
      await h.bridge.disposeAll()
    }
  })

  test("a request stopped while agy is still being set up never sends its prompt", async () => {
    const prompts: unknown[] = []
    let attaching = 0
    let attach = () => {}
    const attached = new Promise<void>((resolve) => (attach = resolve))
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => {
          attaching++
          await attached
          return { sessionId: "acp-stopped" }
        },
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        dispose: async () => {},
        prompt: async (_id: string, blocks: unknown) => {
          prompts.push(blocks)
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const request = (sessionID: string, text: string, id = bridge.beginRequest(sessionID)) =>
      lm.doStream({
        prompt: [revertUser(text)],
        headers: { "x-opencode-session-id": sessionID, "x-opencode-request-kind": "primary", "x-acp-request": id },
      })
    try {
      // OpenCode stops the execution without aborting the request it already made.
      const id = bridge.beginRequest("stopped")
      const stopped = request("stopped", "write a long poem", id)
      const earlierStop = bridge.beginRequest("kept")
      const kept = request("kept", "write a haiku")
      await waitFor(() => attaching === 2)
      await bridge.stopExecution("stopped", "Interrupted by user", id)
      const replacement = request("stopped", "write a short poem")
      // The stop of an earlier execution, seen only after the next request started, leaves that request alone.
      await bridge.stopExecution("kept", "Interrupted by user", earlierStop)
      attach()
      await expect(stopped).rejects.toThrow("Interrupted by user")
      await readAllParts((await kept).stream)
      await readAllParts((await replacement).stream)
      expect(prompts).toHaveLength(2)
      expect(prompts).toContainEqual([{ type: "text", text: "write a haiku" }])
      expect(prompts).toContainEqual([{ type: "text", text: "write a short poem" }])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("Esc during the transcript handoff does not send the transcript again", async () => {
    const prompts: string[] = []
    const cancelled: string[] = []
    let release = () => {}
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-handoff" }),
        closeSession: async () => {},
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: (id: string) => cancelled.push(id),
        dispose: async () => {},
        prompt: async (_id: string, blocks: any[]) => {
          prompts.push(blocks[0].text)
          if (prompts.length === 1) await new Promise<void>((resolve) => (release = resolve))
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": "handoff", "x-opencode-request-kind": "primary" }
    const history = [revertUser("hi"), { role: "assistant", content: [{ type: "text", text: "another model said hi" }] }]
    try {
      const id = bridge.beginRequest("handoff")
      const stopped = lm.doStream({ prompt: [...history, revertUser("now you")], headers: { ...headers, "x-acp-request": id } } as any)
      await Bun.sleep(10)
      await bridge.stopExecution("handoff", "Interrupted by user", id)
      release()
      await expect(stopped).rejects.toThrow("Interrupted by user")
      expect(cancelled).toEqual(["acp-handoff"])
      await readAllParts((await lm.doStream({ prompt: [...history, revertUser("now you"), revertUser("again")], headers } as any)).stream)
      expect(prompts.filter((text) => text.includes("another model said hi"))).toHaveLength(1)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("without a fork point a revert hands agy the conversation without the reverted turns", async () => {
    const h = revertHarness()
    try {
      const one = await h.send([revertUser("remember ALPHA")])
      await h.send([...one, revertUser("write a poem")])
      h.revert()
      await h.send([...one, revertUser("write a poem")])
      expect(h.ops).toEqual(["new acp-1", "fork acp-1 at step-1", "close acp-1", "new acp-2"])
      expect(JSON.stringify(h.prompts.slice(2))).toContain("[user]: remember ALPHA")
      expect(h.prompts.at(-1)?.blocks).toEqual([
        { type: "text", text: HANDOFF_HEADER },
        { type: "text", text: "write a poem" },
      ])
    } finally {
      await h.bridge.disposeAll()
    }
  })

  test("instructions that arrive while a session is attaching still reach agy", async () => {
    const appends: unknown[] = []
    let finishAttach = () => {}
    const attaching = new Promise<void>((resolve) => {
      finishAttach = resolve
    })
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async (params: any) => {
          appends.push(params.systemPromptAppend)
          await attaching
          return { sessionId: "acp-late" }
        },
        resumeSession: async (params: any) => {
          appends.push(params.systemPromptAppend)
          return {}
        },
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        dispose: async () => {},
        prompt: async () => ({ stopReason: "end_turn" }),
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const send = (text: string) =>
      lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text }] }],
        headers: { "x-opencode-session-id": "late", "x-opencode-request-kind": "primary" },
      } as any)
    try {
      const first = send("hi")
      await new Promise((resolve) => setTimeout(resolve, 20))
      bridge.updateContextSnapshot("late", {
        systemText: "AGENT PROMPT",
        agent: "build",
        tools: { skill: { description: "Load a skill", input: { type: "object" } } },
      })
      finishAttach()
      await readAllParts((await first).stream)
      await readAllParts((await send("again")).stream)
      expect(appends.at(-1)).toBe("AGENT PROMPT")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("keeps generic calls to other MCP servers as native tools", async () => {
    const rawInput = { ServerName: "other", ToolName: "lookup", Arguments: {} }
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "other", name: "call_mcp_tool", status: "in_progress", rawInput },
      { sessionUpdate: "tool_call_update", toolCallId: "other", status: "completed", rawOutput: "found" },
    ])
    expect(parts.find((p) => p.type === "tool-call")).toMatchObject({
      toolCallId: "other", toolName: "acp_call_mcp_tool", providerExecuted: true, input: JSON.stringify(rawInput),
    })
    expect(parts.find((p) => p.type === "tool-result")).toMatchObject({
      toolCallId: "other", toolName: "acp_call_mcp_tool", result: "found", isError: false,
    })
  })

  test("restores legacy display names and raw inputs with native tools off", async () => {
    process.env.ANTIGRAVITY_ACP_NATIVE_TOOLS = "off"
    const rawInput = { CommandLine: "pwd", WaitMsBeforeAsync: 1000 }
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", kind: "execute", title: "Directory", rawInput },
      { sessionUpdate: "tool_call_update", toolCallId: "run", status: "completed" },
    ])
    expect(parts.find((p) => p.type === "tool-call")).toMatchObject({
      toolName: "acp_run_command", input: JSON.stringify(rawInput), providerExecuted: true,
    })
    expect(parts.find((p) => p.type === "tool-result")?.toolName).toBe("acp_run_command")
  })

  test.skipIf(process.platform === "win32")("logs the first tool shape only after opt-in, with a private file and truncated strings", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-tool-log-"))
    const file = path.join(dir, "calls.jsonl")
    process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE = file
    const rawInput = { sample: "x ".repeat(175), short: "value" }
    const updates = [
      { sessionUpdate: "tool_call", toolCallId: "a", name: "diagnostic_tool", kind: "other", rawInput },
      { sessionUpdate: "tool_call", toolCallId: "b", name: "diagnostic_tool", kind: "other", rawInput: { sample: "not first" } },
      { sessionUpdate: "tool_call", toolCallId: "c", name: "diagnostic_tool", kind: "execute", rawInput: { CommandLine: "pwd" } },
    ] as const
    try {
      await streamToolUpdates(updates)
      expect(fs.existsSync(file)).toBe(false)
      process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS = "true"
      await streamToolUpdates(updates)
      expect(fs.existsSync(file)).toBe(false)
      process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS = "1"
      await streamToolUpdates(updates)
      const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n")
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        { name: "diagnostic_tool", kind: "other", rawInput: { ...rawInput, sample: "x ".repeat(150) }, mappedTo: "acp_diagnostic_tool" },
        { name: "diagnostic_tool", kind: "execute", rawInput: { CommandLine: "pwd" }, mappedTo: "shell" },
      ])
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform === "win32")("refuses a symlink or a shared file without interrupting the tool stream", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-tool-log-"))
    const file = path.join(dir, "calls.jsonl")
    const link = path.join(dir, "link.jsonl")
    process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS = "1"
    try {
      fs.writeFileSync(file, "unchanged", { mode: 0o600 })
      fs.symlinkSync(file, link)
      process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE = link
      await streamToolUpdates([{ sessionUpdate: "tool_call", toolCallId: "a", name: "linked_log_shape", status: "completed" }])
      expect(fs.readFileSync(file, "utf8")).toBe("unchanged")
      fs.chmodSync(file, 0o644)
      process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE = file
      const parts = await streamToolUpdates([{ sessionUpdate: "tool_call", toolCallId: "a", name: "shared_log_shape", status: "completed" }])
      expect(fs.readFileSync(file, "utf8")).toBe("unchanged")
      expect(parts.find((p) => p.type === "tool-result")?.toolName).toBe("acp_shared_log_shape")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("marks an unfinished tool as unknown with its original name when the turn ends", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "pending", rawInput: { CommandLine: "pwd" } },
      { sessionUpdate: "tool_call_update", toolCallId: "run", status: "in_progress", kind: "execute" },
    ])

    const results = parts.filter((p) => p.type === "tool-result")
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      toolCallId: "run",
      toolName: "shell",
      result: { status: "unknown" },
      isError: true,
    })
    expect(parts.at(-1)?.finishReason?.unified).toBe("stop")
  })

  test("uses the result when the initial tool call already reports a terminal status", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "read", kind: "read", status: "completed", rawInput: { Path: "/repo/a" }, rawOutput: "file text" },
    ])

    const results = parts.filter((p) => p.type === "tool-result")
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      toolCallId: "read",
      toolName: "read",
      result: "file text",
      isError: false,
    })
  })
})

describe("SessionBridgeManager lifecycle & cached discovery", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("post-dispose cached LanguageModelV3 returns non-retryable plugin_disposed stop stream", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    const cachedLm = bridge.createLanguageModel("gemini-4-neon")

    await bridge.disposeAll()

    const res = await cachedLm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "sess-1", "x-opencode-request-kind": "primary" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    const finish = parts.find((p) => p.type === "finish")
    expect(finish?.finishReason?.unified).toBe("stop")
    expect(finish?.finishReason?.raw).toBe("plugin_disposed")
  })

  test("mid-turn disposeAll() cleanly terminates stream with plugin_unloaded", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    const sessionObj = (bridge as any).getOrCreateSession("sess-active")
    let resolvedMcp!: (res: any) => void
    const mcpPromise = new Promise((resolve) => {
      resolvedMcp = resolve
    })
    const turnObj: any = {
      bufferedParts: [],
      partSeq: 0,
      activeNativeTools: new Map(),
      relayedUpdateIds: new Set(),
      pendingMcpCalls: new Map([
        [
          "call-1",
          {
            toolCallId: "call-1",
            mcpName: "mcp_oc_execute",
            openCodeToolName: "mcp_oc_execute",
            args: {},
            emittedToOpenCode: false,
            resolved: false,
            resolve: resolvedMcp,
          },
        ],
      ]),
      dispatchedCallIds: new Set(),
      promptSettled: false,
    }
    const activeStream = (bridge as any).createBoundStream(sessionObj, turnObj, undefined, () => {})
    sessionObj.activeTurn = turnObj
    ;(bridge as any).handleAcpUpdate(sessionObj, {
      sessionUpdate: "tool_call",
      toolCallId: "native-1",
      name: "run_command",
      status: "in_progress",
      rawInput: { CommandLine: "pwd" },
    })

    const streamReaderPromise = readAllParts(activeStream)
    await bridge.disposeAll()
    const midTurnParts = await streamReaderPromise
    const mcpResult = (await mcpPromise) as any
    expect(mcpResult.isError).toBe(true)
    expect(midTurnParts.some((p) => p.type === "error")).toBe(false)
    expect(midTurnParts.find((p) => p.type === "tool-result")).toMatchObject({
      toolCallId: "native-1",
      toolName: "shell",
      result: { status: "unknown" },
      isError: true,
    })
    const midFinish = midTurnParts.find((p) => p.type === "finish")
    expect(midFinish?.finishReason?.unified).toBe("stop")
    expect(midFinish?.finishReason?.raw).toBe("plugin_unloaded")
  })

  test("a missing agy fails the turn", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    ;(bridge as any).ensureAcpSession = async () => {
      throw new AgyNotFoundError("/missing/agy")
    }
    const lm = bridge.createLanguageModel("gemini-4-neon")
    await expect(lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      headers: { "x-opencode-session-id": "sess-missing", "x-opencode-request-kind": "primary" },
    } as any)).rejects.toThrow("Antigravity CLI")
    await bridge.disposeAll()
  })

  test("deduplicates live discovery and loads fresh catalog from storage cache", async () => {
    const liveModels: AcpDiscoveredModel[] = [
      {
        id: "gemini-4-carbon",
        name: "Gemini 4 Carbon",
        family: "gemini-4-carbon",
        defaultAcpModelId: "gemini-4-carbon-high",
        variants: [{ id: "high", acpModelId: "gemini-4-carbon-high", thoughtLevel: "high" }],
      },
    ]

    let discoverCalls = 0
    let reloadNotifications = 0
    const ctx = makeMockCtx()
    const discoverModels = async () => {
      discoverCalls++
      await new Promise((r) => setTimeout(r, 15))
      return liveModels
    }

    const b1 = new SessionBridgeManager(ctx, "/tmp/w1", {
      onCatalogChanged: () => reloadNotifications++,
      discoverModels,
    })
    const b2 = new SessionBridgeManager(ctx, "/tmp/w2", {
      onCatalogChanged: () => reloadNotifications++,
      discoverModels,
    })

    const c1 = await b1.loadCachedModels()
    const c2 = await b2.loadCachedModels()
    expect(c1.stale).toBe(true)
    expect(c2.stale).toBe(true)

    const [changed1, changed2] = await Promise.all([
      b1.refreshModelsInBackground(),
      b2.refreshModelsInBackground(),
    ])
    expect(discoverCalls).toBe(1)
    expect(changed1).toBe(true)
    expect(changed2).toBe(true)
    expect(reloadNotifications).toBe(2)
    expect(b1.getModels().map((m) => m.id)).toEqual(["gemini-4-carbon"])

    // Simulate fresh server restart where memory cache is cleared but storage persists
    resetSharedCatalogForTests()
    let warmDiscoverCalls = 0
    const b3 = new SessionBridgeManager(ctx, "/tmp/w1", {
      discoverModels: async () => {
        warmDiscoverCalls++
        return liveModels
      },
    })
    const c3 = await b3.loadCachedModels()
    expect(c3.stale).toBe(false)
    expect(c3.changed).toBe(true)
    expect(b3.getModels().map((m) => m.id)).toEqual(["gemini-4-carbon"])
    expect(warmDiscoverCalls).toBe(0)

    await Promise.all([b1.disposeAll(), b2.disposeAll(), b3.disposeAll()])
  })
})

describe("Model catalog & family visibility", () => {
  test("FALLBACK_MODELS has 9 distinct families and all 23 (model, variant) targets", () => {
    expect(FALLBACK_MODELS).toHaveLength(9)
    const families = new Set<string>()
    let totalTargets = 0
    for (const m of FALLBACK_MODELS) {
      expect(m.name).not.toContain("(ACP)")
      expect(m.family).toBe(m.id)
      expect(families.has(m.family!)).toBe(false)
      families.add(m.family!)
      totalTargets += m.variants.length > 0 ? m.variants.length : 1
    }
    expect(totalTargets).toBe(23)
    expect(FALLBACK_MODELS.find((m) => m.id === "gemini-pro-orchestrator-neon")?.name).toBe(
      "Orchestrator (Neon)",
    )
    expect(FALLBACK_MODELS.find((m) => m.id === "gemini-pro-orchestrator-g1-pro")?.name).toBe(
      "Orchestrator (Argon)",
    )
  })

  test("buildModelCatalog strips (ACP), discovers extra suffixes and standalone models", () => {
    const cat1 = buildModelCatalog({
      models: {
        availableModels: [{ modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium) (ACP)" }],
      },
      configOptions: [
        { id: "model", options: [{ value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium) (ACP)" }] },
      ],
    })
    expect(cat1[0].name).toBe("GPT-OSS 120B (Medium)")
    expect(cat1[0].family).toBe("gpt-oss-120b-medium")

    const cat2 = buildModelCatalog({
      models: {
        availableModels: [
          { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          { modelId: "gemini-4-neon-minimal", name: "Gemini 4 Neon (Minimal)" },
          { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        ],
      },
      configOptions: [
        { id: "model", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
        { id: "thought_level", options: [{ value: "low" }, { value: "high" }] },
      ],
    })
    expect(cat2).toHaveLength(2)
    expect(cat2[0].variants.map((v) => v.id)).toEqual(["low", "minimal"])
    expect(cat2[0].family).toBe("gemini-4-neon")
    expect(cat2[1].id).toBe("gemini-4-carbon")
    expect(cat2[1].family).toBe("gemini-4-carbon")
  })
})

describe("History sanitizer & cross-model context handoff", () => {
  test("agy is not shown OpenCode's internal opencode namespace in code mode", () => {
    const codemode = [
      "## Code Mode tools (call only inside `execute`)",
      "",
      "- opencode (2 tools) // Session controls",
      "  - tools.opencode.session_move({ directory: string }): Promise<void>",
      "    Moves the session to another directory.",
      "  - tools.opencode.worktree_create({ name: string }): Promise<string>",
      "- github (1 tool)",
      "  - tools.github.search({ q: string }): Promise<unknown>",
    ].join("\n")
    const append = buildAcpSystemAppend(undefined, [
      { metadata: { experimental: { instructions: [{ key: "core/codemode", text: codemode }] } } },
    ], true)
    expect(append).toStartWith(
      "## Code Mode tools (call only inside `execute`)\n\n- github (1 tool)\n  - tools.github.search({ q: string }): Promise<unknown>\n\n",
    )
  })

  test("commands go through `execute` when full Code Mode moves `shell` into it", () => {
    expect(buildAcpSystemAppend(undefined, [], true)).toContain("Run every command with `shell` from `oc`")
    expect(buildAcpSystemAppend(undefined, [], false)).toContain("Run every command with `tools.shell` inside `execute` from `oc`")
  })

  test("stripUnsafeInternalLines drops internal control lines and API errors are recognised", () => {
    expect(stripUnsafeInternalLines("keep\ntools.opencode.session_move()\nsession_move\nok")).toBe(
      "keep\nok",
    )
    expect(API_ERROR_ABORT_PATTERN.test("⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429)")).toBe(
      true,
    )
    expect(API_ERROR_ABORT_PATTERN.test("Normal response chunk")).toBe(false)
  })

  test("thin prompt blocks send ONLY the raw latest human prompt (zero replay)", () => {
    const thinBlocks = buildThinAcpPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "Secret codeword is ALPHA_9" }] },
        { role: "assistant", content: [{ type: "text", text: "Noted codeword ALPHA_9." }] },
        { role: "user", content: [{ type: "text", text: "Now switch to Antigravity and repeat it" }] },
      ] as any,
    )
    expect(thinBlocks).toHaveLength(1)
    expect((thinBlocks[0] as any).text).toBe("Now switch to Antigravity and repeat it")
    expect(JSON.stringify(thinBlocks)).not.toContain("ALPHA_9")
    expect(JSON.stringify(thinBlocks)).not.toContain("conversation_context_from_other_models")
    expect(JSON.stringify(thinBlocks)).not.toContain("workspace_tools_bridge")
    expect(JSON.stringify(thinBlocks)).not.toContain("workspace_context")

    const thinAfterAcp = buildThinAcpPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "First ACP prompt" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP already knows this" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "Back to ACP now" }] },
      ] as any,
    )
    expect(thinAfterAcp).toHaveLength(1)
    expect((thinAfterAcp[0] as any).text).toBe("Back to ACP now")

    const thinImages = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "Look at this" },
            { type: "file", data: `data:image/png;base64,${Buffer.from("imgbytes").toString("base64")}`, mediaType: "image/png", filename: "shot.png" },
          ],
        },
      ] as any,
    )
    expect(thinImages).toHaveLength(2)
    expect((thinImages[0] as any).text).toBe("Look at this")
    expect((thinImages[1] as any).type).toBe("image")

    // Non-data: strings are NOT inline base64 — they fall back to a placeholder.
    const thinPlainStringFile = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "Look at this" },
            { type: "file", data: Buffer.from("imgbytes").toString("base64"), mediaType: "image/png", filename: "shot.png" },
          ],
        },
      ] as any,
    )
    expect(thinPlainStringFile).toHaveLength(2)
    expect((thinPlainStringFile[1] as any).type).toBe("text")
    expect((thinPlainStringFile[1] as any).text).toContain("[Attached file: shot.png (image/png)]")
  })

  test("resolveAcpAuthMethod honors override, GEMINI_API_KEY, and oauth-personal default", () => {
    expect(resolveAcpAuthMethod({ ANTIGRAVITY_ACP_AUTH_METHOD: "agent-platform" } as any)).toBe("agent-platform")
    expect(resolveAcpAuthMethod({ GEMINI_API_KEY: "key-123" } as any)).toBe("gemini-api-key")
    expect(
      resolveAcpAuthMethod({
        ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key",
        GEMINI_API_KEY: "key-123",
      } as any),
    ).toBe("gemini-api-key")
    expect(resolveAcpAuthMethod({} as any)).toBe("oauth-personal")
  })

  test("relays only tools agy lacks and hands off non-ACP history without a thread lock", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    const relayed = () => (bridge as any).sessions.get("thin-sess").contextSnapshot.mcpDescriptors.length

    bridge.updateContextSnapshot("thin-sess", {
      systemText: "",
      agent: "build",
      tools: { read: { description: "r", input: { type: "object" } } },
    })
    expect(relayed()).toBe(0)

    bridge.updateContextSnapshot("thin-sess", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "r", input: { type: "object" } } },
    })
    expect(relayed()).toBe(1)

    // v0.2.0: non-ACP history no longer returns thin_history_locked. It resets
    // to a fresh agy session and sends a plain-text-only handoff instead.
    // Mock the ACP transport so no real `agy` binary is spawned.
    let resetCalls = 0
    const origSoftReset = (bridge as any).softResetForHandoff.bind(bridge)
    ;(bridge as any).softResetForHandoff = async (sid: string) => {
      resetCalls++
      return origSoftReset(sid)
    }
    let capturedPrompt: any[] | undefined
    ;(bridge as any).ensureAcpSession = async (s: any) => {
      const fakeProc = {
        setModel: async () => {},
        setConfigOption: async () => {},
        prompt: async (_sid: string, prompt: any[]) => {
          capturedPrompt = [...(capturedPrompt ?? []), ...prompt]
          return { stopReason: "end_turn" }
        },
      }
      return { proc: fakeProc, acpSessionId: "acp-fresh", freshSession: true }
    }

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "foreign reply" }] },
        { role: "user", content: [{ type: "text", text: "continue in ACP" }] },
      ],
      headers: { "x-opencode-session-id": "thin-sess", "x-opencode-request-kind": "primary" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    const text = parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
    // Handoff prompt itself isn't echoed; the turn just completes cleanly.
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(resetCalls).toBeGreaterThan(0)
    expect(capturedPrompt).toBeDefined()
    const handoffText = (capturedPrompt as any[]).map((b) => b.text).join("\n")
    expect(handoffText).toContain(HANDOFF_HEADER)
    expect(handoffText).toContain("foreign reply")
    expect(JSON.stringify(capturedPrompt)).not.toContain("thin_history_locked")
    expect(bridge.hasSession("thin-sess")).toBe(true)
    await bridge.disposeAll()
  })

  test("the handoff replays the whole transcript in parts that fit agy's message limit", () => {
    const history = [
      { role: "user", content: [{ type: "text", text: "old question" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "private reasoning" },
          { type: "text", text: "가".repeat(2_000) },
          { type: "tool-call", toolCallId: "c1", toolName: "bash", input: { command: "bun test" } },
        ],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "c1", toolName: "bash", output: { type: "text", value: "3 pass" } }],
      },
      { role: "assistant", content: [{ type: "text", text: "all green" }] },
      { role: "user", content: [{ type: "text", text: "continue in ACP now" }] },
    ] as any
    const handoff = buildHandoff(history, 3_000)
    expect(handoff.parts.length).toBeGreaterThan(2)
    for (const part of handoff.parts) expect(Buffer.byteLength(part)).toBeLessThan(3_200)
    const transcript = handoff.parts.join("\n")
    expect(transcript.split("가").length - 1).toBe(2_000)
    expect(transcript).not.toContain("private reasoning")
    const order = ["[user]: old question", '[tool call bash]: {"command":"bun test"}', "[tool result bash]: 3 pass", "[assistant]: all green"]
    const positions = order.map((entry) => transcript.indexOf(entry))
    expect(positions.every((p) => p >= 0)).toBe(true)
    expect(positions).toEqual([...positions].sort((x, y) => x - y))
    expect(handoff.request).toEqual([{ type: "text", text: "continue in ACP now" }])
  })

  test("a session that never used agy reaches other models unchanged", () => {
    const messages = [
      { role: "system", content: [{ type: "effort", effort: "high" }] },
      { role: "assistant", content: [{ type: "compaction", provider: "openai", encrypted: "opaque" }] },
      { role: "assistant", content: [{ type: "compaction", provider: "anthropic", text: "summary" }] },
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ]
    const before = structuredClone(messages)
    sanitizeForNonAcpModel(messages)
    expect(messages).toEqual(before)
  })

  // A request another provider rejects (too long, out of quota) or the user stops at once leaves agy nothing to
  // catch up on.
  test("a turn on another model that left no output keeps agy's conversation", async () => {
    const prompts: Array<{ id: string; texts: string[] }> = []
    let sessions = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: `acp-${++sessions}` }),
        closeSession: async () => {},
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        dispose: async () => {},
        prompt: async (id: string, blocks: any[]) => {
          prompts.push({ id, texts: blocks.map((block) => block.text) })
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": "empty-turn", "x-opencode-request-kind": "primary" }
    const user = (id: string, value: string) => ({ id, role: "user", content: [{ type: "text", text: value }] })
    const reply = { id: "a1", role: "assistant", content: [{ type: "text", text: "hello" }] }
    const send = async (prompt: any[]) => readAllParts((await lm.doStream({ prompt, headers } as any)).stream)
    try {
      const asked = [user("u1", "hi"), reply, user("u2", "continue")]
      await send(asked.slice(0, 1))
      bridge.noteOtherModelTurn("empty-turn", asked)
      const back = [...asked, user("u3", "are you there")]
      bridge.noteAgyTurn("empty-turn", back)
      await send(back)
      expect(prompts).toEqual([
        { id: "acp-1", texts: ["hi"] },
        { id: "acp-1", texts: ["continue", "are you there"] },
      ])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("agy is behind once another model's output follows the message it was asked, or a fold took that message", () => {
    const user = (id: string) => ({ id, role: "user", content: [] })
    expect(outputSince([user("u1"), user("u2")], "u1")).toBe(false)
    expect(outputSince([user("u1"), { id: "a1", role: "assistant", content: [] }], "u1")).toBe(true)
    expect(outputSince([user("checkpoint"), user("u2")], "u1")).toBe(true)
  })

  test("hasUnseenNonAcpAssistantHistory only fires after a model switch", () => {
    // Normal ACP-to-ACP flow: no handoff.
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "First ACP prompt" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP reply" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "follow-up in ACP" }] },
      ] as any),
    ).toBe(false)
    // Muse Spark -> ACP, or ACP -> Muse Spark -> ACP: handoff.
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "foreign reply" }] },
        { role: "user", content: [{ type: "text", text: "continue in ACP" }] },
      ] as any),
    ).toBe(true)
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "First ACP prompt" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP reply" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "ask Muse Spark" }] },
        { role: "assistant", content: [{ type: "text", text: "spark reply" }] },
        { role: "user", content: [{ type: "text", text: "back to ACP" }] },
      ] as any),
    ).toBe(true)
  })

  test("buildAgySpawnEnv scrubs ambient keys only for oauth-personal", () => {
    // Explicit oauth-personal with stray ambient keys: scrubbed (the collision case).
    const oauthEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
      OTHER: "keep",
    } as any)
    expect(oauthEnv.GEMINI_API_KEY).toBeUndefined()
    expect(oauthEnv.GOOGLE_API_KEY).toBeUndefined()
    expect(oauthEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()
    expect(oauthEnv.OTHER).toBe("keep")

    const keyEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
    } as any)
    expect(keyEnv.GEMINI_API_KEY).toBe("k")
    expect(keyEnv.GOOGLE_API_KEY).toBe("g")

    const platformEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "agent-platform",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
    } as any)
    expect(platformEnv.GOOGLE_APPLICATION_CREDENTIALS).toBe("/creds.json")

    // oauth-business is also a browser OAuth flow: ambient keys are scrubbed too.
    const businessEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-business",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
    } as any)
    expect(businessEnv.GEMINI_API_KEY).toBeUndefined()
    expect(businessEnv.GOOGLE_API_KEY).toBeUndefined()
    expect(businessEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()
  })

  test("freshSession fallback sends a text handoff for prior ACP turns, thin for brand-new threads", async () => {
    // Even when all prior turns were ACP-marked (no model switch), a fresh
    // session/new after a failed resume owns no history — hand it off as text
    // so the earlier conversation isn't silently lost.
    const acpPrompt = [
      { role: "user", content: [{ type: "text", text: "First ACP question" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "ACP answer one" }],
        providerOptions: { "antigravity-acp": { acp: true } },
      },
      { role: "user", content: [{ type: "text", text: "Follow-up in ACP" }] },
    ] as any

    async function runWithFresh(freshSession: boolean) {
      const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
      let capturedPrompt: any[] | undefined
      ;(bridge as any).ensureAcpSession = async (s: any) => {
        const fakeProc = {
          setModel: async () => {},
          setConfigOption: async () => {},
          prompt: async (_sid: string, prompt: any[]) => {
            capturedPrompt = [...(capturedPrompt ?? []), ...prompt]
            return { stopReason: "end_turn" }
          },
        }
        return { proc: fakeProc, acpSessionId: "acp-fresh", freshSession }
      }
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: acpPrompt,
        headers: { "x-opencode-session-id": "fresh-sess", "x-opencode-request-kind": "primary" },
      } as any)
      const parts = await readAllParts(res.stream)
      expect(parts.some((p) => p.type === "error")).toBe(false)
      expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
      await bridge.disposeAll()
      return capturedPrompt as any[] | undefined
    }

    const handoffPrompt = await runWithFresh(true)
    expect(handoffPrompt).toBeDefined()
    const handoffHead = handoffPrompt!.map((b) => b.text).join("\n")
    expect(handoffHead).toContain(HANDOFF_HEADER)
    expect(handoffHead).toContain("ACP answer one")
    expect((handoffPrompt![handoffPrompt!.length - 1] as any).text).toBe("Follow-up in ACP")

    // Brand-new conversation (single user turn, nothing prior): raw thin prompt.
    const thinOnly = await (async () => {
      const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
      let capturedPrompt: any[] | undefined
      ;(bridge as any).ensureAcpSession = async (s: any) => {
        const fakeProc = {
          setModel: async () => {},
          setConfigOption: async () => {},
          prompt: async (_sid: string, prompt: any[]) => {
            capturedPrompt = prompt
            return { stopReason: "end_turn" }
          },
        }
        return { proc: fakeProc, acpSessionId: "acp-new", freshSession: true }
      }
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello fresh thread" }] }],
        headers: { "x-opencode-session-id": "brand-new", "x-opencode-request-kind": "primary" },
      } as any)
      await readAllParts(res.stream)
      await bridge.disposeAll()
      return capturedPrompt as any[] | undefined
    })()
    expect(thinOnly).toHaveLength(1)
    expect((thinOnly![0] as any).text).toBe("Hello fresh thread")
  })

  test("deleting a session while agy starts drops the start: one spawn, nothing stored", async () => {
    const ctx = makeMockCtx()
    const procs: any[] = []
    let openInit = () => {}
    const initGate = new Promise<void>((resolve) => (openInit = resolve))
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
      createProc: () => {
        const proc: any = {
          isClosed: false,
          disposed: false,
          initialize: () => initGate,
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-deleted" }),
          setMode: async () => {},
          closeSession: async () => {},
          dispose: async () => void (proc.disposed = true),
        }
        procs.push(proc)
        return proc
      },
    })
    const s = (bridge as any).getOrCreateSession("deleted")
    // Two requests setting agy up join one start.
    const starts = [(bridge as any).ensureAcpSession(s), (bridge as any).ensureAcpSession(s)].map((start) =>
      start.then(
        () => "attached",
        () => "dropped",
      ),
    )
    await waitFor(() => procs.length === 1)
    const deleting = bridge.deleteSession("deleted")
    openInit()
    await deleting
    expect(await Promise.all(starts)).toEqual(["dropped", "dropped"])
    expect(procs).toHaveLength(1)
    expect(procs[0].disposed).toBe(true)
    expect(await Effect.runPromise(ctx.storage.get("antigravity-acp:session:deleted"))).toBeUndefined()
    await bridge.disposeAll()
  })

  test("a session is attached again when its tools or instructions change and keeps its id", async () => {
    const newSessionCalls: any[] = []
    const resumeCalls: any[] = []
    let procInstance: any
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async (params: any) => {
          newSessionCalls.push(params)
          return { sessionId: `acp-sess-${newSessionCalls.length}` }
        },
        resumeSession: async (params: any) => {
          resumeCalls.push(params)
          return { sessionId: params.sessionId }
        },
        setModel: async () => {},
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async (_sid: string, prompt: any[]) => {
          state.prompts.push(prompt)
          return { stopReason: "end_turn" }
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
        _prompts: state.prompts,
      }
      procInstance = fake
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => makeFakeProc(),
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    await readAllParts((await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-tools-refresh", "x-opencode-request-kind": "primary" },
    } as any)).stream)
    expect(newSessionCalls).toHaveLength(1)
    expect(newSessionCalls[0].mcpServers).toHaveLength(1)
    const firstId = (bridge as any).getOrCreateSession("ses-tools-refresh").acpSessionId
    expect(firstId).toBe("acp-sess-1")

    // The context hook runs before doStream in the real plugin (index.ts).
    bridge.updateContextSnapshot("ses-tools-refresh", {
      systemText: "agent instructions",
      agent: "build",
      tools: { mytool: { description: "r", input: { type: "object" } } },
    })

    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello with tools" }] }],
      headers: { "x-opencode-session-id": "ses-tools-refresh", "x-opencode-request-kind": "primary" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    // The session keeps its conversation: resumed in place with the current tools and instructions.
    expect(newSessionCalls).toHaveLength(1)
    expect(resumeCalls).toHaveLength(1)
    expect(resumeCalls[0]).toMatchObject({ sessionId: firstId, systemPromptAppend: "agent instructions" })
    expect(resumeCalls[0].mcpServers).toHaveLength(1)
    expect((bridge as any).getOrCreateSession("ses-tools-refresh").acpSessionId).toBe(firstId)
    expect((bridge as any).getOrCreateSession("ses-tools-refresh").proc).toBe(procInstance)
    await bridge.disposeAll()
  })

  test("quotaBucketForModel maps models to their upstream quota pools", () => {
    expect(quotaBucketForModel("claude-opus-5-5")).toBe("claude-gpt")
    expect(quotaBucketForModel("claude-sonnet-5-5")).toBe("claude-gpt")
    expect(quotaBucketForModel("claude-opus-5-5-medium")).toBe("claude-gpt")
    expect(quotaBucketForModel("gpt-oss-120b-medium")).toBe("claude-gpt")
    expect(quotaBucketForModel("gemini-4-neon")).toBe("gemini")
    expect(quotaBucketForModel("gemini-4-hydrogen-high")).toBe("gemini")
    expect(quotaBucketForModel("gemini-pro-orchestrator-neon")).toBe("gemini")
    expect(quotaBucketForModel("gemini-3.8-flash")).toBe("gemini")
    expect(quotaBucketForModel("some-future-model")).toBe("other")
    expect(quotaBucketForModel("")).toBe("other")
  })

  test("quota trip on claude blocks its pool but preserves the session; gemini proceeds immediately", async () => {
    const factoryCalls: any[] = []
    let failNextPrompt: Error | undefined = new Error(
      "API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached",
    )
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[], setModels: [] as string[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-quota-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async (sid: string, modelId: string) => {
          state.setModels.push(modelId)
        },
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async (_sid: string, prompt: any[]) => {
          state.prompts.push(prompt)
          if (failNextPrompt) {
            const err = failNextPrompt
            failNextPrompt = undefined
            throw err
          }
          return { stopReason: "end_turn" }
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
        _state: state,
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => makeFakeProc(),
    })

    // Turn 1 on claude-opus-5-5 hits pool quota.
    const lmClaude = bridge.createLanguageModel("claude-opus-5-5")
    const res1 = await lmClaude.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello claude" }] }],
      headers: { "x-opencode-session-id": "ses-quota-1", "x-opencode-request-kind": "primary" },
    } as any)
    const parts1 = await readAllParts(res1.stream)
    expect(parts1.at(-1)?.error?.message).toContain("quota")
    expect(factoryCalls.length).toBe(1)

    // Proc, session id, and storage all survive a pool-quota halt.
    const s = (bridge as any).getOrCreateSession("ses-quota-1")
    expect(s.proc).toBe(factoryCalls[0])
    expect(s.proc.isClosed).toBe(false)
    expect(s.acpSessionId).toBe("acp-quota-1")
    expect(factoryCalls[0].disposed).toBe(false)
    expect(await (bridge as any).runStorageGet("ses-quota-1")).toBe("acp-quota-1")

    // Same-pool retry is gated without spawning or prompting.
    const promptsBefore = factoryCalls[0]._state.prompts.length
    const lmSonnet = bridge.createLanguageModel("claude-sonnet-5-5")
    await expect(lmSonnet.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello sonnet" }] }],
      headers: { "x-opencode-session-id": "ses-quota-1", "x-opencode-request-kind": "primary" },
    } as any)).rejects.toThrow("cooldown active")
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0]._state.prompts.length).toBe(promptsBefore)

    // Other pool proceeds immediately on the SAME live session.
    const lmGemini = bridge.createLanguageModel("gemini-4-hydrogen")
    const resOk = await lmGemini.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello gemini" }] }],
      headers: { "x-opencode-session-id": "ses-quota-1", "x-opencode-request-kind": "primary" },
    } as any)
    const okParts = await readAllParts(resOk.stream)
    expect(okParts.some((p) => p.type === "error")).toBe(false)
    expect(okParts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(factoryCalls.length).toBe(1)
    expect((bridge as any).getOrCreateSession("ses-quota-1").proc).toBe(factoryCalls[0])
    expect(factoryCalls[0]._state.prompts.length).toBe(promptsBefore + 1)
    expect(factoryCalls[0]._state.setModels).toContain("gemini-4-hydrogen-high")
    await bridge.disposeAll()
  })

  test("fatal 403 trips the global breaker and tears the session down", async () => {
    const factoryCalls: any[] = []
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-fatal-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        killImmediate: () => {
          state.closed = true
        },
        prompt: async () => {
          throw new Error("API error (attempt 1): PERMISSION_DENIED (code 403): access denied")
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => makeFakeProc(),
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-fatal-1", "x-opencode-request-kind": "primary" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.at(-1)?.error?.message).toContain("PERMISSION_DENIED")

    // Global path kills the proc, clears the session id + storage.
    const s = (bridge as any).getOrCreateSession("ses-fatal-1")
    expect(s.proc).toBeUndefined()
    expect(s.acpSessionId).toBeUndefined()
    expect(factoryCalls[0].isClosed).toBe(true)
    expect(await (bridge as any).runStorageGet("ses-fatal-1")).toBeUndefined()

    // Global cooldown blocks every pool — the turn never reaches prompt.
    await expect(bridge.createLanguageModel("claude-opus-5-5").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello again" }] }],
      headers: { "x-opencode-session-id": "ses-fatal-1", "x-opencode-request-kind": "primary" },
    } as any)).rejects.toThrow("cooldown active")
    expect(factoryCalls.length).toBe(1)
    await bridge.disposeAll()
  })

  test("sanitizes cross-provider parts safely", () => {
    const nonAcpMsgs = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            name: "acp_bash",
            input: { command: "ls" },
            providerExecuted: true,
            providerMetadata: { "antigravity-acp": { acp: true } },
          },
        ],
      },
    ]
    sanitizeForNonAcpModel(nonAcpMsgs)
    expect(nonAcpMsgs[0].content[0].type).toBe("text")

    const acpMsgs = [
      {
        role: "assistant",
        content: [
          { type: "compaction", text: "Summary" },
          { type: "effort", value: "high" },
        ],
      },
    ]
    sanitizeForAcpModel(acpMsgs)
    expect(acpMsgs[0].content).toHaveLength(1)
    expect(acpMsgs[0].content[0].type).toBe("text")
  })
})

describe("CodeRabbit review findings: races, handoffs, scrubbing, budgets", () => {
  const SESSION_KEY_PREFIX = "antigravity-acp:session:"

  function makeIdleFakeProc(onPrompt?: (prompt: any[]) => Promise<any>) {
    const state = {
      disposed: false,
      closed: false,
      prompts: [] as any[],
      setModels: [] as string[],
    }
    const fake: any = {
      get disposed() {
        return state.disposed
      },
      get isClosed() {
        return state.closed
      },
      initialize: async () => ({}),
      authenticate: async () => ({}),
      newSession: async () => ({ sessionId: `acp-test-${Math.random().toString(36).slice(2, 8)}` }),
      resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
      setModel: async (_sid: string, modelId: string) => {
        state.setModels.push(modelId)
      },
      setMode: async () => {},
      setConfigOption: async () => {},
      closeSession: async () => {},
      notifyCancel: () => {},
      cancel: async () => {},
      prompt: async (_sid: string, prompt: any[]) => {
        state.prompts.push(prompt)
        if (onPrompt) return onPrompt(prompt)
        return { stopReason: "end_turn" }
      },
      dispose: async () => {
        state.disposed = true
        state.closed = true
      },
      _state: state,
    }
    return fake
  }

  test("finding 1: a start during a reset waits for its cleanup before reading storage", async () => {
    const events: string[] = []
    const SESSION_ID = "ses-race-barrier"
    const SESSION_KEY = `${SESSION_KEY_PREFIX}${SESSION_ID}`
    let releaseRemove!: () => void
    const removeGate = new Promise<void>((r) => {
      releaseRemove = r
    })
    const ctx = makeMockCtx({ [SESSION_KEY]: "acp-stale" })
    const rawGet = ctx.storage.get.bind(ctx.storage)
    const rawRemove = ctx.storage.remove.bind(ctx.storage)
    ctx.storage.get = ((key: string) => {
      if (String(key) === SESSION_KEY) events.push(`get:${key}`)
      return rawGet(key)
    }) as any
    ctx.storage.remove = ((key: string) => {
      if (String(key) !== SESSION_KEY) return rawRemove(key)
      return Effect.promise(async () => {
        events.push(`remove-start:${key}`)
        await removeGate
        events.push(`remove-end:${key}`)
        await Effect.runPromise(rawRemove(key) as Effect.Effect<unknown>)
      }) as any
    }) as any

    const factoryCalls: any[] = []
    let openInit!: () => void
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
      createProc: () => {
        const callIndex = factoryCalls.length
        const state = { disposed: false, closed: false }
        let resolveInit!: () => void
        const gate = new Promise<void>((r) => {
          resolveInit = r
        })
        if (callIndex === 0) openInit = () => resolveInit()
        const fake: any = {
          get disposed() {
            return state.disposed
          },
          get isClosed() {
            return state.closed
          },
          initialize: () => (callIndex === 0 ? gate : Promise.resolve()),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-race-${callIndex}` }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => ({ stopReason: "end_turn" }),
          dispose: async () => {
            state.disposed = true
            state.closed = true
          },
        }
        factoryCalls.push(fake)
        return fake
      },
    })

    // Start 1 parks at initialize; a reset invalidates it mid-flight.
    const s = (bridge as any).getOrCreateSession(SESSION_ID)
    const staleP = (bridge as any).ensureAcpSession(s)
    await waitFor(() => factoryCalls.length === 1)
    const resetP = bridge.softResetForHandoff(SESSION_ID)
    openInit()
    await expect(staleP).rejects.toThrow("superseded")
    const startP = (bridge as any).ensureAcpSession(s)
    await new Promise((r) => setTimeout(r, 50))
    // The new start is parked on the reset barrier: no second spawn, and storage hasn't been read yet.
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0].disposed).toBe(true)
    expect(events.filter((e) => e === `get:${SESSION_KEY}`).length).toBe(0)
    expect(events).toContain(`remove-start:${SESSION_KEY}`)
    // Release cleanup; the new start may now read storage and spawn fresh.
    releaseRemove()
    const ensured = await startP
    await resetP
    expect(factoryCalls.length).toBe(2)
    expect(ensured.proc).toBe(factoryCalls[1])
    expect((bridge as any).getOrCreateSession(SESSION_ID).proc).toBe(factoryCalls[1])
    const readIdx = events.findIndex((e) => e === `get:${SESSION_KEY}`)
    const removeEndIdx = events.indexOf(`remove-end:${SESSION_KEY}`)
    expect(removeEndIdx).toBeGreaterThanOrEqual(0)
    expect(readIdx).toBeGreaterThan(removeEndIdx)
    await bridge.disposeAll()
  })

  test("finding 2: concurrent cooldown loads share one in-flight read", async () => {
    const getCalls: string[] = []
    let releaseReads!: () => void
    const readGate = new Promise<void>((r) => {
      releaseReads = r
    })
    const ctx = makeMockCtx({
      "antigravity-acp:cooldown:global": { until: Date.now() + 60_000, reason: "test-quota" },
    })
    const rawGet = ctx.storage.get.bind(ctx.storage)
    ctx.storage.get = ((key: string) => {
      getCalls.push(String(key))
      return Effect.promise(async () => {
        await readGate
        return await Effect.runPromise(rawGet(key))
      }) as any
    }) as any
    let spawns = 0
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
      createProc: (() => {
        spawns++
        throw new Error("must not spawn during cooldown")
      }) as any,
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const send = (sessionID: string) =>
      lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        headers: { "x-opencode-session-id": sessionID, "x-opencode-request-kind": "primary" },
      } as any).then((res) => readAllParts(res.stream))
    const both = Promise.allSettled([send("ses-shared-a"), send("ses-shared-b")])
    await new Promise((r) => setTimeout(r, 50))
    // Both wait on the same in-flight load: no proc spawned while hydrating.
    expect(spawns).toBe(0)
    releaseReads()
    for (const turn of await both) expect(String((turn as PromiseRejectedResult).reason)).toContain("cooldown active")
    // Exactly one read pass over the cooldown keys (legacy + 4 buckets).
    expect(getCalls.filter((k) => k.startsWith("antigravity-acp:cooldown")).length).toBe(5)
    await bridge.disposeAll()
  })

  test("finding 4: a fresh session replacing a lost one triggers text handoff on first turn", async () => {
    const SESSION_ID = "ses-handoff-lost"
    const ctx = makeMockCtx({ [`antigravity-acp:session:${SESSION_ID}`]: "acp-stale" })
    let captured: any[] | undefined
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
      createProc: () => {
        const fake = makeIdleFakeProc((prompt) => {
          captured = [...(captured ?? []), ...prompt]
          return Promise.resolve({ stopReason: "end_turn" })
        })
        fake.resumeSession = async () => {
          throw Object.assign(new Error("session gone"), { acpCode: -32002 })
        }
        return fake as any
      },
    })
    const acpPrompt = [
      { role: "user", content: [{ type: "text", text: "First ACP question" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "ACP answer one" }],
        providerOptions: { "antigravity-acp": { acp: true } },
      },
      { role: "user", content: [{ type: "text", text: "Back to ACP now" }] },
    ] as any
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({ prompt: acpPrompt, headers: { "x-opencode-session-id": SESSION_ID, "x-opencode-request-kind": "primary" } } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    const head = (captured ?? []).map((b) => b.text).join("\n")
    expect(head).toContain(HANDOFF_HEADER)
    expect(head).toContain("First ACP question")
    expect(head).toContain("ACP answer one")
    expect((captured ?? [])[(captured ?? []).length - 1].text).toBe("Back to ACP now")
    // The flag is consumed by the first real turn.
    expect((bridge as any).getOrCreateSession(SESSION_ID).pendingFreshHandoff).toBeFalsy()
    await bridge.disposeAll()

    // Control: resume succeeds → no flag, raw thin prompt.
    let captured2: any[] | undefined
    const ctx2 = makeMockCtx({ "antigravity-acp:session:ses-handoff-ok": "acp-live" })
    const bridge2 = new SessionBridgeManager(ctx2, "/tmp/acp-test-dir", {
      createProc: () => {
        const fake = makeIdleFakeProc((prompt) => {
          captured2 = prompt
          return Promise.resolve({ stopReason: "end_turn" })
        })
        return fake as any
      },
    })
    const lm2 = bridge2.createLanguageModel("gemini-4-neon")
    const res2 = await lm2.doStream({
      prompt: acpPrompt,
      headers: { "x-opencode-session-id": "ses-handoff-ok", "x-opencode-request-kind": "primary" },
    } as any)
    await readAllParts(res2.stream)
    expect(captured2).toHaveLength(1)
    expect(JSON.stringify(captured2)).not.toContain(HANDOFF_HEADER)
    await bridge2.disposeAll()
  })

  test("finding 5: file parts accept data URIs and raw inline base64, reject URLs/paths/plain text", () => {
    const rawB64 = Buffer.from("x".repeat(48)).toString("base64")
    expect(rawB64.length % 4).toBe(0)
    const paddedB64 = Buffer.from("y".repeat(47)).toString("base64")
    expect(paddedB64).toContain("=")
    const blocks = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "file", data: `data:image/png;base64,${rawB64}`, mediaType: "image/png", filename: "a.png" },
            { type: "file", data: rawB64, mediaType: "image/png", filename: "b.png" },
            { type: "file", data: paddedB64, mediaType: "image/png", filename: "b2.png" },
            { type: "file", data: "https://example.com/i.png", mediaType: "image/png", filename: "c.png" },
            { type: "file", data: "http://example.com/i.png", mediaType: "image/png", filename: "c2.png" },
            { type: "file", data: "/tmp/i.png", mediaType: "image/png", filename: "d.png" },
            { type: "file", data: "hello", mediaType: "text/plain", filename: "e.txt" },
          ],
        },
      ] as any,
    )
    const images = blocks.filter((b) => b.type === "image")
    expect(images).toHaveLength(3)
    expect(images.map((b: any) => b.mimeType)).toEqual(["image/png", "image/png", "image/png"])
    const texts = blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as any).text)
      .join("\n")
    expect(texts).toContain("[Attached file: c.png")
    expect(texts).toContain("[Attached file: c2.png")
    expect(texts).toContain("[Attached file: d.png")
    expect(texts).toContain("[Attached file: e.txt")
    expect(JSON.stringify(blocks)).not.toContain("https://example.com")
  })

  test("finding 6: follow-up turn waits for a cancelled prompt to settle before sending a new prompt", async () => {
    const order: string[] = []
    let resolveFirst!: (v: any) => void
    const factoryCalls: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => {
        const fake: any = {
          get isClosed() {
            return false
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-settle-1" }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => {
            if (order.length === 0) {
              order.push("p1-sent")
              const v = await new Promise<any>((r) => {
                resolveFirst = r
              })
              order.push("p1-settled")
              return v
            }
            order.push("p2-sent")
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }
        factoryCalls.push(fake)
        return fake
      },
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const sid = "ses-settle-order"
    const r1 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "one" }] }],
      headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
    } as any)
    await waitFor(() => order.length === 1)
    // Turn 2 starts while turn 1's prompt is still unsettled server-side.
    const p2 = lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "two" }] }],
      headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
    } as any)
    await new Promise((r) => setTimeout(r, 100))
    expect(order).toEqual(["p1-sent"])
    expect(factoryCalls.length).toBe(1)
    resolveFirst({ stopReason: "end_turn" })
    const r2 = await p2
    const parts2 = await readAllParts(r2.stream)
    expect(parts2.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(order).toEqual(["p1-sent", "p1-settled", "p2-sent"])
    expect(factoryCalls.length).toBe(1)
    // The superseded turn's stream terminates with an error part instead of
    // hanging forever (regression: interrupt used to orphan the controller).
    const r1parts = await readAllParts(r1.stream)
    expect(r1parts.some((p) => p.type === "error")).toBe(true)
    await bridge.disposeAll()
  })

  test("finding 6: wedged prompt is torn down after the settle timeout so the next turn starts fresh", async () => {
    const factoryCalls: any[] = []
    let promptCalls = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => {
        const state = { disposed: false, closed: false }
        const fake: any = {
          get disposed() {
            return state.disposed
          },
          get isClosed() {
            return state.closed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-hang-${factoryCalls.length}` }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => {
            promptCalls++
            if (promptCalls === 1) {
              // Only the very first prompt wedges forever: the replacement
              // proc must answer normally so the follow-up turn can finish.
              await new Promise(() => {})
            }
            return { stopReason: "end_turn" }
          },
          dispose: async () => {
            state.disposed = true
            state.closed = true
          },
        }
        factoryCalls.push(fake)
        return fake
      },
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const sid = "ses-settle-hang"
    const r1 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "one" }] }],
      headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
    } as any)
    void readAllParts(r1.stream).catch(() => {})
    const t0 = Date.now()
    const r2 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "two" }] }],
      headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
    } as any)
    const parts2 = await readAllParts(r2.stream)
    // Bounded wait (not forever): the wedged proc is torn down and replaced.
    expect(Date.now() - t0).toBeLessThan(10000)
    expect(parts2.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(factoryCalls.length).toBe(2)
    expect(factoryCalls[0].disposed).toBe(true)
    expect((bridge as any).getOrCreateSession(sid).proc).toBe(factoryCalls[1])
    await bridge.disposeAll()
  }, 15000)

  test("finding 7: a history with only a local status notice never suppresses the handoff", () => {
    // A history containing only a localStatus-marked cooldown notice is skipped:
    // neither a foreign handoff nor an ACP checkpoint.
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Antigravity ACP cooldown active (12s remaining)",
              providerMetadata: { "antigravity-acp": { localStatus: true } },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "now?" }] },
      ] as any),
    ).toBe(false)
  })

  test("finding 10: context snapshot rebuilds when descriptions or schemas change", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    const inputA = {
      description: "does A",
      input: { type: "object", properties: { x: { type: "string" } } },
    }
    bridge.updateContextSnapshot("sess-sig", {
      systemText: "",
      agent: "build",
      tools: { mytool: inputA },
    } as any)
    const snapA = (bridge as any).sessions.get("sess-sig").contextSnapshot
    expect(snapA.mcpDescriptors).toHaveLength(1)
    expect(snapA.mcpDescriptors[0].description).toBe("does A")
    // Same keys, new description → must rebuild (old signature ignored it).
    bridge.updateContextSnapshot("sess-sig", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "does B", input: inputA.input } },
    } as any)
    const snapB = (bridge as any).sessions.get("sess-sig").contextSnapshot
    expect(snapB).not.toBe(snapA)
    expect(snapB.mcpDescriptors[0].description).toBe("does B")
    // Same keys + description, new schema → must rebuild.
    const inputC = { type: "object", properties: { y: { type: "number" } } }
    bridge.updateContextSnapshot("sess-sig", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "does B", input: inputC } },
    } as any)
    const snapC = (bridge as any).sessions.get("sess-sig").contextSnapshot
    expect(snapC).not.toBe(snapB)
    expect(snapC.mcpDescriptors[0].inputSchema).toEqual(inputC)
    // Identical input → no rebuild (same snapshot object).
    bridge.updateContextSnapshot("sess-sig", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "does B", input: inputC } },
    } as any)
    expect((bridge as any).sessions.get("sess-sig").contextSnapshot).toBe(snapC)
    await bridge.disposeAll()
  })

  test("finding 11: buildAgySpawnEnv scrubs case-insensitively on win32 only", () => {
    const src = {
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal",
      gemini_api_key: "k",
      GOOGLE_api_KEY: "g",
      OTHER: "x",
    } as any
    const win = buildAgySpawnEnv(src, "win32")
    expect(win.gemini_api_key).toBeUndefined()
    expect(win["GOOGLE_api_KEY"]).toBeUndefined()
    expect(win.OTHER).toBe("x")
    const nix = buildAgySpawnEnv(src, "linux")
    // Exact match on Unix: mixed-case keys survive.
    expect(nix.gemini_api_key).toBe("k")
    expect(nix["GOOGLE_api_KEY"]).toBe("g")
    // Non-OAuth methods are untouched even on win32.
    const keyWin = buildAgySpawnEnv(
      { ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key", gemini_api_key: "k" } as any,
      "win32",
    )
    expect(keyWin.gemini_api_key).toBe("k")
  })
})

describe("Remaining fixes regression", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("/9j/ JPEG base64 accepted, filesystem paths rejected", () => {
    // Real JPEG base64 starts with /9j/ — must be accepted as inline image bytes.
    const jpegB64 = "/9j/" + "A".repeat(28)
    expect(jpegB64.length).toBe(32)
    expect(jpegB64.length % 4).toBe(0)
    const blocks = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "file", data: jpegB64, mediaType: "image/png", filename: "photo.jpg" },
            { type: "file", data: "/tmp/foo.png", mediaType: "image/png", filename: "a.png" },
            { type: "file", data: "/Users/a/b.png", mediaType: "image/png", filename: "b.png" },
            { type: "file", data: "./img.png", mediaType: "image/png", filename: "c.png" },
            { type: "file", data: "file:///tmp/x.png", mediaType: "image/png", filename: "d.png" },
            { type: "file", data: "https://example.com/i.png", mediaType: "image/png", filename: "e.png" },
          ],
        },
      ] as any,
    )
    const images = blocks.filter((b) => b.type === "image")
    expect(images).toHaveLength(1)
    expect((images[0] as any).data).toBe(jpegB64)
    const text = blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as any).text)
      .join("\n")
    expect(text).toContain("[Attached file: a.png")
    expect(text).toContain("[Attached file: b.png")
    expect(text).toContain("[Attached file: c.png")
    expect(text).toContain("[Attached file: d.png")
    expect(text).toContain("[Attached file: e.png")
    expect(JSON.stringify(blocks)).not.toContain("/tmp/foo.png")
    expect(JSON.stringify(blocks)).not.toContain("https://example.com")
  })

  test("local cooldown notices create neither foreign handoff nor ACP checkpoint", async () => {
    const local = (text: string) => ({
      role: "assistant",
      content: [
        { type: "text", text, providerMetadata: { "antigravity-acp": { localStatus: true } } },
      ],
    })
    const acpReply = (text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
      providerOptions: { "antigravity-acp": { acp: true } },
    })
    const foreign = (text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
    })
    const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })

    // Local-only: skipped entirely → no handoff.
    expect(hasUnseenNonAcpAssistantHistory([user("hi"), local("cooldown 12s"), user("now?")] as any)).toBe(false)
    // ACP + local: local is not a foreign turn → no handoff.
    expect(
      hasUnseenNonAcpAssistantHistory([user("a"), acpReply("acp one"), local("cooldown"), user("b")] as any),
    ).toBe(false)
    // Foreign + local: real foreign turn still triggers handoff (local doesn't suppress it).
    expect(
      hasUnseenNonAcpAssistantHistory([user("a"), foreign("spark reply"), local("cooldown"), user("b")] as any),
    ).toBe(true)
    // Local must not count as an ACP checkpoint hiding an earlier foreign turn.
    expect(
      hasUnseenNonAcpAssistantHistory([user("a"), foreign("spark reply"), local("cooldown"), user("back")] as any),
    ).toBe(true)
  })
})

describe("CodeRabbit final 8 findings", () => {
  test("fileData rejects path-shaped and bad data-URI payloads, accepts /9j/ JPEG", () => {
    const blocks = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            {
              type: "file",
              data: "/workspace/assets/screenshots/abcdef",
              mediaType: "image/png",
              filename: "path.png",
            },
            {
              type: "file",
              data: "data:image/png;base64,not base64!",
              mediaType: "image/png",
              filename: "bad.png",
            },
            { type: "file", data: `/9j/${"A".repeat(28)}`, mediaType: "image/png", filename: "photo.jpg" },
          ],
        },
      ] as any,
    )
    const images = blocks.filter((b) => b.type === "image")
    expect(images).toHaveLength(1)
    expect((images[0] as any).data).toBe(`/9j/${"A".repeat(28)}`)
    const text = blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as any).text)
      .join("\n")
    expect(text).toContain("[Attached file: path.png")
    expect(text).toContain("[Attached file: bad.png")
    expect(JSON.stringify(blocks)).not.toContain("/workspace/assets/screenshots/abcdef")
    expect(JSON.stringify(blocks)).not.toContain("not base64!")
  })

  test("the handoff skips local status replies", () => {
    const handoff = buildHandoff(
      [
        { role: "user", content: [{ type: "text", text: "first q" }] },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Antigravity ACP cooldown active (60s remaining)",
              providerMetadata: { "antigravity-acp": { localStatus: true } },
            },
          ],
        } as any,
        { role: "assistant", content: [{ type: "text", text: "real foreign answer" }] } as any,
        { role: "user", content: [{ type: "text", text: "continue in ACP" }] },
      ] as any,
      140_000,
    )
    const transcript = handoff.parts.join("\n")
    expect(transcript).toContain("real foreign answer")
    expect(transcript).not.toContain("cooldown active")
    expect((handoff.request.at(-1) as any).text).toBe("continue in ACP")
  })

  test("cooldown recheck after settlingPrompt blocks tripped pool, other pools proceed", async () => {
    const promptCalls: string[] = []
    const makeProc = () => {
      const fake: any = {
        get isClosed() {
          return false
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-recheck-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async () => {
          promptCalls.push("prompt")
          return { stopReason: "end_turn" }
        },
        dispose: async () => {},
      }
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => makeProc() as any,
    })
    const sid = "ses-recheck-1"
    const s = (bridge as any).getOrCreateSession(sid)
    // Install a live proc so ensureAcpSession joins immediately.
    const proc = makeProc()
    s.proc = proc
    s.acpSessionId = "acp-recheck-1"
    ;(bridge as any).activeProcs.add(proc)
    // Controlled settling barrier: the follow-up must wait on it.
    let releaseSettling!: () => void
    const gate = new Promise<void>((r) => {
      releaseSettling = r
    })
    s.settlingPrompt = gate

    const lmGemini = bridge.createLanguageModel("gemini-4-neon")
    const p2 = lmGemini.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "follow-up gemini" }] }],
      headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
    } as any).catch((error) => error)
    await new Promise((r) => setTimeout(r, 50))
    // Still waiting on the barrier: no prompt yet.
    expect(promptCalls).toHaveLength(0)
    // The settling prompt trips the gemini pool breaker while we wait.
    ;(bridge as any).tripCircuitBreaker("RESOURCE_EXHAUSTED (code 429)", "gemini")
    releaseSettling()
    expect((await p2).message).toContain("cooldown active")
    expect(promptCalls).toHaveLength(0)

    // Unrelated pool proceeds on the same live session.
    const lmClaude = bridge.createLanguageModel("claude-opus-5-5")
    const r3 = await lmClaude.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello claude" }] }],
      headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
    } as any)
    const parts3 = await readAllParts(r3.stream)
    expect(parts3.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(promptCalls).toHaveLength(1)
    await bridge.disposeAll()
  })

  test("a delete during setModel ends the request without prompting or spawning agy again", async () => {
    const promptCalls: string[] = []
    let bridgeRef: any
    const factoryCalls: any[] = []
    const makeProc = (idx: number) => {
      const fake: any = {
        get isClosed() {
          return false
        },
        _idx: idx,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: `acp-reval-${idx}` }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {
          if (idx === 0) {
            await bridgeRef.deleteSession("ses-reval-1")
          }
        },
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async () => {
          promptCalls.push(`prompt-${idx}`)
          return { stopReason: "end_turn" }
        },
        dispose: async () => {},
      }
      factoryCalls.push(fake)
      return fake
    }
    let n = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: () => makeProc(n++),
    })
    bridgeRef = bridge
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const request = lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-reval-1", "x-opencode-request-kind": "primary" },
    } as any)
    await expect(request).rejects.toThrow("superseded")
    expect(factoryCalls.length).toBe(1)
    expect(promptCalls).toEqual([])
    await bridge.disposeAll()
  })
})

describe("Token/context window usage reporting", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  function makeUsageBridge(promptImpl: (onUpdate: any) => (sid: string, prompt: any[]) => Promise<any>) {
    let onUpdateRef: any
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: ({ onUpdate }) => {
        onUpdateRef = onUpdate
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-usage-1" }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: promptImpl(onUpdate),
          dispose: async () => {},
        } as any
      },
    })
    return { bridge, getOnUpdate: () => onUpdateRef }
  }

  test("a) session/prompt usage wins over usage_update (used:0 and used=input+output)", async () => {
    const fullUsage = {
      inputTokens: 1000,
      outputTokens: 200,
      cachedReadTokens: 300,
      cachedWriteTokens: 100,
      thoughtTokens: 50,
      totalTokens: 1200,
    }
    for (const used of [0, 1200]) {
      const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used })
        return { stopReason: "end_turn", usage: { ...fullUsage } }
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": `ses-usage-a-${used}`, "x-opencode-request-kind": "primary" },
      } as any)
      const parts = await readAllParts(res.stream)
      const finish = parts.find((p) => p.type === "finish")
      expect(finish).toBeDefined()
      expect(finish.usage.inputTokens.total).toBe(1000)
      expect(finish.usage.outputTokens.total).toBe(200)
      expect(finish.usage.outputTokens.text).toBe(150)
      expect(finish.usage.outputTokens.reasoning).toBe(50)
      expect(finish.usage.inputTokens.cacheRead).toBe(300)
      expect(finish.usage.inputTokens.cacheWrite).toBe(100)
      expect(finish.usage.inputTokens.noCache).toBe(600)
      await bridge.disposeAll()
    }

    // snake_case variant
    const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 0 })
      return {
        stopReason: "end_turn",
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cached_read_tokens: 300,
          cached_write_tokens: 100,
          thought_tokens: 50,
          total_tokens: 1200,
        },
      }
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-usage-a-snake", "x-opencode-request-kind": "primary" },
    } as any)
    const parts = await readAllParts(res.stream)
    const finish = parts.find((p) => p.type === "finish")
    expect(finish.usage.inputTokens.total).toBe(1000)
    expect(finish.usage.outputTokens.text).toBe(150)
    expect(finish.usage.inputTokens.noCache).toBe(600)
    await bridge.disposeAll()
  })

  test("b) usage_update used as fallback when prompt omits usage; used:0 ignored", async () => {
    // Fallback: used > 0
    {
      const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used: 4567 })
        return { stopReason: "end_turn" }
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": "ses-usage-b-fallback", "x-opencode-request-kind": "primary" },
      } as any)
      const parts = await readAllParts(res.stream)
      const finish = parts.find((p) => p.type === "finish")
      expect(finish.usage.inputTokens.total).toBe(4567)
      await bridge.disposeAll()
    }
    // Ignored: used = 0
    {
      const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used: 0 })
        return { stopReason: "end_turn" }
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": "ses-usage-b-zero", "x-opencode-request-kind": "primary" },
      } as any)
      const parts = await readAllParts(res.stream)
      const finish = parts.find((p) => p.type === "finish")
      expect(finish.usage.inputTokens.total).toBeUndefined()
      await bridge.disposeAll()
    }
  })

  test("c) lastContextUsed cleared at start of new turn (no bleed into turn 2)", async () => {
    let calls = 0
    const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
      calls++
      if (calls === 1) {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used: 9999 })
        return { stopReason: "end_turn" }
      }
      return { stopReason: "end_turn" }
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const sid = "ses-usage-c"
    const res1 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "turn one" }] }],
      headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
    } as any)
    const parts1 = await readAllParts(res1.stream)
    expect(parts1.find((p) => p.type === "finish")?.usage.inputTokens.total).toBe(9999)

    const res2 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "turn two" }] }],
      headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
    } as any)
    const parts2 = await readAllParts(res2.stream)
    expect(parts2.find((p) => p.type === "finish")?.usage.inputTokens.total).toBeUndefined()
    await bridge.disposeAll()
  })
})

describe("Antigravity questions via OpenCode's question tool", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  // Captured from `agy acp` 1.5.13 (single + multi-select), plus a free-form
  // question and Go's lexicographic key order.
  const agyForm = {
    mode: "form",
    message: "The agent has 3 questions.",
    requestedSchema: {
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "What is your favorite color?",
          oneOf: [
            { const: "1", title: "(Recommended) Blue" },
            { const: "2", title: "Red" },
          ],
        },
        q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: What is your favorite color?" },
        q10_other: { type: "string", title: "Anything else?" },
        q2: {
          type: "array",
          title: "Which pets?",
          items: {
            anyOf: [
              { const: "1", title: "Cat" },
              { const: "2", title: "Dog, small" },
            ],
          },
        },
        q2_other: { type: "string", title: "Other", description: "Optional free-form answer to: Which pets?" },
      },
    },
  }

  test("maps agy ask_question forms to OpenCode questions and answers back", () => {
    const bridged = elicitationToQuestions(agyForm)!
    expect(bridged.questions).toEqual([
      {
        header: "Question 1",
        question: "What is your favorite color?",
        options: [
          { label: "(Recommended) Blue", description: "" },
          { label: "Red", description: "" },
        ],
      },
      {
        header: "Question 2",
        question: "Which pets?",
        options: [
          { label: "Cat", description: "" },
          { label: "Dog, small", description: "" },
        ],
        multiple: true,
      },
      { header: "Question 3", question: "Anything else?", options: [] },
    ])
    expect(bridged.respond([["Red"], ["Cat", "Dog, small", "a fish"], ["no"]])).toEqual({
      q1: "2",
      q2: ["1", "2"],
      q2_other: "a fish",
      q10_other: "no",
    })
    // OpenCode semantics: typed text replaces a single choice.
    expect(bridged.respond([["Purple"], [], []])).toEqual({ q1_other: "Purple" })
  })

  test("declines forms it cannot ask", () => {
    expect(elicitationToQuestions({ mode: "url", url: "https://example.com" })).toBeUndefined()
    expect(
      elicitationToQuestions({ requestedSchema: { type: "object", properties: { x: { type: "object" } } } }),
    ).toBeUndefined()
  })

  test("parses OpenCode question tool output with labels that contain commas", () => {
    const questions = elicitationToQuestions(agyForm)!.questions
    const text =
      'User has answered your questions: "What is your favorite color?"="Unanswered", ' +
      '"Which pets?"="Dog, small, a fish, really", "Anything else?"="yes, \\"quoted\\"". ' +
      "You can now continue with the user's answers in mind."
    expect(parseQuestionToolAnswers(text, questions)).toEqual([[], ["Dog, small", "a fish, really"], ['yes, \\"quoted\\"']])
    expect(parseQuestionToolAnswers("something else", questions)).toBeUndefined()
  })

  function makeQuestionBridge(
    withQuestionTool = true,
    beforeAsk?: (onUpdate: (sid: string, update: AcpSessionUpdate) => void, sid: string) => void,
  ) {
    const responses: any[] = []
    let releasePrompt!: () => void
    const promptDone = new Promise<void>((r) => (releasePrompt = r))
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", {
      createProc: ({ onUpdate, onElicitation }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-question" }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          closeSession: async () => {},
          dispose: async () => {},
          prompt: async (sessionId: string) => {
            if (beforeAsk) beforeAsk(onUpdate!, sessionId)
            else
              onUpdate?.(sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: "ask",
                kind: "other",
                status: "in_progress",
                rawInput: { questions: [{ question: "What is your favorite color?" }] },
              })
            responses.push(await onElicitation!(agyForm))
            onUpdate?.(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "ask", status: "completed" })
            onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Thanks" } })
            releasePrompt()
            return { stopReason: "end_turn" }
          },
        }) as any,
    })
    const SESSION = "ses-question"
    bridge.updateContextSnapshot(SESSION, {
      systemText: "",
      agent: "build",
      tools: withQuestionTool ? { question: { description: "Ask", input: {} } } : {},
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": SESSION, "x-opencode-request-kind": "primary" }
    const user = { role: "user", content: [{ type: "text", text: "Ask me" }] }
    return { bridge, lm, headers, user, responses, promptDone }
  }

  test("asks through OpenCode's question tool and answers the elicitation", async () => {
    const { bridge, lm, headers, user, responses } = makeQuestionBridge()
    const first = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)

    // agy's own open ask_question call is closed so the question can be dispatched.
    expect(first.find((p) => p.type === "tool-result")).toMatchObject({ toolCallId: "ask", isError: false })
    const call = first.find((p) => p.type === "tool-call" && p.toolName === "question")
    expect(JSON.parse(call.input).questions).toHaveLength(3)
    expect(first.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })

    const output =
      'User has answered your questions: "What is your favorite color?"="(Recommended) Blue", ' +
      '"Which pets?"="Cat", "Anything else?"="Unanswered". You can now continue with the user\'s answers in mind.'
    const second = await readAllParts(
      (
        await lm.doStream({
          prompt: [
            user,
            { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "question", input: {} }] },
            {
              role: "tool",
              content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "question", output: { type: "text", value: output } }],
            },
          ],
          headers,
        } as any)
      ).stream,
    )

    expect(responses).toEqual([{ action: "accept", content: { q1: "1", q2: ["1"] } }])
    // Updates for agy's settled ask_question call are ignored.
    expect(second.filter((p) => p.type === "tool-result")).toHaveLength(0)
    expect(second.find((p) => p.type === "text-delta")?.delta).toBe("Thanks")
    await bridge.disposeAll()
  })

  test("closes only agy's ask_question call and waits for other running tools", async () => {
    const { bridge, lm, headers, user } = makeQuestionBridge(true, (onUpdate, sid) => {
      onUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "ask",
        kind: "other",
        status: "in_progress",
        rawInput: { questions: [{ question: "What is your favorite color?" }] },
      })
      // Opened after ask_question, so "newest open call" alone would pick it.
      onUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "in_progress" })
      setTimeout(() => {
        onUpdate(sid, { sessionUpdate: "tool_call_update", toolCallId: "run", status: "completed", rawOutput: "done" })
      }, 100)
    })
    const parts = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    const results = parts.filter((p) => p.type === "tool-result")
    expect(results.map((p) => [p.toolCallId, p.isError])).toEqual([
      ["ask", false],
      ["run", false],
    ])
    expect(results[1].result).toBe("done")
    // The question is dispatched only after the other tool finished.
    const questionIndex = parts.findIndex((p) => p.type === "tool-call" && p.toolName === "question")
    expect(questionIndex).toBeGreaterThan(parts.indexOf(results[1]))
    await bridge.handleInterrupt("ses-question")
    await bridge.disposeAll()
  })

  test("cancels when the user dismisses the question", async () => {
    const { bridge, lm, headers, user, responses } = makeQuestionBridge()
    const first = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    const call = first.find((p) => p.type === "tool-call" && p.toolName === "question")
    await readAllParts(
      (
        await lm.doStream({
          prompt: [
            user,
            {
              role: "tool",
              content: [
                { type: "tool-result", toolCallId: call.toolCallId, toolName: "question", output: { type: "error-text", value: "dismissed" } },
              ],
            },
          ],
          headers,
        } as any)
      ).stream,
    )
    expect(responses).toEqual([{ action: "cancel" }])
    await bridge.disposeAll()
  })

  test("cancels without asking when the question tool is unavailable", async () => {
    const { bridge, lm, headers, user, responses, promptDone } = makeQuestionBridge(false)
    const parts = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    await promptDone
    expect(parts.find((p) => p.type === "tool-call" && p.toolName === "question")).toBeUndefined()
    expect(responses).toEqual([{ action: "cancel" }])
    await bridge.disposeAll()
  })

  test("never settles an unrelated native tool when the elicitation arrives first", async () => {
    // Elicitation arrives before agy's ask_question tool_call update, so only
    // an unrelated running tool is visible. The bridge must not fabricate that
    // tool's result; the question is still asked.
    const { bridge, lm, headers, user, responses } = makeQuestionBridge(true, (onUpdate, sid) => {
      onUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "in_progress" })
    })
    const parts = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    expect(parts.find((p) => p.type === "tool-call" && p.toolName === "question")).toBeDefined()
    expect(parts.find((p) => p.type === "tool-result" && p.toolCallId === "run")).toBeUndefined()
    await bridge.disposeAll()
    // Never answered: the elicitation is cancelled, not invented.
    expect(responses).toEqual([{ action: "cancel" }])
  })

  test("parses answers when a question title contains quotes", async () => {
    const { parseQuestionToolAnswers } = await import("../src/question-bridge.js")
    const questions = [
      { header: "Q", question: 'What does "foo" mean?', options: [{ label: "A", description: "" }] },
      { header: "Q", question: "Second?", options: [{ label: "B", description: "" }] },
    ]
    const text =
      'User has answered your questions: "What does "foo" mean?"="A", "Second?"="B". ' +
      "You can now continue with the user's answers in mind."
    expect(parseQuestionToolAnswers(text, questions)).toEqual([["A"], ["B"]])
  })

  test("respond refuses to accept an empty answer set", async () => {
    const { elicitationToQuestions } = await import("../src/question-bridge.js")
    const bridged = elicitationToQuestions(agyForm)!
    expect(bridged.respond([[], [], []])).toBeUndefined()
  })
})

describe("Mirroring agy's compaction", () => {
  test("a primary turn whose history shows a step agy's checkpoint replaced queues one compaction, other requests none", async () => {
    const store = agyStore([[5, 23, checkpointStep("ckpt", 5, "<summary>S</summary>", ["do it"])]])
    store.db.close()
    const compacts: unknown[] = []
    const ctx = makeMockCtx()
    ctx.session.compact = (input: unknown) => Effect.sync(() => void compacts.push(input))
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
      createProc: (options) => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: store.conversation }),
        setConfigOption: async () => {},
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        dispose: async () => {},
        prompt: async () => {
          options.onUpdate?.(store.conversation, { sessionUpdate: "agent_message_chunk", content: { text: "summary" } })
          options.onUpdate?.(store.conversation, { sessionUpdate: "usage_update", used: 1 })
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
    const reply = {
      role: "assistant",
      content: [{ type: "text", text: "done", providerOptions: { [ACP_PROVIDER_ID]: { agyStep: { line: store.conversation, id: "step-3" } } } }],
    }
    const turn = async (kind: string) => {
      const headers = { "x-opencode-session-id": "mirror", "x-opencode-request-kind": kind }
      await readAllParts((await lm.doStream({ prompt: [user("start"), reply, user("next")], headers } as any)).stream)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    try {
      await expect(lm.doStream({ prompt: [user("unclassified")] })).rejects.toThrow("request kind")
      await turn("compaction")
      await turn("generate")
      expect(bridge.hasSession("mirror")).toBeFalse()
      expect(compacts).toEqual([])
      await turn("primary")
      expect(compacts).toEqual([{ sessionID: "mirror", delivery: "queue" }])
    } finally {
      await bridge.disposeAll()
      fs.rmSync(store.dir, { recursive: true, force: true })
    }
  })
})

describe("Auxiliary session hooks, fallback title, parameterized data: URIs", () => {
  type Reg = { name: string; fn: (input: any) => any; opts?: any }

  async function withPluginHooks(body: (regs: Reg[]) => Promise<void>, storage?: Record<string, unknown>) {
    const regs: Reg[] = []
    const ctx: any = {
      ...makeMockCtx(storage),
      session: {
        get: () => Effect.succeed({ location: { directory: "/tmp/acp-test-dir" } }),
        update: () => Effect.void,
        hook: (name: string, fn: any, opts?: any) => (regs.push({ name, fn, opts }), Effect.void),
      },
      provider: { transform: () => Effect.void, reload: () => Effect.void },
      aisdk: { hook: () => Effect.void },
      rpc: { register: () => Effect.void },
      event: { subscribe: () => Stream.empty },
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* (plugin as any).effect(ctx)
          yield* Effect.promise(() => body(regs))
        }),
      ),
    )
    resetSharedCatalogForTests()
  }

  const unscoped = (regs: Reg[], name: string) => regs.filter((r) => r.name === name && !r.opts)

  const acpTurn = () => ({
    role: "assistant",
    content: [
      { type: "text", text: "LEAD" },
      // As OpenCode replays it to another provider: the mapped name, and no ACP metadata.
      { type: "tool-call", id: "c1", name: "read", input: { path: "/a" }, providerExecuted: true },
      { type: "tool-result", id: "c1", name: "read", result: { type: "text", value: "OUT" }, providerExecuted: true },
    ],
  })

  for (const hook of ["compaction", "generate", "title"] as const) {
    test(`${hook}: ACP-hosted tool calls are rewritten as text for a non-ACP model only`, async () => {
      await withPluginHooks(async (regs) => {
        expect(unscoped(regs, hook)).toHaveLength(1)
        const run = (input: any) => Effect.runPromise(unscoped(regs, hook)[0].fn(input))

        const other: any[] = [{ role: "user", content: [{ type: "text", text: "U" }] }, acpTurn()]
        await run({ model: { providerID: "anthropic" }, messages: other })
        expect(other[1].content).toHaveLength(1)
        expect(other[1].content[0].type).toBe("text")
        expect(other[1].content[0].text).toContain("[Antigravity tool call `read`")
        expect(other[1].content[0].text).toContain("[Antigravity tool `read` result: OUT]")

        const own: any[] = [acpTurn()]
        await run({ model: { providerID: ACP_PROVIDER_ID }, messages: own })
        expect(own[0].content).toHaveLength(3)
        expect(own[0].content[1].type).toBe("tool-call")
      })
    })
  }

  test("compaction: the ACP-scoped hook supplies agy's checkpoint and keeps what followed it", async () => {
    const store = agyStore([[5, 23, checkpointStep("ckpt", 5, "<summary>S</summary>", ["do it"])]])
    store.db.close()
    const user = (id: string) => ({ id, role: "user", content: [{ type: "text", text: id }] })
    const reply = (id: string, step: number) => ({
      id,
      role: "assistant",
      content: [{ type: "text", text: id, providerMetadata: { [ACP_PROVIDER_ID]: { agyStep: { line: store.conversation, id: `step-${step}` } } } }],
    })
    try {
      await withPluginHooks(
        async (regs) => {
          const scoped = regs.filter((r) => r.name === "compaction" && r.opts?.providerID === ACP_PROVIDER_ID)
          expect(scoped).toHaveLength(1)
          const input: any = {
            sessionID: "mirror",
            model: { providerID: ACP_PROVIDER_ID },
            messages: [user("u1"), reply("a1", 3), user("u2"), reply("a2", 7)],
          }
          await Effect.runPromise(scoped[0].fn(input))
          expect(input.result).toEqual({
            summary: `<agy-checkpoint id="ckpt" line="${store.conversation}" step="step-7"/>\n# User Requests\n1. do it\n\n<summary>S</summary>`,
            metadata: { keepID: "u2" },
          })
        },
        // After a plugin reload only the stored conversation is known.
        { "antigravity-acp:session:mirror": store.conversation },
      )
    } finally {
      fs.rmSync(store.dir, { recursive: true, force: true })
    }
  })

  test("title: the ACP-scoped local title hook keeps working next to the unscoped sanitizer", async () => {
    await withPluginHooks(async (regs) => {
      const scoped = regs.filter((r) => r.name === "title" && r.opts?.providerID === ACP_PROVIDER_ID)
      expect(scoped).toHaveLength(1)
      for (const text of [
        "Here is the first message of the conversation:\n\n<message>\n  Hello   world \n</message>\n\nReturn only the title.",
        "Here is the conversation so far:\n\n<conversation>\nOriginal request:\nHello world\n\nRecent conversation:\nAssistant: Hi\n</conversation>\n\nCurrent title: Hello world\nReply with only a different title.",
      ]) {
        const input: any = { model: { providerID: ACP_PROVIDER_ID }, messages: [{ role: "user", content: [{ type: "text", text }] }] }
        await Effect.runPromise(scoped[0].fn(input))
        expect(input.result).toBe("Hello world")
      }
    })
  })

  test("title: an image- or file-only first user message gets a local 'Attachment' title", async () => {
    await withPluginHooks(async (regs) => {
      const scoped = regs.find((r) => r.name === "title" && r.opts?.providerID === ACP_PROVIDER_ID)!
      const image: any = { model: { providerID: ACP_PROVIDER_ID }, messages: [{ role: "user", content: [{ type: "file", mediaType: "image/png", data: "QUFBQQ==" }] }] }
      await Effect.runPromise(scoped.fn(image))
      expect(image.result).toBe("Attachment")
      const wrapped = {
        ...image, result: undefined,
        messages: [{ role: "user", content: [{ type: "text", text: "Here is the first message of the conversation:\n\n<message>\n\n</message>\n\nReturn only the title." }] }],
      }
      await Effect.runPromise(scoped.fn(wrapped))
      expect(wrapped.result as string | undefined).toBe("Attachment")

      const empty: any = { model: { providerID: ACP_PROVIDER_ID }, messages: [{ role: "user", content: [] }] }
      await Effect.runPromise(scoped.fn(empty))
      expect(empty.result).toBeUndefined()

      const blank: any = { model: { providerID: ACP_PROVIDER_ID }, messages: [{ role: "user", content: [{ type: "text", text: "   " }] }] }
      await Effect.runPromise(scoped.fn(blank))
      expect(blank.result).toBeUndefined()

      const textFirst: any = {
        model: { providerID: ACP_PROVIDER_ID },
        messages: [{ role: "user", content: [{ type: "file", mediaType: "image/png", data: "QUFBQQ==" }, { type: "text", text: "describe it" }] }],
      }
      await Effect.runPromise(scoped.fn(textFirst))
      expect(textFirst.result).toBe("describe it")
    })
  })

  test("data: URIs with several parameters are decoded; non-base64 and remote data stay placeholders", () => {
    const prompt: any = [
      {
        role: "user",
        content: [
          { type: "file", mediaType: "image/png", filename: "param.png", data: "data:image/png;charset=utf-8;base64,QUFBQQ==" },
          { type: "file", mediaType: "image/png", filename: "plain.png", data: "data:image/png;base64,QUFBQQ==" },
          { type: "file", mediaType: "image/svg+xml", filename: "inline.svg", data: "data:image/svg+xml,<svg/>" },
          { type: "file", mediaType: "image/png", filename: "remote.png", data: "https://example.com/remote.png" },
        ],
      },
    ]
    expect(buildThinAcpPromptBlocks(prompt)).toEqual([
      { type: "image", data: "QUFBQQ==", mimeType: "image/png" },
      { type: "image", data: "QUFBQQ==", mimeType: "image/png" },
      { type: "text", text: "[Attached file: inline.svg (image/svg+xml)]" },
      { type: "text", text: "[Attached file: remote.png (image/png)]" },
    ])
  })

  describe("session_info_update titles", () => {
    afterEach(() => {
      resetSharedCatalogForTests()
    })

    const DEFAULT_TITLE = "New session - 2026-01-02T03:04:05.678Z"

    function makeTitleBridge(opts: {
      currentTitle: () => string | undefined
      updates: Array<string | string[]>
      updateImpl?: (title: string) => Effect.Effect<void, Error>
    }) {
      const applied: string[] = []
      const attempts: string[] = []
      const ctx = makeMockCtx()
      ctx.session.get = () => Effect.succeed({ title: opts.currentTitle(), location: { directory: "/tmp/acp-test-dir" } })
      ctx.session.update = ({ title }: { title: string }) =>
        Effect.suspend(() => {
          attempts.push(title)
          return opts.updateImpl?.(title) ?? Effect.void
        }).pipe(Effect.tap(() => Effect.sync(() => void applied.push(title))))
      let turn = 0
      const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
        createProc: ({ onUpdate }) =>
          ({
            isClosed: false,
            initialize: async () => ({}),
            authenticate: async () => ({}),
            newSession: async () => ({ sessionId: "acp-title-1" }),
            resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
            setModel: async () => {},
            setMode: async () => {},
            setConfigOption: async () => {},
            closeSession: async () => {},
            notifyCancel: () => {},
            cancel: async () => {},
            prompt: async (sid: string) => {
              const titles = [opts.updates[turn++] ?? []].flat()
              for (const title of titles) onUpdate?.(sid, { sessionUpdate: "session_info_update", title })
              return { stopReason: "end_turn" }
            },
            dispose: async () => {},
          }) as any,
      })
      const runTurn = async (sessionID: string) => {
        const lm = bridge.createLanguageModel("gemini-4-neon")
        const res = await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
          headers: { "x-opencode-session-id": sessionID, "x-opencode-request-kind": "primary" },
        } as any)
        await readAllParts(res.stream)
      }
      // The update handler sets `titleUpdating` before the prompt settles, so this waits for exactly the pending lookup/update.
      const settled = (sessionID: string) => waitFor(() => !(bridge as any).getOrCreateSession(sessionID).titleUpdating)
      return { bridge, applied, attempts, runTurn, settled }
    }

    test("replaces the placeholder title but never a title the user set", async () => {
      for (const [current, expected] of [
        [DEFAULT_TITLE, ["Agy Title"]],
        [undefined, ["Agy Title"]],
        ["My renamed session", []],
        [`  ${DEFAULT_TITLE}`, []],
      ] as const) {
        const { bridge, applied, runTurn, settled } = makeTitleBridge({ currentTitle: () => current, updates: ["Agy Title"] })
        await runTurn("ses-title-a")
        await settled("ses-title-a")
        expect(applied).toEqual([...expected])
        await bridge.disposeAll()
      }
    })

    test("a failed title update is retried by the next identical suggestion", async () => {
      let fail = true
      const { bridge, applied, attempts, runTurn, settled } = makeTitleBridge({
        currentTitle: () => DEFAULT_TITLE,
        updates: ["Same Title", "Same Title", "Same Title"],
        updateImpl: () => (fail ? Effect.fail(new Error("update failed")) : Effect.void),
      })
      await runTurn("ses-title-b")
      await settled("ses-title-b")
      expect(attempts).toEqual(["Same Title"])
      expect(applied).toEqual([])
      fail = false
      await runTurn("ses-title-b")
      await settled("ses-title-b")
      expect(attempts).toEqual(["Same Title", "Same Title"])
      expect(applied).toEqual(["Same Title"])
      // Once applied, a third identical suggestion is deduplicated.
      await runTurn("ses-title-b")
      await settled("ses-title-b")
      expect(attempts).toHaveLength(2)
      await bridge.disposeAll()
    })

    test("suggestions that arrive while an update is running are dropped, so an older title cannot overwrite a newer one", async () => {
      let release!: () => void
      const gate = new Promise<void>((r) => (release = r))
      const { bridge, applied, attempts, runTurn, settled } = makeTitleBridge({
        currentTitle: () => DEFAULT_TITLE,
        updates: [["First Title", "First Title", "Second Title"]],
        updateImpl: () => Effect.promise(() => gate),
      })
      await runTurn("ses-title-d")
      expect(attempts).toEqual(["First Title"])
      release()
      await settled("ses-title-d")
      expect(applied).toEqual(["First Title"])
      await bridge.disposeAll()
    })

  })
})

describe("session/resume results and errors, cached catalog on empty discovery", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  const SID = "ses-resume"
  const KEY = `antigravity-acp:session:${SID}`
  const acpError = (code: number, data?: unknown) => Object.assign(new Error(`acp error ${code}`), { acpCode: code, acpData: data })

  function makeResumeBridge(resume: (params: any) => Promise<any>, extra?: { newSession?: () => Promise<any>; onCatalogChanged?: () => void }) {
    const store = new Map<string, unknown>([[KEY, "acp-stored"]])
    const ctx: any = makeMockCtx()
    ctx.storage = {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => Effect.sync(() => void store.delete(k)),
    }
    const calls = { resume: 0, newSession: 0, prompts: [] as string[] }
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", {
      onCatalogChanged: extra?.onCatalogChanged,
      createProc: () =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => {
            calls.newSession++
            return extra?.newSession ? extra.newSession() : { sessionId: "acp-fresh" }
          },
          resumeSession: async (params: any) => {
            calls.resume++
            return resume(params)
          },
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async (sid: string) => {
            calls.prompts.push(sid)
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }) as any,
    })
    const turn = async () => {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": SID, "x-opencode-request-kind": "primary" },
      } as any)
      return readAllParts(res.stream)
    }
    return { bridge, store, calls, turn }
  }

  test("an empty `{}` session/resume result keeps the stored session", async () => {
    for (const result of [{}, { sessionId: "" }, { sessionId: undefined }]) {
      const { bridge, store, calls, turn } = makeResumeBridge(async () => result)
      const parts = await turn()
      expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
      expect(calls.newSession).toBe(0)
      expect(calls.prompts).toEqual(["acp-stored"])
      expect(store.get(KEY)).toBe("acp-stored")
      await bridge.disposeAll()
    }
  })

  test("a resume result that names a session id uses that id", async () => {
    const { bridge, store, calls, turn } = makeResumeBridge(async () => ({ sessionId: "acp-renamed" }))
    await turn()
    expect(calls.newSession).toBe(0)
    expect(calls.prompts).toEqual(["acp-renamed"])
    expect(store.get(KEY)).toBe("acp-renamed")
    await bridge.disposeAll()
  })

  const UNREADABLE = "Failed to read session acp-stored; retry, or load it with session/load"
  for (const [code, message] of [
    [-32002, "Resource not found"],
    [-32601, "Method not found"],
    [-32603, UNREADABLE],
  ] as const) {
    test(`resume error ${code} (${message.slice(0, 22)}...) falls back to session/new`, async () => {
      const { bridge, store, calls, turn } = makeResumeBridge(async () => {
        throw Object.assign(new Error(`${message} (ACP code ${code})`), { acpCode: code })
      })
      const parts = await turn()
      expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
      expect(calls.newSession).toBe(1)
      expect(calls.prompts).toEqual(["acp-fresh"])
      expect(store.get(KEY)).toBe("acp-fresh")
      await bridge.disposeAll()
    })
  }

  const finalErrors: Array<[string, () => Error]> = [
    ["authentication required (-32000)", () => acpError(-32000)],
    ["an unrelated internal error (-32603)", () => Object.assign(new Error("Internal error (ACP code -32603)"), { acpCode: -32603 })],
    ["structured quota error", () => acpError(-32603, { status: "RESOURCE_EXHAUSTED" })],
    ["request timeout (no ACP code)", () => new Error("ACP request session/resume timed out")],
  ]
  for (const [label, makeErr] of finalErrors) {
    test(`resume failure with ${label} is not turned into a new conversation`, async () => {
      const { bridge, store, calls, turn } = makeResumeBridge(async () => {
        throw makeErr()
      })
      await expect(turn()).rejects.toThrow("Could not resume the Antigravity session")
      expect(calls.resume).toBe(1)
      expect(calls.newSession).toBe(0)
      expect(calls.prompts).toEqual([])
      expect(store.get(KEY)).toBe("acp-stored") // the stored conversation is kept for the next attempt
      await bridge.disposeAll()
    })
  }

  test("hasLiveModelCatalog is true only for an advertised model list", () => {
    expect(hasLiveModelCatalog(undefined)).toBe(false)
    expect(hasLiveModelCatalog({})).toBe(false)
    expect(hasLiveModelCatalog({ models: { availableModels: [] } })).toBe(false)
    expect(hasLiveModelCatalog({ configOptions: [{ id: "mode", options: [{ value: "x" }] }] })).toBe(false)
    expect(hasLiveModelCatalog({ configOptions: [{ id: "model", options: [] }] })).toBe(false)
    expect(hasLiveModelCatalog({ models: { availableModels: [{ modelId: "m1" }] } })).toBe(true)
    expect(hasLiveModelCatalog({ configOptions: [{ id: "model", options: [{ value: "m1" }] }] })).toBe(true)
  })

  test("a resume result without a model list does not replace the live catalog with the fallback list", async () => {
    let changed = 0
    const { bridge, turn } = makeResumeBridge(
      async () => ({ sessionId: "acp-stored", configOptions: [{ id: "mode", options: [{ value: "default" }] }] }),
      { onCatalogChanged: () => void changed++ },
    )
    const live: AcpDiscoveredModel[] = [
      { id: "gemini-4-neon", name: "Gemini 4 Neon", family: "gemini-4-neon", defaultAcpModelId: "gemini-4-neon", variants: [] },
    ]
    ;(bridge as any).catalog = live
    await turn()
    expect(changed).toBe(0)
    expect(bridge.getModels()).toBe(live)
    await bridge.disposeAll()
  })

  test("discoverAcpModels returns no models, not the fallback list, when the session result advertises none", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-discover-"))
    try {
      const bin = path.join(dir, "fake-agy.mjs")
      fs.writeFileSync(
        bin,
        `import readline from "node:readline"
const rl = readline.createInterface({ input: process.stdin })
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
rl.on("line", (line) => {
  const m = JSON.parse(line)
  if (m.method === "session/new") reply(m.id, { sessionId: "probe-1" })
  else reply(m.id, {})
})
`,
      )
      // The runtime that runs the tests runs the stub, so no `bun` or `node` on PATH is needed.
      const launcher = path.join(dir, "fake-agy")
      fs.writeFileSync(launcher, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(bin)}\n`, { mode: 0o755 })
      expect(await discoverAcpModels(dir, { binaryPath: launcher })).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
