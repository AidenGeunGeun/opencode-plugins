import { Plugin } from "@opencode/plugin/effect"
import { Effect, FiberMap, Schema, Stream } from "effect"
import { AcpProcess, type AcpDiscoveredModel } from "./acp-client.js"
import {
  ACP_PROVIDER_ID,
  buildAcpSystemAppend,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
} from "./history-sanitizer.js"
import { SessionBridgeManager } from "./session-bridge.js"

const interrupted = Schema.is(Schema.Struct({ error: Schema.Struct({ type: Schema.Literal("aborted") }) }))

function buildModelEntries(models: readonly AcpDiscoveredModel[], bridgeGeneration: string): any[] {
  return models.map((m) => ({
    id: m.id,
    modelID: m.id,
    providerID: ACP_PROVIDER_ID,
    type: "chat",
    family: m.family ?? m.id,
    name: m.name,
    package: "aisdk:antigravity-acp",
    // Per-bridge-generation marker. OpenCode caches LanguageModelV3 objects
    // keyed by {providerID, id, modelID, package, settings, headers, body,
    // limit} and never evicts on plugin reload, so a reloaded plugin would
    // otherwise keep resolving to the disposed bridge's stale LM. Bumping this
    // inert settings field forces a cache miss so turns resolve to the live
    // bridge. Ignored semantically (our sdk/language hooks override everything).
    settings: { antigravityBridgeGeneration: bridgeGeneration },
    capabilities: {
      tools: true,
      input: ["text", "image"],
      output: ["text"],
    },
    variants: m.variants.map((v) => ({ id: v.id })),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: {
      context: 1048576,
      output: 65536,
    },
  }))
}

function summarizeTitleFromMessages(messages: readonly any[]): string | undefined {
  let attachment = false
  for (const msg of messages) {
    if (msg?.role !== "user" || !Array.isArray(msg.content)) continue
    const raw = msg.content
      .filter((p: any) => p?.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join(" ")
    const text = raw
      // Core 2.6 wraps the user's text in the title generator's instructions.
      .replace(/^Here is the first message of the conversation:\n\n<message>\n([\s\S]*)\n<\/message>\n\n[\s\S]*$/, "$1")
      .replace(/^Here is the conversation so far:\n\n<conversation>\nOriginal request:\n([\s\S]*?)(?:\n\nRecent conversation:|\n<\/conversation>)[\s\S]*$/, "$1")
      .replace(/\s+/g, " ")
      .trim()
    if (text) return text.length > 60 ? `${text.slice(0, 57)}...` : text
    if (raw.trim() || msg.content.some((p: any) => p?.type !== "text")) attachment = true
  }
  // An image- or file-only first message still gets a local title instead of an ACP turn.
  return attachment ? "Attachment" : undefined
}

export default Plugin.define({
  id: ACP_PROVIDER_ID,
  effect: (ctx) =>
    Effect.gen(function* () {
      const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
      const autoCompact = ctx.options?.autoCompact === undefined ? undefined : String(ctx.options.autoCompact)
      const bridge = new SessionBridgeManager(ctx, ctx.location.directory, {
        createProc: (options) => new AcpProcess({ ...options, autoCompact }),
        onCatalogChanged: () => {
          Effect.runFork(ctx.provider.reload().pipe(Effect.catch(() => Effect.void)))
        },
      })

      yield* Effect.addFinalizer(() => Effect.promise(() => bridge.disposeAll()))

      const cacheStatus = yield* Effect.promise(() => bridge.loadCachedModels())

      yield* ctx.provider.transform((editor) => {
        if (editor.get(ACP_PROVIDER_ID as any)) {
          editor.remove(ACP_PROVIDER_ID as any)
        }
        editor.add({
          info: {
            id: ACP_PROVIDER_ID as any,
            name: "Antigravity (ACP)",
            activation: "enabled",
            package: "aisdk:antigravity-acp",
          } as any,
          models: buildModelEntries(bridge.getModels(), bridgeGeneration) as any,
        })
      })

      // Both sdk and language AISDK hooks are required when using "aisdk:antigravity-acp"
      yield* ctx.aisdk.hook(
        "sdk",
        (input) =>
          Effect.sync(() => {
            input.sdk = {
              languageModel: (id: string) => bridge.createLanguageModel(id),
            }
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      yield* ctx.aisdk.hook(
        "language",
        (input) =>
          Effect.sync(() => {
            const id = String(input.model.modelID ?? input.model.id)
            input.language = bridge.createLanguageModel(id)
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // agy builds its own system prompt. Snapshot the live tool catalog for the MCP relay and the instructions
      // agy takes through its official prompt extension, then clear OpenCode's system parts. `input.tools` stays
      // so relayed tool-call round-trips are permitted (`doStream` never injects schemas).
      yield* ctx.session.hook("context", (input) =>
        Effect.gen(function* () {
          if (input.model.providerID === ACP_PROVIDER_ID) {
            // A cancelled question is not a continuation, even if its execution's stop is still queued.
            for (const message of input.messages) {
              if (message.role !== "tool") continue
              for (const part of message.content) {
                if (part.result.type === "error" && interrupted(part.result.value))
                  yield* Effect.promise(() => bridge.interruptTool(input.sessionID, part.id))
              }
            }
            bridge.noteAgyTurn(input.sessionID, input.messages)
            sanitizeForAcpModel(input.messages as any[])
            const agentSystem = yield* ctx.agent.get({ agentID: input.agent }).pipe(
              Effect.map((agent) => agent.data.system),
              Effect.catch(() => Effect.succeed(undefined)),
            )
            bridge.updateContextSnapshot(input.sessionID, {
              systemText: buildAcpSystemAppend(agentSystem, input.system, "shell" in input.tools),
              agent: input.agent,
              tools: input.tools,
            })
            input.system = []
          } else {
            sanitizeForNonAcpModel(input.messages as any[])
            bridge.noteOtherModelTurn(input.sessionID, input.messages)
          }
        }),
      )

      // Auxiliary requests bypass `context`, but use the same history adapters.
      const sanitize = (input: {
        readonly model: { readonly providerID: string }
        messages: unknown[]
      }) =>
        Effect.sync(() => {
          if (input.model.providerID === ACP_PROVIDER_ID) return sanitizeForAcpModel(input.messages)
          sanitizeForNonAcpModel(input.messages)
        })
      yield* ctx.session.hook("compaction", sanitize)
      // agy compacts its own conversation: OpenCode's copy folds into agy's checkpoint instead of a second summary.
      yield* ctx.session.hook(
        "compaction",
        (input) =>
          Effect.promise(() => bridge.mirroredCompaction(input.sessionID, input.messages)).pipe(
            Effect.map((result) => {
              if (result) input.result = result
            }),
          ),
        { providerID: ACP_PROVIDER_ID as any },
      )
      yield* ctx.session.hook("generate", sanitize)
      yield* ctx.session.hook("title", sanitize)

      const watchers = yield* FiberMap.make<string>()
      yield* ctx.session.hook(
        "model.request",
        (input) =>
          Effect.gen(function* () {
            input.headers["x-opencode-session-id"] = input.sessionID
            input.headers["x-opencode-request-kind"] = input.kind
            input.headers["x-opencode-agent"] = input.agent
            input.headers["x-opencode-variant"] = input.model.variant ?? ""
            if (input.kind !== "primary" && input.kind !== "compaction") return
            // Core doesn't forward an abort signal. A fresh live subscription excludes queued stops
            // from the previous execution, even if both executions began in the same millisecond.
            const primary = input.kind === "primary"
            const id = primary ? bridge.beginRequest(input.sessionID) : bridge.beginCompaction(input.sessionID)
            input.headers["x-acp-request"] = id
            yield* ctx.event.subscribe({
              types: ["session.execution.interrupted", "session.execution.failed", "session.execution.succeeded"],
            }).pipe(
              Stream.filter((event) => event.data.sessionID === input.sessionID),
              Stream.take(1),
              Stream.runForEach((event) => {
                if (primary) return Effect.promise(() => bridge.stopExecution(input.sessionID, event.type, id))
                return Effect.promise(() => bridge.stopCompaction(input.sessionID, id, event.type !== "session.execution.succeeded"))
              }),
              FiberMap.run(watchers, `${input.kind}:${input.sessionID}`),
            )
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // OpenCode retries a failed step up to ten times. Each retry would send the same prompt to the user's
      // Antigravity account again, in the same conversation.
      yield* ctx.session.hook(
        "retry",
        (input) =>
          Effect.sync(() => {
            input.decision = { retry: false }
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // The message a step ended for can be withdrawn before OpenCode delivers it. Going idle would stop agy.
      yield* ctx.session.hook("experimental.idle", (input) => {
        if (!bridge.hasUnattendedTurn(input.sessionID)) return Effect.void
        return ctx.session
          .synthetic({
            sessionID: input.sessionID,
            text: "The user withdrew a message they had sent. Carry on with your current work.",
          })
          .pipe(Effect.orDie)
      })

      // Avoid burning an ACP session/turn just to auto-title new threads
      yield* ctx.session.hook(
        "title",
        (input) =>
          Effect.sync(() => {
            if (input.result) return
            input.result = summarizeTitleFromMessages(input.messages)
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      if (cacheStatus.stale) {
        yield* Effect.forkScoped(
          Effect.promise(() => bridge.refreshModelsInBackground()).pipe(
            Effect.catch(() => Effect.void),
          ),
        )
      }

      yield* Effect.forkScoped(
        ctx.event
          .subscribe({ types: ["session.deleted", "session.revert.committed"] })
          .pipe(
            Stream.runForEach((evt) => {
              const sid = evt.data.sessionID
              if (evt.type === "session.revert.committed") return Effect.sync(() => bridge.noteRevert(sid, evt.created))
              return bridge.hasSession(sid) ? Effect.promise(() => bridge.deleteSession(sid)) : Effect.void
            }),
            Effect.catch(() => Effect.void),
          ),
      )

      yield* Effect.forkScoped(
        ctx.event
          .subscribe({
            types: [
              "session.inbox.enqueued",
              "session.inbox.delivery.changed",
              "session.inbox.delivered",
              "session.inbox.cancelled",
            ],
          })
          .pipe(
            Stream.runForEach(({ type, data }) =>
              Effect.sync(() => {
                // Compactions and moves share the inbox but are no messages. A delivery change doesn't say which it is.
                const message =
                  type === "session.inbox.enqueued"
                    ? data.item.type === "user" || data.item.type === "synthetic"
                    : bridge.isWaitingInput(data.sessionID, data.inboxID)
                if (!message) return
                const delivery =
                  type === "session.inbox.enqueued"
                    ? data.item.delivery
                    : type === "session.inbox.delivery.changed"
                      ? data.delivery
                      : undefined
                bridge.noteWaitingInput(data.sessionID, data.inboxID, delivery)
              }),
            ),
            Effect.catch(() => Effect.void),
          ),
      )

      yield* Effect.logInfo("Antigravity ACP plugin loaded", {
        directory: ctx.location.directory,
        models: bridge.getModels().length,
      })
    }).pipe(Effect.orDie),
})
