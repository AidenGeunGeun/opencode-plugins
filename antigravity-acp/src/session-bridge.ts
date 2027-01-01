import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import {
  AcpProcess,
  FALLBACK_MODELS,
  buildModelCatalog,
  discoverAcpModels,
  hasLiveModelCatalog,
  isStructuredQuotaError,
  resolveAcpModelTarget,
  type AcpContentBlock,
  type AcpDiscoveredModel,
  type AcpElicitationRequestParams,
  type AcpElicitationResponse,
  type AcpMcpServerHttp,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "./acp-client.js"
import { latestCheckpoint } from "./agy-checkpoint.js"
import { logNativeTool } from "./debug-tools-log.js"
import {
  ACP_PROVIDER_ID,
  API_ERROR_ABORT_PATTERN,
  HANDOFF_HEADER,
  buildHandoff,
  stripUnsafeInternalLines,
  buildThinAcpPromptBlocks,
  sentUserMessages,
  unseenUserBlocks,
  type SentUserMessages,
  extractToolResultsFromPrompt,
  hasUnseenNonAcpAssistantHistory,
  lastAgyStep,
  type MarkedHistory,
  mirrorCut,
  mirroredSummary,
  oldestAgyStep,
  outputSince,
} from "./history-sanitizer.js"
import { McpRelayServer, type McpCallToolResult, type McpToolDescriptor } from "./mcp-relay.js"
import { mapNativeTool } from "./native-tool-map.js"
import { readAcpPreamble } from "./preamble.js"
import {
  elicitationToQuestions,
  parseQuestionToolAnswers,
  type OpenCodeQuestion,
} from "./question-bridge.js"

/** OpenCode's built-in tool that asks the user questions. */
const OPENCODE_QUESTION_TOOL = "question"

class PluginDisposedError extends Error {
  constructor() {
    super("Antigravity ACP plugin instance was disposed")
    this.name = "PluginDisposedError"
  }
}

/**
 * Thrown when an in-flight `ensureAcpSession` start is invalidated by a
 * concurrent `deleteSession()` / `softResetForHandoff()` (generation bump).
 * The stale proc is disposed without being installed. The request that started it was superseded or its session
 * deleted, so it ends there: a retry would spawn agy again for nobody.
 */
class StaleAcpStartError extends Error {
  constructor() {
    super("ACP session start superseded by a reset")
    this.name = "StaleAcpStartError"
  }
}

const NATIVE_SHADOWED_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "multiedit",
  "apply_patch",
  "grep",
  "glob",
  "ls",
  "list",
  // agy's own ask_question is bridged to this tool, so don't offer it twice.
  OPENCODE_QUESTION_TOOL,
  // agy manages its own context: a fold would shrink OpenCode's transcript while agy keeps everything.
  "compress",
])

/**
 * Marks output with the agy step that produced it. OpenCode stores the mark with the part and sends it back with
 * the history, so after a revert the last kept output names the step to fork agy's conversation at.
 */
function agyStepMetadata(s: BridgeSession, update: AcpSessionUpdate) {
  return s.agyLine && typeof update.messageId === "string"
    ? { providerMetadata: { [ACP_PROVIDER_ID]: { agyStep: { line: s.agyLine, id: update.messageId } } } }
    : {}
}

function isOpenCodeRelayTool(name: string, input: unknown): boolean {
  return name.startsWith("mcp_oc_") ||
    (name === "call_mcp_tool" &&
      typeof input === "object" &&
      input !== null &&
      "ServerName" in input &&
      input.ServerName === "oc")
}

export interface SessionContextSnapshot {
  readonly systemText: string
  readonly agent: string
  readonly toolSignature: string
  readonly tools: Record<string, { readonly description: string; readonly input: any }>
  readonly mcpSafeToOriginal: Map<string, string>
  readonly mcpDescriptors: McpToolDescriptor[]
}

interface PendingMcpCall {
  readonly toolCallId: string
  readonly mcpName: string
  readonly openCodeToolName: string
  readonly args: unknown
  emittedToOpenCode: boolean
  resolved: boolean
  /** agy was told the result follows as a message: OpenCode was still running the tool at agy's time limit. */
  deferred?: boolean
  readonly resolve: (res: McpCallToolResult) => void
  abortCleanup?: () => void
  readonly userQuestion?: boolean
  /** agy's own pending ask_question call, closed when the question is shown. */
  readonly nativeToolCallId?: string
  /**
   * Question relayed to OpenCode while agy's own ask_question call could not
   * be identified: flush even if other native tools are still open, so the
   * user is actually asked instead of the turn hanging.
   */
  readonly bypassNativeTools?: boolean
}

type PromptUsage = NonNullable<AcpPromptResult["usage"]>

interface ActiveTurn {
  controller?: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  controllerCleanup?: () => void
  readonly bufferedParts: LanguageModelV3StreamPart[]
  openTextId?: string
  openReasoningId?: string
  partSeq: number
  readonly activeNativeTools: Map<string, string>
  /** Searchable title/name/input of native tool calls, to find agy's ask_question call. */
  nativeToolText?: Map<string, string>
  readonly relayedUpdateIds: Set<string>
  readonly pendingMcpCalls: Map<string, PendingMcpCall>
  readonly dispatchedCallIds: Set<string>
  flushTimer?: ReturnType<typeof setTimeout>
  promptSettled: boolean
  /**
   * Sends more user input to the running turn. agy answers the prompt it replaces with `end_turn` at once and
   * carries on, so the turn ends when the latest prompt settles.
   */
  steer?: (blocks: AcpContentBlock[], sent: SentUserMessages) => void
  latestPrompt?: Promise<AcpPromptResult>
  promptResult?: AcpPromptResult
  /** Every prompt of the turn together: agy reports a replaced prompt's tokens only in that prompt's own result. */
  usage?: PromptUsage
  promptError?: Error
  /**
   * The step agy is writing and its text so far. A cancel drops that step from agy's conversation while OpenCode
   * keeps the text it showed, so it is handed to agy with the next message.
   */
  writingStep?: string
  writingText?: string
  /**
   * Whether a usage update has followed the text agy wrote last. agy sends one after every model reply but not
   * after its own error message, which is otherwise ordinary text in a prompt that ends with `end_turn`.
   */
  textCounted?: boolean
  /** The current OpenCode step shows something. */
  stepHasOutput?: boolean
  /** The OpenCode step was ended to let a waiting message in, while agy keeps working on the turn. */
  steppedAside?: boolean
  /** The oldest step of the live agy line that a primary turn's history showed; undefined for other requests. */
  oldestStep?: number
}

interface BridgeSession {
  readonly sessionID: string
  cwd: string
  acpSessionId?: string
  proc?: AcpProcess
  lastModelId?: string
  lastTitleSent?: string
  /** A title lookup/update is running: later suggestions are dropped so they cannot race it. */
  titleUpdating?: boolean
  contextSnapshot?: SessionContextSnapshot
  activeTurn?: ActiveTurn
  startLock?: Promise<void>
  /** Bumped by deleteSession and softResetForHandoff to invalidate in-flight ensureAcpSession starts. */
  startGeneration: number
  /**
   * Settles when the latest deleteSession or softResetForHandoff cleanup (including runStorageRemove)
   * finishes. New starts await it before reading storage or spawning, so a
   * replacement session never resumes a half-torn-down id.
   */
  resetLock?: Promise<void>
  /**
   * Set when a fresh `agy acp` session is installed. Consumed when its first prompt is sent: a turn cancelled
   * before that still restores the earlier conversation via the transcript handoff on the next try.
   */
  pendingFreshHandoff?: boolean
  /** The session whose first prompt still has to carry the preamble. */
  pendingPreambleSessionId?: string
  /**
   * Settles when the latest `proc.prompt()` so a follow-up turn can wait for a
   * cancelled prompt to settle server-side before sending a new prompt on
   * the same live proc. Never rejects; cleared on settle.
   */
  settlingPrompt?: Promise<void>
  /**
   * Whether agy's conversation has fallen behind OpenCode's history since agy's last turn: another provider's
   * model has left output, or a revert could not be forked. Undefined until this process has run an agy turn for
   * the session; until then the history's provider markers decide.
   */
  conversationStale?: boolean
  /**
   * The history's last message when another provider's model was first asked to continue since agy's last turn.
   * agy's next turn checks whether output followed it.
   */
  otherModelAsked?: string
  /** When a revert was committed: the next turn cuts agy's conversation to the history that remains. */
  revertedAt?: number
  /** When agy was last sent a prompt. */
  promptSentAt?: number
  /** When the session last had work for agy; `closeIdle` keeps it current while a turn runs. */
  lastUsed: number
  requestID?: string
  setupProc?: AcpProcess
  activeHandoff?: Promise<void>
  /**
   * The agy session this conversation started in. A fork keeps it and a new session replaces it, so a step marked
   * with it names the same step in the attached session.
   */
  agyLine?: string
  /** The last step (`step-<N>`) the attached agy session produced since the latest prompt went out. */
  lastStep?: string
  /**
   * agy may hold input after `lastStep`: the latest prompt has not finished with a step of its own (it is
   * running, was cancelled, or produced only tool calls), or the session was resumed and its steps are unknown.
   */
  inputAfterStep?: boolean
  /** The user-role messages agy has been sent, kept because a reply cut before any output leaves no trace in the history. */
  sentUser?: SentUserMessages
  /** Messages waiting in OpenCode's inbox: a `steer` for this session's next step, a `queue` for the end of its turn. */
  waitingInput?: Map<string, "steer" | "queue">
  /** Text of a reply step cut by a cancel, which OpenCode shows but agy dropped; it goes with the next message. */
  cutReply?: string
  lastContextUsed?: number
  /**
   * Signature of the MCP tool set and instructions served to `acpSessionId` when it was attached (`agy acp`
   * fetches `tools/list` once and caches it). Compared against the live snapshot in `ensureAcpSession` so a
   * mid-session tool, agent or instruction change attaches the session again.
   */
  acpToolsSignature?: string
}

const STORAGE_KEY_PREFIX = "antigravity-acp:session:"
const PREAMBLE_STORAGE_KEY_PREFIX = "antigravity-acp:preamble:"
const COOLDOWN_STORAGE_KEY = "antigravity-acp:cooldown"
const MODEL_CATALOG_STORAGE_KEY = "antigravity-acp:model-catalog:v1"
const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000
// OpenCode's placeholder title: absent, or exactly "New session - <ISO time>" / "Child session - <ISO time>".
const DEFAULT_SESSION_TITLE_RE =
  /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

function isDefaultSessionTitle(title: unknown): boolean {
  return title === undefined || (typeof title === "string" && DEFAULT_SESSION_TITLE_RE.test(title))
}

// `session/resume` may fall back to `session/new` only when the stored session itself is the problem: unknown
// session (-32002) or unsupported method (-32601) per the ACP error codes, or the -32603 "Failed to read session"
// that `agy acp` 1.5.25 answers for a stored session it cannot read. Auth (-32000), quota, timeouts, process exits
// and other internal errors say nothing about the stored session and must not start a new conversation.
function mayFallBackToNewSession(err: unknown): boolean {
  if (isStructuredQuotaError(err)) return false
  const e = err as { acpCode?: unknown; message?: unknown } | null | undefined
  if (e?.acpCode === -32002 || e?.acpCode === -32601) return true
  return e?.acpCode === -32603 && typeof e.message === "string" && /failed to read session/i.test(e.message)
}

/**
 * Thrown when `session/resume` fails for a reason that is not about the stored session. It is turned into a local
 * status message instead of a rejected stream, because OpenCode Core retries a failed model call.
 */
class AcpResumeFailedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = "AcpResumeFailedError"
  }
}

export type QuotaBucket = "claude-gpt" | "gemini" | "other"

type CooldownBucket = QuotaBucket | "global"

const COOLDOWN_BUCKETS: readonly CooldownBucket[] = ["global", "claude-gpt", "gemini", "other"]

/**
 * Upper bound for waiting on a previously cancelled ACP prompt to settle
 * server-side before a follow-up turn sends a new prompt on the same live
 * proc. If it hangs, the proc is torn down so the replacement starts clean.
 */
const SETTLING_PROMPT_TIMEOUT_MS = 2000

/**
 * Maps a model ID to its upstream quota pool. Claude & GPT models share one
 * pool, Gemini & Orchestrator models share another, everything else is "other".
 */
export function quotaBucketForModel(modelID: string): QuotaBucket {
  const id = (modelID ?? "").toLowerCase()
  if (id.includes("claude") || id.includes("gpt")) return "claude-gpt"
  if (id.includes("gemini") || id.includes("orchestrator")) return "gemini"
  return "other"
}

/**
 * Fatal/auth-level errors trip the "global" cooldown (all models blocked).
 * Everything else reaching the breaker is pool quota exhaustion.
 */
function isGlobalBreakerError(message: string): boolean {
  return /\(code 403\)|PERMISSION_DENIED/i.test(message)
}

let sharedCatalog: readonly AcpDiscoveredModel[] | undefined
let sharedCatalogUpdatedAt = 0
let sharedDiscoveryPromise: Promise<readonly AcpDiscoveredModel[]> | undefined

export function resetSharedCatalogForTests(): void {
  sharedCatalog = undefined
  sharedCatalogUpdatedAt = 0
  sharedDiscoveryPromise = undefined
}

function isValidCatalog(raw: unknown): raw is readonly AcpDiscoveredModel[] {
  if (!Array.isArray(raw) || raw.length === 0) return false
  return raw.every(
    (item) =>
      item &&
      typeof item === "object" &&
      typeof (item as any).id === "string" &&
      typeof (item as any).name === "string" &&
      typeof (item as any).defaultAcpModelId === "string" &&
      Array.isArray((item as any).variants),
  )
}

function normalizeCatalog(models: readonly AcpDiscoveredModel[]): readonly AcpDiscoveredModel[] {
  return models.map((m) => ({
    ...m,
    family: m.family || m.id,
  }))
}

function catalogSignature(models: readonly AcpDiscoveredModel[]): string {
  return JSON.stringify(models.map((m) => [m.id, m.name, m.family, m.defaultAcpModelId, m.variants]))
}

function addUsage(sum: PromptUsage = {}, next: PromptUsage = {}): PromptUsage {
  const fields = Object.keys({ ...sum, ...next }) as (keyof PromptUsage)[]
  return Object.fromEntries(fields.map((field) => [field, (sum[field] ?? 0) + (next[field] ?? 0)]))
}

function buildUsage(
  raw?: AcpPromptResult["usage"],
  activeContextUsed?: number,
): LanguageModelV3Usage {
  const r = raw as (NonNullable<AcpPromptResult["usage"]> & Record<string, unknown>) | undefined
  const asNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined
  const rawInput = asNum(r?.inputTokens) ?? asNum(r?.input_tokens)
  const rawOutput = asNum(r?.outputTokens) ?? asNum(r?.output_tokens)
  const rawTotal = asNum(r?.totalTokens) ?? asNum(r?.total_tokens)
  const rawCacheRead = asNum(r?.cachedReadTokens) ?? asNum(r?.cached_read_tokens)
  const rawCacheWrite = asNum(r?.cachedWriteTokens) ?? asNum(r?.cached_write_tokens)
  const reasoning = asNum(r?.thoughtTokens) ?? asNum(r?.thought_tokens)
  const derivedInputFromTotal =
    rawTotal !== undefined && rawOutput !== undefined
      ? Math.max(0, rawTotal - rawOutput)
      : undefined
  // OpenCode shows a step's input, cache and output tokens as the session's context size. agy's prompt usage
  // sums every model call of the turn and counts cached input apart, so the input side comes from its context
  // gauge whenever it has reported one.
  const inputTotal =
    typeof activeContextUsed === "number" && Number.isFinite(activeContextUsed) && activeContextUsed > 0
      ? Math.max(0, activeContextUsed - (rawOutput ?? 0))
      : (rawInput ?? derivedInputFromTotal)
  const cacheRead =
    rawCacheRead !== undefined && inputTotal !== undefined
      ? Math.min(rawCacheRead, inputTotal)
      : rawCacheRead
  const cacheWrite =
    rawCacheWrite !== undefined && inputTotal !== undefined
      ? Math.min(rawCacheWrite, Math.max(0, inputTotal - (cacheRead ?? 0)))
      : rawCacheWrite
  const outputTotal = rawOutput
  const noCache =
    inputTotal !== undefined
      ? Math.max(0, inputTotal - (cacheRead ?? 0) - (cacheWrite ?? 0))
      : undefined
  const text =
    outputTotal !== undefined ? Math.max(0, outputTotal - (reasoning ?? 0)) : undefined
  return {
    inputTokens: {
      total: inputTotal,
      noCache,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: outputTotal,
      text,
      reasoning,
    },
  }
}

function sanitizeMcpToolName(name: string, used: Set<string>): string {
  let base = name.replace(/[^a-zA-Z0-9_-]/g, "_")
  if (!base) base = "tool"
  let candidate = base
  let n = 2
  while (used.has(candidate)) {
    candidate = `${base}_${n++}`
  }
  used.add(candidate)
  return candidate
}

function buildDescriptors(
  tools: Record<string, { readonly description: string; readonly input: any }>,
): { mcpDescriptors: McpToolDescriptor[]; mcpSafeToOriginal: Map<string, string> } {
  const used = new Set<string>()
  const mcpSafeToOriginal = new Map<string, string>()
  const mcpDescriptors: McpToolDescriptor[] = []

  for (const [toolName, info] of Object.entries(tools)) {
    if (toolName === ACP_PROVIDER_ID) continue
    if (NATIVE_SHADOWED_TOOLS.has(toolName)) continue
    const safeName = sanitizeMcpToolName(toolName, used)
    mcpSafeToOriginal.set(safeName, toolName)
    mcpDescriptors.push({
      name: safeName,
      description: info.description || `OpenCode tool: ${toolName}`,
      inputSchema: info.input,
    })
  }
  return { mcpDescriptors, mcpSafeToOriginal }
}

/**
 * Signature of the MCP tool set and instructions that `agy acp` sees for a session (`tools/list` is fetched
 * once per attach and cached per acpSessionId).
 */
function acpToolsSignatureFor(s: BridgeSession): string {
  const snap = s.contextSnapshot
  if (!snap) return "code:__missing__"
  return `code:${snap.toolSignature}\0${snap.systemText}`
}

function extractToolContentText(update: AcpSessionUpdate): unknown {
  if (update.rawOutput !== undefined) return update.rawOutput
  if (Array.isArray(update.content)) {
    const texts: string[] = []
    for (const block of update.content as any[]) {
      if (block?.type === "text" && typeof block.text === "string") texts.push(block.text)
      else if (block?.content?.type === "text" && typeof block.content.text === "string") {
        texts.push(block.content.text)
      } else {
        texts.push(JSON.stringify(block))
      }
    }
    if (texts.length > 0) return texts.join("\n")
  }
  return { status: update.status ?? "completed", title: update.title }
}

/** agy ended a prompt with its own error message in place of a model reply. */
class AgyReplyError extends Error {}

export class SessionBridgeManager {
  readonly mcpRelay: McpRelayServer
  private sessions = new Map<string, BridgeSession>()
  private catalog: readonly AcpDiscoveredModel[] = FALLBACK_MODELS
  private onCatalogChanged?: () => void
  private discoverModelsFn: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
  private createProcFn: (options: AcpProcessOptions) => AcpProcess
  private cooldownsByBucket = new Map<CooldownBucket, { until: number; reason: string }>()
  private cooldownLoadPromise?: Promise<void> | null
  private disposed = false
  private activeProcs = new Set<AcpProcess>()
  private compactions = new Map<string, { id: string; proc?: AcpProcess }>()
  private intentionallyDisposed = new WeakSet<AcpProcess>()
  private readonly mcpDeferMs: number
  private readonly idleCloseMs: number
  private readonly idleTimer: ReturnType<typeof setInterval>
  private readonly readPreamble: typeof readAcpPreamble

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly defaultCwd: string,
    options?: {
      readonly onCatalogChanged?: () => void
      readonly discoverModels?: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
      /** Injectable proc factory for tests; defaults to real `AcpProcess`. */
      readonly createProc?: (options: AcpProcessOptions) => AcpProcess
      readonly readPreamble?: typeof readAcpPreamble
      /** How long a relayed call may run before agy is answered with a notice; tests shorten it. */
      readonly mcpDeferMs?: number
      /** How long a session may have no work before its agy is closed; tests shorten it. */
      readonly idleCloseMs?: number
    },
  ) {
    this.mcpDeferMs = options?.mcpDeferMs ?? 160_000
    this.idleCloseMs = options?.idleCloseMs ?? 60 * 60_000
    this.idleTimer = setInterval(() => this.closeIdle(), this.idleCloseMs / 60)
    this.idleTimer.unref()
    this.onCatalogChanged = options?.onCatalogChanged
    this.discoverModelsFn = options?.discoverModels ?? ((cwd) => discoverAcpModels(cwd))
    this.createProcFn = options?.createProc ?? ((opts) => new AcpProcess(opts))
    this.readPreamble = options?.readPreamble ?? readAcpPreamble
    if (sharedCatalog && sharedCatalog.length > 0) {
      this.catalog = sharedCatalog
    }
    this.mcpRelay = new McpRelayServer({
      getTools: (sessionID) => {
        const s = this.sessions.get(sessionID)
        return s?.contextSnapshot?.mcpDescriptors ?? []
      },
      callTool: (sessionID, toolName, args, signal) =>
        this.handleIncomingMcpCall(sessionID, toolName, args, signal),
    })
  }

  getModels(): readonly AcpDiscoveredModel[] {
    return this.catalog
  }

  async loadCachedModels(): Promise<{ readonly stale: boolean; readonly changed: boolean }> {
    if (sharedCatalog && sharedCatalog.length > 0) {
      const prevSig = catalogSignature(this.catalog)
      this.catalog = sharedCatalog
      return {
        stale: Date.now() - sharedCatalogUpdatedAt > MODEL_CATALOG_TTL_MS,
        changed: prevSig !== catalogSignature(sharedCatalog),
      }
    }

    try {
      const raw = (await Effect.runPromise(
        this.ctx.storage.get(MODEL_CATALOG_STORAGE_KEY),
      )) as { readonly updatedAt?: unknown; readonly models?: unknown } | undefined
      if (raw && typeof raw === "object" && isValidCatalog(raw.models)) {
        const normalized = normalizeCatalog(raw.models)
        const updatedAt = typeof raw.updatedAt === "number" ? raw.updatedAt : 0
        const prevSig = catalogSignature(this.catalog)
        sharedCatalog = normalized
        sharedCatalogUpdatedAt = updatedAt
        this.catalog = normalized
        return {
          stale: Date.now() - updatedAt > MODEL_CATALOG_TTL_MS,
          changed: prevSig !== catalogSignature(normalized),
        }
      }
    } catch {}

    return { stale: true, changed: false }
  }

  private async persistCatalog(
    models: readonly AcpDiscoveredModel[],
    updatedAt: number,
  ): Promise<void> {
    try {
      await Effect.runPromise(
        this.ctx.storage.set(MODEL_CATALOG_STORAGE_KEY, {
          version: 1,
          updatedAt,
          models: models as unknown as any,
        }),
      )
    } catch {}
  }

  async refreshModels(): Promise<{ readonly models: readonly AcpDiscoveredModel[]; readonly changed: boolean }> {
    if (
      sharedCatalog &&
      sharedCatalog.length > 0 &&
      Date.now() - sharedCatalogUpdatedAt <= MODEL_CATALOG_TTL_MS
    ) {
      const changed = catalogSignature(this.catalog) !== catalogSignature(sharedCatalog)
      this.catalog = sharedCatalog
      return { models: this.catalog, changed }
    }

    if (!sharedDiscoveryPromise) {
      sharedDiscoveryPromise = (async () => {
        const discovered = await this.discoverModelsFn(this.defaultCwd)
        const normalized = normalizeCatalog(discovered)
        if (normalized.length > 0) {
          const updatedAt = Date.now()
          sharedCatalog = normalized
          sharedCatalogUpdatedAt = updatedAt
          await this.persistCatalog(normalized, updatedAt)
        }
        return normalized
      })().finally(() => {
        sharedDiscoveryPromise = undefined
      })
    }

    const normalized = await sharedDiscoveryPromise
    if (normalized.length === 0) {
      return { models: this.catalog, changed: false }
    }

    const prevSig = catalogSignature(this.catalog)
    this.catalog = normalized
    const changed = prevSig !== catalogSignature(normalized)
    return { models: normalized, changed }
  }

  async refreshModelsInBackground(): Promise<boolean> {
    try {
      const { changed } = await this.refreshModels()
      if (!this.disposed && changed) {
        this.onCatalogChanged?.()
      }
      return changed
    } catch {
      return false
    }
  }

  hasSession(sessionID: string): boolean {
    return this.sessions.has(sessionID)
  }

  /**
   * Another provider's model is asked to continue this session. agy falls behind only if it leaves output, which
   * a request that fails or is stopped at once does not.
   */
  noteOtherModelTurn(sessionID: string, messages: ReadonlyArray<{ readonly id?: string }>): void {
    const s = this.sessions.get(sessionID)
    if (s?.activeTurn?.steppedAside) void this.handleInterrupt(sessionID, "Another model took over")
    if (!s || s.otherModelAsked !== undefined) return
    const last = messages.at(-1)?.id
    // A tool result has no id to look for later.
    if (last === undefined) s.conversationStale = true
    else s.otherModelAsked = last
  }

  /** agy is asked to continue: it is behind when output followed the message another model was asked. */
  noteAgyTurn(sessionID: string, messages: Parameters<typeof outputSince>[0]): void {
    const s = this.sessions.get(sessionID)
    if (s?.otherModelAsked === undefined) return
    if (outputSince(messages, s.otherModelAsked)) s.conversationStale = true
    s.otherModelAsked = undefined
  }

  /**
   * A revert was committed in this session: agy may still hold the removed turns. What was sent before no longer
   * counts, so a resend of the same text goes out. The session is created if needed, since a revert can land
   * before this process has run it.
   */
  noteRevert(sessionID: string, committedAt: number): void {
    const s = this.getOrCreateSession(sessionID)
    s.revertedAt = committedAt
    s.sentUser = undefined
    s.cutReply = undefined
  }

  /**
   * The summary and kept tail that fold OpenCode's copy of an agy session into agy's newest checkpoint, when it
   * replaced steps the history still shows. Undefined otherwise, which leaves the compaction to core.
   */
  async mirroredCompaction(
    sessionID: string,
    messages: MarkedHistory,
  ): Promise<{ summary: string; metadata: { keepID: string | undefined } } | undefined> {
    const live = this.sessions.get(sessionID)
    const conversation = live?.acpSessionId ?? (await this.runStorageGet(sessionID))
    if (!conversation) return undefined
    const checkpoint = latestCheckpoint(conversation)
    if (!checkpoint) return undefined
    // After a plugin reload only the stored conversation is known, which is its own line unless it was forked.
    const line = live?.agyLine ?? conversation
    const cut = mirrorCut(messages, line, checkpoint.end)
    if (!cut) return undefined
    // The fold renumbers the user messages `sentUser` counts.
    if (live) live.sentUser = undefined
    return { summary: mirroredSummary(checkpoint, messages, line), metadata: { keepID: cut.keepID } }
  }

  /**
   * agy compacts its conversation by itself or on `/compact` and tells no client. When its newest checkpoint
   * replaced steps this turn's history showed, a compaction is queued; the `compaction` hook then supplies the
   * checkpoint, so no model summarizes. Queued, not steered: a fold must not land while an agy turn still reads
   * relayed tool results from the history.
   */
  private mirrorCompaction(s: BridgeSession, turn: ActiveTurn): void {
    const oldest = turn.oldestStep
    if (oldest === undefined || !s.acpSessionId) return
    const end = latestCheckpoint(s.acpSessionId)?.end
    if (end === undefined || end < oldest) return
    Effect.runFork(
      this.ctx.session.compact({ sessionID: s.sessionID as any, delivery: "queue" }).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => console.warn(`[antigravity-acp:${s.sessionID}] could not mirror agy's compaction`, cause)),
        ),
      ),
    )
  }

  /**
   * Cuts agy's conversation back to the history a revert left. Nothing happens when agy received nothing after
   * the last step that history kept. Otherwise agy forks its conversation at that step, keeping the turn that
   * holds it, and the session switches to the fork. False when the history names no step of this agy session or
   * the fork fails: the caller then hands agy the transcript.
   */
  private async cutToRevert(s: BridgeSession, prompt: LanguageModelV3Prompt): Promise<boolean> {
    if (!s.proc || s.proc.isClosed || !s.acpSessionId) {
      // After a plugin reload the stored session is resumed first, so its steps can still be forked. A session
      // that starts over gets the handoff as any fresh session does.
      const ensured = await this.ensureAcpSession(s)
      if (ensured.freshSession) {
        s.pendingFreshHandoff = true
        return true
      }
    }
    const step = lastAgyStep(prompt)
    const proc = s.proc
    const from = s.acpSessionId
    if (!proc || proc.isClosed || !from) return false
    if (!s.inputAfterStep && step?.id === s.lastStep && (!step || step.line === s.agyLine)) return true
    if (!step || step.line !== s.agyLine) return false
    const mcpServers = await this.relayServers(s.sessionID)
    let forked: string | undefined
    try {
      const signature = acpToolsSignatureFor(s)
      const res = await proc.forkSession({
        sessionId: from,
        cwd: s.cwd,
        mcpServers,
        systemPromptAppend: s.contextSnapshot?.systemText,
        messageId: step.id,
      })
      if (typeof res?.sessionId !== "string" || !res.sessionId) throw new Error("session/fork returned no session id")
      forked = res.sessionId as string
      await proc.setMode(forked, "default")
      await proc.closeSession(from)
      s.acpSessionId = forked
      s.acpToolsSignature = signature
      s.lastModelId = undefined
      s.lastStep = step.id
      s.inputAfterStep = false
      // The fork drops the step Esc cut, as agy did, so agy hears its text again with the next message.
      s.cutReply = step.cutText || undefined
      s.pendingPreambleSessionId = undefined
      await this.runStorageSet(s.sessionID, forked)
      await this.runPreambleDeliveredSet(s.sessionID, forked)
      return true
    } catch (err) {
      console.warn(`[antigravity-acp:${s.sessionID}] could not fork after a revert`, err)
      if (forked) await proc.closeSession(forked)
      return false
    }
  }

  /** The `oc` relay as the MCP server list for attaching an agy session. */
  private async relayServers(sessionID: string): Promise<AcpMcpServerHttp[]> {
    await this.mcpRelay.start()
    return [{ type: "http", name: "oc", url: this.mcpRelay.urlForSession(sessionID), headers: this.mcpRelay.authHeaders() }]
  }

  /**
   * Loads persisted per-bucket cooldowns once and shares the in-flight read:
   * concurrent callers await the same promise, so nobody proceeds on a
   * half-hydrated map and the storage read happens exactly once.
   */
  private loadPersistedCooldown(): Promise<void> {
    if (!this.cooldownLoadPromise) {
      this.cooldownLoadPromise = (async () => {
        const read = async (key: string): Promise<unknown> => {
          try {
            return await Effect.runPromise(this.ctx.storage.get(key))
          } catch {
            return undefined
          }
        }
        const applyRecord = (bucket: CooldownBucket, val: unknown) => {
          if (val && typeof val === "object") {
            const { until, reason } = val as { readonly until?: unknown; readonly reason?: unknown }
            if (typeof until === "number" && until > Date.now()) {
              const cur = this.cooldownsByBucket.get(bucket)
              if (!cur || until > cur.until) {
                this.cooldownsByBucket.set(bucket, {
                  until,
                  reason: typeof reason === "string" ? reason : "upstream error",
                })
              }
            }
          }
        }
        // Legacy single-key shape (pre-bucket) migrates into the global bucket.
        applyRecord("global", await read(COOLDOWN_STORAGE_KEY))
        for (const bucket of COOLDOWN_BUCKETS) {
          applyRecord(bucket, await read(`${COOLDOWN_STORAGE_KEY}:${bucket}`))
        }
      })()
    }
    return this.cooldownLoadPromise
  }

  private persistCooldownForBucket(bucket: CooldownBucket, until: number, reason: string): void {
    try {
      Effect.runFork(
        this.ctx.storage
          .set(`${COOLDOWN_STORAGE_KEY}:${bucket}`, { until, reason })
          .pipe(Effect.catch(() => Effect.void)),
      )
    } catch {}
  }

  private tripCircuitBreaker(reason: string, bucket: CooldownBucket): void {
    const until = Date.now() + 60_000
    const trimmed = reason.trim().slice(0, 180)
    this.cooldownsByBucket.set(bucket, { until, reason: trimmed })
    this.persistCooldownForBucket(bucket, until, trimmed)
  }

  /** Effective cooldown for a model: the global breaker wins, else its quota pool. */
  private cooldownForModel(modelID: string): { until: number; reason: string } | undefined {
    const now = Date.now()
    const g = this.cooldownsByBucket.get("global")
    if (g && g.until > now) return g
    const b = this.cooldownsByBucket.get(quotaBucketForModel(modelID))
    if (b && b.until > now) return b
    return undefined
  }

  private getOrCreateSession(sessionID: string): BridgeSession {
    let s = this.sessions.get(sessionID)
    if (!s) {
      s = {
        sessionID,
        cwd: this.defaultCwd,
        startGeneration: 0,
        lastUsed: Date.now(),
      }
      this.sessions.set(sessionID, s)
    }
    return s
  }

  updateContextSnapshot(
    sessionID: string,
    input: {
      readonly systemText: string
      readonly agent: string
      readonly tools: Record<string, { readonly description: string; readonly input: any }>
    },
  ): void {
    const s = this.getOrCreateSession(sessionID)
    // Fingerprint keys AND descriptions AND schemas: a same-keyed tool whose
    // description or input schema changed must rebuild the descriptors.
    const toolSignature = Object.entries(input.tools)
      .map(([name, info]) => {
        let schema: string
        try {
          const stringified = JSON.stringify(info.input ?? null)
          schema = typeof stringified === "string" ? stringified : String(typeof info.input)
        } catch {
          schema = String(typeof info.input)
        }
        return `${name}\0${info.description ?? ""}\0${schema}`
      })
      .sort()
      .join("\0")
    const prev = s.contextSnapshot
    if (
      prev &&
      prev.systemText === input.systemText &&
      prev.agent === input.agent &&
      prev.toolSignature === toolSignature
    ) {
      return
    }
    const { mcpDescriptors, mcpSafeToOriginal } = buildDescriptors(input.tools)
    s.contextSnapshot = {
      systemText: input.systemText,
      agent: input.agent,
      toolSignature,
      tools: input.tools,
      mcpDescriptors,
      mcpSafeToOriginal,
    }
  }

  async deleteSession(sessionID: string): Promise<void> {
    const s = this.sessions.get(sessionID)
    if (!s) return
    // Publish a completion barrier BEFORE doing anything async: new starts in
    // ensureAcpSession await this lock, so none reads storage or spawns until
    // our cleanup — including runStorageRemove below — has fully finished.
    let releaseReset!: () => void
    const resetGate = new Promise<void>((r) => {
      releaseReset = r
    })
    const prevReset = s.resetLock
    s.resetLock = resetGate
    try {
      if (prevReset) {
        try {
          await prevReset
        } catch {}
      }
      // Invalidate any in-flight ensureAcpSession start, then wait for it to
      // settle so it cannot install a stale proc after we clean up.
      s.startGeneration++
      const inFlight = s.startLock
      if (inFlight) {
        try {
          await inFlight
        } catch {}
      }
      await this.handleInterrupt(sessionID, "Session deleted")
      if (s.proc) {
        const proc = s.proc
        const acpSid = s.acpSessionId
        this.intentionallyDisposed.add(proc)
        s.proc = undefined
        s.acpSessionId = undefined
        if (acpSid) await proc.closeSession(acpSid)
        await proc.dispose()
        this.activeProcs.delete(proc)
      }
      await this.runStorageRemove(sessionID)
    } finally {
      if (s.resetLock === resetGate) s.resetLock = undefined
      releaseReset()
    }
    if (!s.activeTurn && !s.startLock) this.sessions.delete(sessionID)
  }

  /**
   * Soft reset for model-switch handoffs: closes the old ACP session
   * server-side but KEEPS the live `agy` proc (no respawn, no re-auth).
   * The next turn creates a fresh ACP session on the same proc with the
   * current tools and restores history via the transcript handoff.
   */
  async softResetForHandoff(sessionID: string): Promise<void> {
    const s = this.sessions.get(sessionID)
    if (s) {
      let releaseReset!: () => void
      const resetGate = new Promise<void>((r) => {
        releaseReset = r
      })
      const prevReset = s.resetLock
      s.resetLock = resetGate
      try {
        if (prevReset) {
          try {
            await prevReset
          } catch {}
        }
        s.startGeneration++
        const inFlight = s.startLock
        if (inFlight) {
          try {
            await inFlight
          } catch {}
        }
        await this.handleInterrupt(sessionID, "Session reset for handoff")
        await s.settlingPrompt
        if (s.proc && !s.proc.isClosed && s.acpSessionId) {
          try {
            await s.proc.closeSession(s.acpSessionId)
          } catch {}
        }
        s.acpSessionId = undefined
        s.acpToolsSignature = undefined
        s.lastModelId = undefined
        s.lastTitleSent = undefined
        s.titleUpdating = undefined
        s.pendingFreshHandoff = undefined
        s.pendingPreambleSessionId = undefined
        s.settlingPrompt = undefined
        s.lastContextUsed = undefined
        await this.runStorageRemove(sessionID)
      } finally {
        if (s.resetLock === resetGate) s.resetLock = undefined
        releaseReset!()
      }
    }
  }

  beginRequest(sessionID: string) {
    const s = this.getOrCreateSession(sessionID)
    // A new primary may overtake the old execution's terminal event. A pending setup or
    // transcript has not dispatched any OpenCode tools, so it cannot be a continuation.
    if (s.requestID && (s.setupProc || s.startLock || s.activeHandoff)) {
      void this.stopExecution(sessionID, "Superseded", s.requestID)
    }
    s.requestID = crypto.randomUUID()
    s.lastUsed = Date.now()
    return s.requestID
  }

  async stopExecution(sessionID: string, reason: string, requestID: string): Promise<void> {
    const s = this.sessions.get(sessionID)
    if (!s || s.requestID !== requestID) return
    s.requestID = undefined
    if (s.startLock || s.setupProc) s.startGeneration++
    // The stopped caller observes its own setup failure; the replacement waits only for cleanup.
    if (s.startLock) s.settlingPrompt = s.startLock.catch(() => {})
    if (s.setupProc) {
      const proc = s.setupProc
      s.setupProc = undefined
      if (s.proc === proc) s.proc = undefined
      s.lastModelId = undefined
      this.intentionallyDisposed.add(proc)
      this.activeProcs.delete(proc)
      await proc.dispose()
      return
    }
    if (s.activeHandoff && s.proc && s.acpSessionId) {
      s.proc.notifyCancel(s.acpSessionId)
      this.settleCancelled(s, s.activeHandoff)
    }
    await this.handleInterrupt(sessionID, reason)
  }

  // Start the grace period at Stop, not at the next prompt (which may never come).
  private settleCancelled(s: BridgeSession, pending: Promise<void>) {
    const proc = s.proc
    let timer: ReturnType<typeof setTimeout>
    const timeout = new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), SETTLING_PROMPT_TIMEOUT_MS)
    })
    const barrier = Promise.race([pending, timeout]).then(async (hung) => {
      clearTimeout(timer)
      if (!hung || !proc || s.proc !== proc || s.settlingPrompt !== barrier) return
      this.intentionallyDisposed.add(proc)
      this.activeProcs.delete(proc)
      s.proc = undefined
      s.acpSessionId = undefined
      s.lastModelId = undefined
      s.conversationStale = true
      await Promise.all([proc.dispose(), this.runStorageRemove(s.sessionID)])
    }).finally(() => {
      if (s.settlingPrompt === barrier) s.settlingPrompt = undefined
    })
    s.settlingPrompt = barrier
  }

  async interruptTool(sessionID: string, callID: string) {
    if (this.sessions.get(sessionID)?.activeTurn?.dispatchedCallIds.has(callID))
      await this.handleInterrupt(sessionID, "Interrupted by user")
  }

  async handleInterrupt(sessionID: string, reason = "Cancelled"): Promise<void> {
    const s = this.sessions.get(sessionID)
    if (!s?.activeTurn) return
    const turn = s.activeTurn
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }
    // NOTE: do NOT detach the controller here — finishControllerWithError
    // detaches it itself after enqueueing the error + close. Detaching first
    // would orphan the stream: the error would sit in bufferedParts and any
    // reader would hang forever on a never-closing stream.
    for (const call of turn.pendingMcpCalls.values()) {
      if (!call.resolved) {
        call.resolved = true
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
        call.resolve({
          content: [{ type: "text", text: reason }],
          isError: true,
        })
      } else {
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
      }
    }
    turn.pendingMcpCalls.clear()
    turn.dispatchedCallIds.clear()

    s.cutReply = turn.writingText
    this.finishControllerWithError(turn, new Error(reason))
    s.activeTurn = undefined
    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      if (s.settlingPrompt) this.settleCancelled(s, s.settlingPrompt)
      await s.proc.cancel(s.acpSessionId)
    }
  }

  private finishTurnCleanStop(
    s: BridgeSession,
    turn: ActiveTurn,
    text: string,
    rawFinish: string,
    local = false,
  ): void {
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }
    for (const call of turn.pendingMcpCalls.values()) {
      if (!call.resolved) {
        call.resolved = true
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
        call.resolve({
          content: [{ type: "text", text }],
          isError: true,
        })
      } else {
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
      }
    }
    turn.pendingMcpCalls.clear()
    turn.dispatchedCallIds.clear()

    this.closeOpenBlocks(turn)
    this.finishUnconfirmedNativeTools(turn)
    const textId = `t_${++turn.partSeq}`
    const meta = local
      ? { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } }
      : { providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } } }
    this.emitPart(turn, {
      type: "text-start",
      id: textId,
      ...meta,
    })
    this.emitPart(turn, {
      type: "text-delta",
      id: textId,
      delta: text,
    })
    this.emitPart(turn, {
      type: "text-end",
      id: textId,
      ...meta,
    })
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified: "stop", raw: rawFinish },
      usage: buildUsage(turn.usage, s.lastContextUsed),
      ...meta,
    })
    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
    }
  }

  /**
   * Closes the agy of a session that had no turn for `idleCloseMs`; the next message resumes the conversation in a new
   * one. A turn stays open while a tool or a question waits for its result, and what a session started in the
   * background runs in OpenCode, not in agy, so neither is cut off.
   */
  private closeIdle() {
    for (const s of this.sessions.values()) {
      if (s.activeTurn || s.startLock || s.setupProc || s.resetLock || s.settlingPrompt || s.activeHandoff)
        s.lastUsed = Date.now()
      const proc = s.proc
      if (!proc || Date.now() - s.lastUsed < this.idleCloseMs) continue
      this.intentionallyDisposed.add(proc)
      this.activeProcs.delete(proc)
      s.proc = undefined
      s.lastModelId = undefined
      // A message that arrives now waits until the old agy has let go of the conversation.
      const closed = proc.dispose().finally(() => {
        if (s.resetLock === closed) s.resetLock = undefined
      })
      s.resetLock = closed
    }
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    clearInterval(this.idleTimer)
    const snapshot = [...this.sessions.values()]
    for (const s of snapshot) {
      if (s.activeTurn) {
        this.finishTurnCleanStop(
          s,
          s.activeTurn,
          "Plugin reloaded (e.g. file saved during development) — agy sessions were torn down. Send a new message to continue; history restores via the transcript handoff.",
          "plugin_unloaded",
          true,
        )
      }
    }
    const disposeJobs: Promise<void>[] = []
    for (const s of snapshot) {
      if (s.proc) {
        const proc = s.proc
        const acpSid = s.acpSessionId
        this.intentionallyDisposed.add(proc)
        s.proc = undefined
        s.acpSessionId = undefined
        if (!proc.isClosed && acpSid) {
          try {
            proc.notifyCancel(acpSid)
          } catch {}
        }
        this.activeProcs.delete(proc)
        disposeJobs.push(
          (async () => {
            try {
              await proc.dispose()
            } catch {}
          })(),
        )
      }
    }
    await Promise.allSettled(disposeJobs)
    const remaining = [...this.activeProcs]
    await Promise.allSettled(
      remaining.map(async (proc) => {
        this.intentionallyDisposed.add(proc)
        try {
          await proc.dispose()
        } catch {}
      }),
    )
    this.activeProcs.clear()
    this.sessions.clear()
    try {
      await this.mcpRelay.stop()
    } catch {}
  }

  private async runStorageGet(sessionID: string): Promise<string | undefined> {
    try {
      const val = await Effect.runPromise(this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`))
      return typeof val === "string" && val.length > 0 ? val : undefined
    } catch {
      return undefined
    }
  }

  private async runStorageSet(sessionID: string, acpSessionId: string): Promise<void> {
    try {
      await Effect.runPromise(
        this.ctx.storage.set(`${STORAGE_KEY_PREFIX}${sessionID}`, acpSessionId),
      )
    } catch {}
  }

  private async runStorageRemove(sessionID: string): Promise<void> {
    try {
      await Effect.runPromise(this.ctx.storage.remove(`${STORAGE_KEY_PREFIX}${sessionID}`))
    } catch {}
    try {
      await Effect.runPromise(this.ctx.storage.remove(`${PREAMBLE_STORAGE_KEY_PREFIX}${sessionID}`))
    } catch {}
  }

  private async runPreambleDeliveredGet(sessionID: string): Promise<string | undefined> {
    try {
      const val = await Effect.runPromise(
        this.ctx.storage.get(`${PREAMBLE_STORAGE_KEY_PREFIX}${sessionID}`),
      )
      return typeof val === "string" && val.length > 0 ? val : undefined
    } catch {
      return undefined
    }
  }

  private async runPreambleDeliveredSet(sessionID: string, acpSessionId: string): Promise<void> {
    try {
      await Effect.runPromise(
        this.ctx.storage.set(`${PREAMBLE_STORAGE_KEY_PREFIX}${sessionID}`, acpSessionId),
      )
    } catch {}
  }

  private async ensureAcpSession(
    s: BridgeSession,
  ): Promise<{ proc: AcpProcess; acpSessionId: string; freshSession: boolean }> {
    if (this.disposed) throw new PluginDisposedError()
    // Join in-flight work instead of fanning out, so only one spawner ever
    // exists and no orphan procs are left behind. A failed or invalidated start
    // fails its joiners too. Each continue follows a settled await, so the loop
    // always terminates (return or single-spawner break).
    for (;;) {
      if (this.disposed) throw new PluginDisposedError()
      // A reset in progress tears down proc + storage; wait for its completion
      // barrier before reading storage or spawning a replacement.
      const reset = s.resetLock
      if (reset) {
        try {
          await reset
        } catch {}
        continue
      }
      const lock = s.startLock
      if (lock) {
        await lock
        continue
      }
      if (s.proc && !s.proc.isClosed && s.acpSessionId) {
        // `agy acp` reads `tools/list` and the appended instructions when a session is attached: if the live
        // snapshot differs from what this session was attached with (a mid-session tool, agent or instruction
        // change), attach it again.
        if (s.acpToolsSignature !== undefined && s.acpToolsSignature !== acpToolsSignatureFor(s)) {
          const proc = s.proc
          const staleId = s.acpSessionId
          const mcpServers = await this.relayServers(s.sessionID)
          // `session/resume` on the loaded session refetches `tools/list` and swaps the appended instructions
          // while keeping the conversation. It resets the model and mode, so both are applied again.
          // The snapshot can change while the request is in flight; the stored signature must describe what
          // agy was given, so the next turn notices the difference.
          const signature = acpToolsSignatureFor(s)
          s.lastModelId = undefined
          try {
            await proc.resumeSession({
              sessionId: staleId,
              cwd: s.cwd,
              mcpServers,
              systemPromptAppend: s.contextSnapshot?.systemText,
            })
          } catch (err) {
            if (s.proc !== proc) throw err
            if (!mayFallBackToNewSession(err)) {
              // The session still works with the tools and instructions it was attached with.
              console.warn(`[antigravity-acp:${s.sessionID}] could not refresh tools and instructions`, err)
              return { proc, acpSessionId: staleId, freshSession: false }
            }
            // agy no longer has the session: start over below.
            s.acpSessionId = undefined
            s.acpToolsSignature = undefined
            break
          }
          // Stored only once the mode is back: if `set_mode` fails, the next turn attaches again.
          await proc.setMode(staleId, "default")
          s.acpToolsSignature = signature
          return { proc, acpSessionId: staleId, freshSession: false }
        } else {
          return { proc: s.proc, acpSessionId: s.acpSessionId, freshSession: false }
        }
      }
      break
    }
    if (this.disposed) throw new PluginDisposedError()

    // Capture the generation up front: a concurrent deleteSession() /
    // softResetForHandoff() invalidates this start before it installs s.proc.
    const startGeneration = s.startGeneration
    // Re-checked after every await below: an invalidation landing mid-start
    // must abort before any further side effects (spawn, storage read, resume,
    // session/new), not just before install.
    const throwIfStale = () => {
      if (s.startGeneration !== startGeneration) throw new StaleAcpStartError()
    }
    let freshSession = false
    // Boxed so the adoption below survives analysis: assignments made inside
    // the start closure are invisible to outer control-flow narrowing, which
    // would otherwise shrink a plain `let` to its `undefined` initializer.
    const adoption: { winner?: { proc: AcpProcess; acpSessionId: string } } = {}
    const startPromise = (async () => {
      try {
        const info = await Effect.runPromise(
          this.ctx.session.get({ sessionID: s.sessionID as any }),
        )
        const dir = (info as any)?.location?.directory ?? (info as any)?.directory
        if (typeof dir === "string" && dir.length > 0) {
          s.cwd = dir
        }
      } catch {}

      if (this.disposed) throw new PluginDisposedError()
      const mcpServers = await this.relayServers(s.sessionID)
      if (this.disposed) throw new PluginDisposedError()
      throwIfStale()

      let disposedByBridge = false
      // Reuse the session's live proc when it survived a soft handoff reset
      // (no respawn/re-auth: MCP servers attach per session/new).
      const liveProc = s.proc && !s.proc.isClosed ? s.proc : undefined
      const proc: AcpProcess =
        liveProc ??
        this.createProcFn({
          cwd: s.cwd,
          sessionID: s.sessionID,
          onUpdate: (sid, update) => {
            if (s.proc !== proc || sid !== s.acpSessionId || !s.activeTurn) return
            if (typeof update.messageId === "string") s.lastStep = update.messageId
            this.handleAcpUpdate(s, update)
          },
          onPermissionRequest: (params) => this.handlePermissionRequest(s, params),
          onElicitation: (params) => this.handleElicitation(s, params),
          onExit: (code, signal, tail) => {
            this.handleProcExit(s, proc, code, signal, tail, disposedByBridge)
          },
        })
      this.activeProcs.add(proc)
      s.setupProc = proc

      try {
        if (!liveProc) {
          await proc.initialize()
          if (this.disposed) throw new PluginDisposedError()
          // Explicit ACP auth: gemini-api-key when GEMINI_API_KEY is set,
          // else ANTIGRAVITY_ACP_AUTH_METHOD override, else oauth-personal.
          // Benign already-authenticated errors are ignored so cached/env auth works.
          try {
            await proc.authenticate()
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err
          }
        }
        if (this.disposed) throw new PluginDisposedError()
        // Unbounded waits above (initialize/authenticate, possibly gated for a
        // long time): re-check before touching storage or the ACP session.
        throwIfStale()
        const storedId = s.acpSessionId ?? (await this.runStorageGet(s.sessionID))
        if (s.startGeneration !== startGeneration) throw new StaleAcpStartError()
        if (this.disposed) throw new PluginDisposedError()
        let res: any
        let resumedSessionId: string | undefined
        // Taken in the same tick as each attach request, for the reason given at the re-attach above.
        let signature = acpToolsSignatureFor(s)
        if (storedId) {
          try {
            res = await proc.resumeSession({
              sessionId: storedId,
              cwd: s.cwd,
              mcpServers,
              systemPromptAppend: s.contextSnapshot?.systemText,
            })
            // ACP allows session/resume to succeed with `{}` without echoing the sessionId.
            if (res && typeof res === "object" && !Array.isArray(res)) {
              resumedSessionId =
                typeof res.sessionId === "string" && res.sessionId.length > 0 ? res.sessionId : storedId
            }
          } catch (err) {
            if (s.startGeneration === startGeneration && !mayFallBackToNewSession(err)) throw new AcpResumeFailedError(err)
            res = undefined
          }
          if (s.startGeneration !== startGeneration) throw new StaleAcpStartError()
        }

        if (this.disposed) throw new PluginDisposedError()
        if (!resumedSessionId) {
          freshSession = true
          signature = acpToolsSignatureFor(s)
          res = await proc.newSession({
            cwd: s.cwd,
            mcpServers,
            systemPromptAppend: s.contextSnapshot?.systemText,
          })
        }

        const deliveredPreambleId = freshSession
          ? undefined
          : await this.runPreambleDeliveredGet(s.sessionID)
        if (this.disposed) throw new PluginDisposedError()
        // Mode flipped (or session reset) while this start was in flight:
        // let the catch block dispose the stale proc without installing it.
        throwIfStale()
        if (s.proc && !s.proc.isClosed && s.acpSessionId) {
          // Lost a concurrent-start race after the entry check (defense in
          // depth — the join loop above normally prevents this): dispose our
          // just-created proc and adopt the winner instead of orphaning it.
          disposedByBridge = true
          this.activeProcs.delete(proc)
          await proc.dispose()
          adoption.winner = { proc: s.proc, acpSessionId: s.acpSessionId }
          return
        }
        s.proc = proc
        const attached = resumedSessionId ?? String(res.sessionId)
        // After an idle close the bridge still knows where this conversation stands.
        if (s.acpSessionId !== attached) {
          s.acpSessionId = attached
          s.agyLine = s.acpSessionId
          s.cutReply = undefined
          s.lastStep = undefined
          s.inputAfterStep = !freshSession
          if (!freshSession && deliveredPreambleId === undefined) {
            // Pre-upgrade resume: sessions stored before the preamble marker
            // existed have an id but no marker, and already own history — treat
            // the preamble as delivered instead of injecting it mid-conversation.
            s.pendingPreambleSessionId = undefined
            await this.runPreambleDeliveredSet(s.sessionID, s.acpSessionId)
          } else {
            s.pendingPreambleSessionId =
              freshSession || deliveredPreambleId !== s.acpSessionId ? s.acpSessionId : undefined
          }
        }
        s.acpToolsSignature = signature
        await this.runStorageSet(s.sessionID, s.acpSessionId)

        if (hasLiveModelCatalog(res)) {
          const live = normalizeCatalog(buildModelCatalog(res))
          if (live.length > 0 && catalogSignature(live) !== catalogSignature(this.catalog)) {
            const updatedAt = Date.now()
            this.catalog = live
            sharedCatalog = live
            sharedCatalogUpdatedAt = updatedAt
            void this.persistCatalog(live, updatedAt)
            if (!this.disposed) {
              this.onCatalogChanged?.()
            }
          }
        }

        // agy's own settings may start a session in another mode, and a resume resets it. Only in `default` does
        // agy ask before running a command, which is where its command tool is refused for OpenCode's `shell`.
        await proc.setMode(s.acpSessionId, "default")
        if (this.disposed) throw new PluginDisposedError()
      } catch (err) {
        disposedByBridge = true
        this.activeProcs.delete(proc)
        this.intentionallyDisposed.add(proc)
        if (s.proc === proc) {
          s.proc = undefined
          s.acpSessionId = undefined
          s.acpToolsSignature = undefined
        }
        await proc.dispose()
        throw err
      }
    })()

    s.startLock = startPromise.finally(() => {
      if (s.startGeneration === startGeneration) s.setupProc = undefined
      s.startLock = undefined
    })
    await s.startLock
    // Adopted a concurrent winner that installed while we were in flight
    // (defense-in-depth; the join loop above normally prevents this).
    const winner = adoption.winner
    if (winner) {
      if (this.disposed) throw new PluginDisposedError()
      return { proc: winner.proc, acpSessionId: winner.acpSessionId, freshSession: false }
    }
    if (this.disposed || !s.proc || !s.acpSessionId) {
      throw new PluginDisposedError()
    }
    return { proc: s.proc, acpSessionId: s.acpSessionId, freshSession }
  }

  private handleProcExit(
    s: BridgeSession,
    proc: AcpProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    tail: string,
    disposedByBridge = false,
  ): void {
    this.activeProcs.delete(proc)
    if (
      disposedByBridge ||
      this.disposed ||
      this.intentionallyDisposed.has(proc) ||
      (s.proc && s.proc !== proc)
    ) {
      return
    }
    s.acpSessionId = undefined
    s.acpToolsSignature = undefined
    s.lastModelId = undefined
    s.settlingPrompt = undefined
    s.pendingFreshHandoff = undefined
    if (s.activeTurn) {
      const turn = s.activeTurn
      if (turn.flushTimer) {
        clearTimeout(turn.flushTimer)
        turn.flushTimer = undefined
      }
      this.finishControllerWithError(
        turn,
        new Error(`agy acp exited (code=${code}, signal=${signal})${tail ? `: ${tail.split("\n").at(-1)}` : ""}`),
      )
      for (const c of turn.pendingMcpCalls.values()) {
        if (!c.resolved) {
          c.resolved = true
          try {
            c.abortCleanup?.()
          } catch {}
          c.abortCleanup = undefined
          c.resolve({ content: [{ type: "text", text: "ACP process exited" }], isError: true })
        } else {
          try {
            c.abortCleanup?.()
          } catch {}
          c.abortCleanup = undefined
        }
      }
      turn.pendingMcpCalls.clear()
      turn.dispatchedCallIds.clear()
      turn.bufferedParts.length = 0
      s.activeTurn = undefined
    }
    if (s.proc === proc) s.proc = undefined
  }

  private async handlePermissionRequest(
    s: BridgeSession,
    params: AcpPermissionRequestParams,
  ): Promise<AcpPermissionOutcome> {
    const opts = params.options ?? []
    const allowOpt =
      opts.find((o) => o.kind === "allow_once") ?? opts.find((o) => o.kind === "allow_always")
    const denyOpt = opts.find((o) => o.kind === "reject_once") ?? opts.find((o) => o.kind === "reject_always")

    const toolName = String(params.toolCall?.name ?? params.toolCall?.kind ?? "unknown")
    // Always allow the internal MCP relay inside ACP: OpenCode itself enforces real permissions when running the tool!
    if (isOpenCodeRelayTool(toolName, params.toolCall?.rawInput)) {
      return allowOpt
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : { outcome: "cancelled" }
    }

    // Commands belong to OpenCode's `shell`: only there can a command move to the background, report back when it
    // finishes, and be seen and stopped by the user. Any one sign of agy's command tool refuses the request.
    const rawInput = params.toolCall?.rawInput
    if (
      params.toolCall?.kind === "execute" ||
      mapNativeTool(toolName, params.toolCall?.kind, rawInput).toolName === "shell" ||
      typeof (rawInput as { CommandLine?: unknown } | undefined)?.CommandLine === "string"
    ) {
      return denyOpt ? { outcome: "selected", optionId: denyOpt.optionId } : { outcome: "cancelled" }
    }

    const title = String(params.toolCall?.title ?? toolName)
    const resources: string[] = []
    if (Array.isArray(params.toolCall?.locations)) {
      for (const loc of params.toolCall.locations) {
        if (loc?.path) resources.push(loc.path)
      }
    }
    if (resources.length === 0) resources.push(title)

    try {
      await Effect.runPromise(
        this.ctx.permission.assert({
          sessionID: s.sessionID as any,
          agent: (s.contextSnapshot?.agent ?? "build") as any,
          action: `antigravity.${params.toolCall?.kind ?? toolName}`,
          resources,
          metadata: {
            tool: toolName,
            title,
            rawInput: params.toolCall?.rawInput,
          },
        }),
      )
      return allowOpt
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : { outcome: "cancelled" }
    } catch {
      return denyOpt
        ? { outcome: "selected", optionId: denyOpt.optionId }
        : { outcome: "cancelled" }
    }
  }

  private async handleElicitation(
    s: BridgeSession,
    params: AcpElicitationRequestParams,
  ): Promise<AcpElicitationResponse> {
    let bridged
    try {
      bridged = elicitationToQuestions(params)
    } catch (err) {
      this.diag(s, "question bridge: failed to translate elicitation", err)
      return { action: "cancel" }
    }
    if (!bridged) {
      this.diag(s, "question bridge: declined unsupported elicitation form", undefined, {
        mode: params.mode,
      })
      return { action: "decline" }
    }
    const answers = await this.askOpenCodeQuestions(s, bridged.questions, params.toolCallId)
    if (!answers) {
      this.diag(s, "question bridge: question cancelled or unavailable")
      return { action: "cancel" }
    }
    const content = bridged.respond(answers)
    if (!content) {
      this.diag(s, "question bridge: no answers, cancelling elicitation")
      return { action: "cancel" }
    }
    return { action: "accept", content }
  }

  /** Non-fatal diagnostic for the question bridge; never surfaces as an error. */
  private diag(
    s: BridgeSession,
    message: string,
    err?: unknown,
    meta?: Record<string, unknown>,
  ): void {
    const detail = err instanceof Error ? err.message : err === undefined ? undefined : String(err)
    try {
      console.warn(
        `[antigravity-acp:${s.sessionID}] ${message}${detail ? ` (${detail})` : ""}`,
        meta ?? "",
      )
    } catch {}
  }

  /**
   * Asks through OpenCode's native `question` tool by emitting a tool call in
   * the active turn, like a relayed MCP call. Resolves with one answer list per
   * question, or `undefined` when the question is unavailable or dismissed.
   */
  private async askOpenCodeQuestions(
    s: BridgeSession,
    questions: readonly OpenCodeQuestion[],
    toolCallIdHint?: string,
  ): Promise<Array<string[] | undefined> | undefined> {
    const turn = s.activeTurn
    if (!turn || !s.contextSnapshot?.tools[OPENCODE_QUESTION_TOOL]) {
      this.diag(s, "question bridge: OpenCode question tool unavailable")
      return undefined
    }
    const nativeToolCallId = this.findNativeQuestionCall(turn, questions, toolCallIdHint)
    if (!nativeToolCallId) {
      this.diag(s, "question bridge: could not identify agy's ask_question call", undefined, {
        openNativeTools: [...turn.activeNativeTools.keys()].length,
      })
    }

    const toolCallId = `oc_question_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`
    const result = await new Promise<McpCallToolResult>((resolve) => {
      turn.pendingMcpCalls.set(toolCallId, {
        toolCallId,
        mcpName: OPENCODE_QUESTION_TOOL,
        openCodeToolName: OPENCODE_QUESTION_TOOL,
        args: { questions },
        emittedToOpenCode: false,
        resolved: false,
        resolve,
        userQuestion: true,
        nativeToolCallId,
        bypassNativeTools: nativeToolCallId === undefined,
      })
      this.scheduleFlushToolCalls(s, turn)
    })
    if (result.isError) return undefined
    const parsed = parseQuestionToolAnswers(result.content.map((c) => c.text).join("\n"), questions)
    if (!parsed) this.diag(s, "question bridge: could not parse OpenCode answers")
    return parsed
  }

  /**
   * Identifies agy's open ask_question call: the ACP-provided tool call ID,
   * else the open call whose title/name/input names the question or the
   * ask_question tool. Never guesses an unrelated tool: settling the wrong
   * call would fabricate its result and drop its real output.
   */
  private findNativeQuestionCall(
    turn: ActiveTurn,
    questions: readonly OpenCodeQuestion[],
    hint?: string,
  ): string | undefined {
    if (hint && turn.activeNativeTools.has(hint)) return hint
    const open = [...turn.activeNativeTools.keys()]
    const firstQuestion = questions[0]?.question
    if (firstQuestion) {
      const byText = open.find((id) => turn.nativeToolText?.get(id)?.includes(firstQuestion))
      if (byText) return byText
    }
    return open.find((id) => /ask_question/i.test(turn.nativeToolText?.get(id) ?? ""))
  }

  private async handleIncomingMcpCall(
    sessionID: string,
    mcpToolName: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<McpCallToolResult> {
    const s = this.sessions.get(sessionID)
    const turn = s?.activeTurn
    if (!s || !turn || turn.promptSettled) {
      return {
        content: [{ type: "text", text: "No active Antigravity turn to execute OpenCode tool." }],
        isError: true,
      }
    }

    const openCodeToolName = s.contextSnapshot?.mcpSafeToOriginal.get(mcpToolName) ?? mcpToolName
    const toolCallId = `oc_relay_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`

    return new Promise<McpCallToolResult>((answer) => {
      const resolve = (res: McpCallToolResult) => {
        clearTimeout(deferTimer)
        answer(res)
      }
      const entry: PendingMcpCall = {
        toolCallId,
        mcpName: mcpToolName,
        openCodeToolName,
        args,
        emittedToOpenCode: false,
        resolved: false,
        resolve,
      }
      turn.pendingMcpCalls.set(toolCallId, entry)
      // agy fails an MCP call after three minutes, and a server passed over ACP cannot raise that limit. A tool
      // OpenCode is still running is answered just before it; doStream sends the real result as a message.
      const deferTimer = setTimeout(() => {
        if (entry.resolved) return
        entry.resolved = true
        if (!entry.emittedToOpenCode) {
          // OpenCode is still running an earlier call of this turn and takes one step at a time.
          turn.pendingMcpCalls.delete(toolCallId)
          return answer({
            content: [{ type: "text", text: "OpenCode is still busy with an earlier tool call. Call this tool again later." }],
            isError: true,
          })
        }
        entry.deferred = true
        answer({
          content: [
            {
              type: "text",
              text: `\`${openCodeToolName}\` is still running in OpenCode. Its result will reach you as a <background-result> message when it finishes. Do not call it again. Until then OpenCode's other tools are busy: work with your own tools or end your turn.`,
            },
          ],
        })
      }, this.mcpDeferMs)

      const onAbort = () => {
        if (!entry.resolved) {
          entry.resolved = true
          entry.abortCleanup = undefined
          turn.pendingMcpCalls.delete(toolCallId)
          resolve({
            content: [{ type: "text", text: "MCP tool call aborted by ACP host." }],
            isError: true,
          })
        }
      }
      signal.addEventListener("abort", onAbort, { once: true })
      entry.abortCleanup = () => signal.removeEventListener("abort", onAbort)

      this.scheduleFlushToolCalls(s, turn)
    })
  }

  private scheduleFlushToolCalls(s: BridgeSession, turn: ActiveTurn): void {
    if (turn.flushTimer) clearTimeout(turn.flushTimer)
    turn.flushTimer = setTimeout(() => {
      turn.flushTimer = undefined
      this.tryFlushToolCalls(s, turn)
    }, 60)
  }

  private tryFlushToolCalls(s: BridgeSession, turn: ActiveTurn): void {
    if (!turn.controller) return
    const unsent = [...turn.pendingMcpCalls.values()].filter(
      (c) => !c.emittedToOpenCode && (!turn.promptSettled || c.userQuestion),
    )
    if (unsent.length === 0) return

    // agy's own ask_question call stays open until it is answered, so close
    // just that call here (only when it was positively identified); its later
    // updates are ignored. Text blocks close before the tool-result, matching
    // the rest of this file's ordering.
    const settleIds = new Set<string>()
    for (const call of unsent) {
      if (call.nativeToolCallId) settleIds.add(call.nativeToolCallId)
    }
    const bypass = unsent.some((c) => c.bypassNativeTools)
    if (settleIds.size > 0) {
      this.closeOpenBlocks(turn)
      for (const id of settleIds) this.settleNativeToolForUserInput(turn, id)
    }
    // Remaining open native tools block the normal flush. A question with no
    // identifiable native call may still ask the user, so it is not dropped.
    if (turn.activeNativeTools.size > 0 && !bypass) return
    if (settleIds.size === 0) this.closeOpenBlocks(turn)

    for (const call of unsent) {
      call.emittedToOpenCode = true
      turn.dispatchedCallIds.add(call.toolCallId)
      const jsonInput = JSON.stringify(call.args ?? {})
      this.emitPart(turn, {
        type: "tool-input-start",
        id: call.toolCallId,
        toolName: call.openCodeToolName,
        providerExecuted: false,
      })
      this.emitPart(turn, {
        type: "tool-input-delta",
        id: call.toolCallId,
        delta: jsonInput,
      })
      this.emitPart(turn, {
        type: "tool-input-end",
        id: call.toolCallId,
      })
      this.emitPart(turn, {
        type: "tool-call",
        toolCallId: call.toolCallId,
        toolName: call.openCodeToolName,
        input: jsonInput,
        providerExecuted: false,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }

    this.finishStep(s, turn)
  }

  /** Ends the OpenCode step but not the turn, which its next step carries on. */
  private finishStep(s: BridgeSession, turn: ActiveTurn): void {
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage: buildUsage(undefined, s.lastContextUsed),
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
  }

  private detachController(turn: ActiveTurn): ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined {
    const ctrl = turn.controller
    turn.controller = undefined
    const cleanup = turn.controllerCleanup
    turn.controllerCleanup = undefined
    cleanup?.()
    return ctrl
  }

  /** Records a message in OpenCode's inbox; without a `delivery` it has left. */
  noteWaitingInput(sessionID: string, inboxID: string, delivery?: "steer" | "queue"): void {
    const s = this.sessions.get(sessionID)
    if (!s) return
    s.waitingInput ??= new Map()
    if (delivery) s.waitingInput.set(inboxID, delivery)
    else s.waitingInput.delete(inboxID)
    const turn = s.activeTurn
    if (turn && !turn.openReasoningId && (!turn.openTextId || turn.textCounted)) this.stepAside(s, turn)
  }

  isWaitingInput(sessionID: string, inboxID: string): boolean {
    return this.sessions.get(sessionID)?.waitingInput?.has(inboxID) ?? false
  }

  /**
   * OpenCode delivers a waiting message between steps, but agy runs its own tools within one step. Ending that step
   * lets the message in; the next one picks the turn up again and steers agy with it.
   */
  private stepAside(s: BridgeSession, turn: ActiveTurn): void {
    if (![...(s.waitingInput?.values() ?? [])].includes("steer")) return
    if (!turn.controller || !turn.stepHasOutput || turn.promptSettled) return
    if (turn.activeNativeTools.size > 0 || turn.pendingMcpCalls.size > 0) return
    turn.steppedAside = true
    this.closeOpenBlocks(turn)
    this.finishStep(s, turn)
  }

  /**
   * OpenCode is about to go idle. True when a turn whose step ended for a message that has been withdrawn since has
   * more to show, so the session needs another step to follow it.
   */
  hasUnattendedTurn(sessionID: string): boolean {
    const s = this.sessions.get(sessionID)
    const turn = s?.activeTurn
    if (!s || !turn?.steppedAside) return false
    if (!turn.promptSettled || turn.promptError || turn.bufferedParts.length > 0) return true
    this.finalizeTurnStop(s, turn)
    return false
  }

  private createBoundStream(
    s: BridgeSession,
    turn: ActiveTurn,
    abortSignal: AbortSignal | undefined,
    onStart: (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>) => void,
  ): ReadableStream<LanguageModelV3StreamPart> {
    let stepController: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        stepController = controller
        turn.controller = controller
        turn.stepHasOutput = turn.bufferedParts.some(isVisiblePart)
        if (abortSignal) {
          const onAbort = () => {
            if (turn.controller === stepController) {
              void this.handleInterrupt(s.sessionID, "Aborted")
            }
          }
          if (abortSignal.aborted) {
            onAbort()
          } else {
            abortSignal.addEventListener("abort", onAbort, { once: true })
            turn.controllerCleanup = () => abortSignal.removeEventListener("abort", onAbort)
          }
        }
        controller.enqueue({ type: "stream-start", warnings: [] })
        onStart(controller)
      },
      cancel: () => {
        if (turn.controller === stepController) {
          void this.handleInterrupt(s.sessionID, "Stream cancelled")
        }
      },
    })
  }

  private emitPart(turn: ActiveTurn, part: LanguageModelV3StreamPart): void {
    if (isVisiblePart(part)) turn.stepHasOutput = true
    if (turn.controller) {
      try {
        turn.controller.enqueue(part)
        return
      } catch {}
    }
    turn.bufferedParts.push(part)
  }

  private closeOpenBlocks(turn: ActiveTurn): void {
    if (turn.openReasoningId) {
      const id = turn.openReasoningId
      turn.openReasoningId = undefined
      this.emitPart(turn, {
        type: "reasoning-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    if (turn.openTextId) {
      const id = turn.openTextId
      turn.openTextId = undefined
      this.emitPart(turn, {
        type: "text-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
  }

  private finishControllerWithError(turn: ActiveTurn, error: Error): void {
    const ctrl = this.detachController(turn)
    if (!ctrl) {
      turn.bufferedParts.push({ type: "error", error })
      return
    }
    try {
      ctrl.enqueue({ type: "error", error })
      ctrl.close()
    } catch {}
  }

  private handleAcpUpdate(s: BridgeSession, update: AcpSessionUpdate): void {
    const kind = update.sessionUpdate
    if (kind === "session_info_update" && typeof update.title === "string" && update.title.trim()) {
      const title = update.title.trim()
      if (s.lastTitleSent !== title && !s.titleUpdating) {
        // Only replace OpenCode's placeholder title, never one the user set, and remember the
        // suggestion only once the update succeeded so a failed update can be retried.
        s.titleUpdating = true
        Effect.runFork(
          Effect.suspend(() => this.ctx.session.get({ sessionID: s.sessionID as any })).pipe(
            Effect.flatMap((info) => {
              if (!info || typeof info !== "object" || !isDefaultSessionTitle((info as any).title)) {
                return Effect.void
              }
              return this.ctx.session.update({ sessionID: s.sessionID as any, title }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    s.lastTitleSent = title
                  }),
                ),
              )
            }),
            Effect.catchCause(() => Effect.void),
            Effect.ensuring(
              Effect.sync(() => {
                s.titleUpdating = false
              }),
            ),
          ),
        )
      }
      return
    }

    if (kind === "usage_update") {
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
        s.lastContextUsed = update.used
      }
      if (s.activeTurn) {
        s.activeTurn.textCounted = true
        this.stepAside(s, s.activeTurn)
      }
      return
    }

    const turn = s.activeTurn
    if (!turn) return
    if (typeof update.messageId === "string" && update.messageId !== turn.writingStep) {
      turn.writingStep = update.messageId
      turn.writingText = undefined
    }

    if (kind === "agent_thought_chunk") {
      const text = (update.content as any)?.text
      if (typeof text !== "string" || text.length === 0) return
      if (turn.openTextId) {
        const tid = turn.openTextId
        turn.openTextId = undefined
        this.emitPart(turn, {
          type: "text-end",
          id: tid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      if (!turn.openReasoningId) {
        turn.openReasoningId = `r_${++turn.partSeq}`
        this.emitPart(turn, {
          type: "reasoning-start",
          id: turn.openReasoningId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      this.emitPart(turn, {
        type: "reasoning-delta",
        id: turn.openReasoningId,
        delta: text,
        ...agyStepMetadata(s, update),
      })
      return
    }

    if (kind === "agent_message_chunk") {
      const text = (update.content as any)?.text
      if (typeof text !== "string" || text.length === 0) return

      turn.writingText = (turn.writingText ?? "") + text
      turn.textCounted = false
      if (turn.openReasoningId) {
        const rid = turn.openReasoningId
        turn.openReasoningId = undefined
        this.emitPart(turn, {
          type: "reasoning-end",
          id: rid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      if (!turn.openTextId) {
        turn.openTextId = `t_${++turn.partSeq}`
        this.emitPart(turn, {
          type: "text-start",
          id: turn.openTextId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      this.emitPart(turn, {
        type: "text-delta",
        id: turn.openTextId,
        delta: text,
        ...agyStepMetadata(s, update),
      })
      return
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      // A tool call starts after the text before it is complete.
      if (kind === "tool_call") turn.writingText = undefined
      const callId = String(update.toolCallId ?? "")
      if (!callId || turn.relayedUpdateIds.has(callId)) return

      const status = String(update.status ?? "")
      // OpenCode requires the result to use the name emitted on the call.
      let displayName = turn.activeNativeTools.get(callId)
      if (displayName === undefined) {
        const name = String(update.name ?? update.kind ?? "tool")
        // Relayed MCP calls already have their own OpenCode tool parts.
        if (isOpenCodeRelayTool(name, update.rawInput ?? update.args)) {
          turn.relayedUpdateIds.add(callId)
          return
        }
        if (kind !== "tool_call") return

        this.closeOpenBlocks(turn)
        const rawInput = update.rawInput ?? update.args ?? {}
        const { toolName, input } = mapNativeTool(name, update.kind, rawInput)
        displayName = toolName
        turn.activeNativeTools.set(callId, displayName)
        logNativeTool(name, update.kind, rawInput, displayName)
        const jsonInput = JSON.stringify(input)
        ;(turn.nativeToolText ??= new Map()).set(callId, `${name}\n${update.title ?? ""}\n${JSON.stringify(rawInput)}`)
        this.emitPart(turn, {
          type: "tool-input-start",
          id: callId,
          toolName: displayName,
          providerExecuted: true,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
        this.emitPart(turn, {
          type: "tool-input-delta",
          id: callId,
          delta: jsonInput,
        })
        this.emitPart(turn, {
          type: "tool-input-end",
          id: callId,
        })
        this.emitPart(turn, {
          type: "tool-call",
          toolCallId: callId,
          toolName: displayName,
          input: jsonInput,
          providerExecuted: true,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }

      if (status === "completed" || status === "failed" || status === "error" || status === "cancelled") {
        turn.activeNativeTools.delete(callId)
        const isError = status !== "completed"
        const resultPayload = extractToolContentText(update)
        this.emitPart(turn, {
          type: "tool-result",
          toolCallId: callId,
          toolName: displayName,
          result: (resultPayload ?? { status }) as any,
          isError,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })

        // If any relayed OpenCode tool calls were waiting for this native tool to settle, flush them now!
        if (turn.pendingMcpCalls.size > 0) {
          this.tryFlushToolCalls(s, turn)
        }
        this.stepAside(s, turn)
      }
    }
  }

  /** Closes agy's ask_question call; the OpenCode question part shows the answer. */
  private settleNativeToolForUserInput(turn: ActiveTurn, toolCallId: string): void {
    const toolName = turn.activeNativeTools.get(toolCallId)
    if (toolName === undefined) return
    turn.activeNativeTools.delete(toolCallId)
    turn.relayedUpdateIds.add(toolCallId)
    this.emitPart(turn, {
      type: "tool-result",
      toolCallId,
      toolName,
      result: { status: "asked", message: "Asked the user with OpenCode's question tool." },
      isError: false,
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
  }

  private finishUnconfirmedNativeTools(turn: ActiveTurn): void {
    for (const [toolCallId, toolName] of turn.activeNativeTools) {
      this.emitPart(turn, {
        type: "tool-result",
        toolCallId,
        toolName,
        result: {
          status: "unknown",
          message: "ACP did not report a final status for this tool call.",
        },
        isError: true,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    turn.activeNativeTools.clear()
  }

  private finalizeTurnStop(s: BridgeSession, turn: ActiveTurn): void {
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }
    for (const call of turn.pendingMcpCalls.values()) {
      if (!call.resolved) {
        call.resolved = true
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
        call.resolve({
          content: [{ type: "text", text: "Turn ended before OpenCode tool dispatch." }],
          isError: true,
        })
      } else {
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
      }
    }
    turn.pendingMcpCalls.clear()
    turn.dispatchedCallIds.clear()

    this.closeOpenBlocks(turn)
    this.finishUnconfirmedNativeTools(turn)

    const stopReason = turn.promptResult?.stopReason
    const unified: LanguageModelV3FinishReason["unified"] =
      stopReason === "max_tokens" ? "length" : "stop"

    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified, raw: stopReason ?? "end_turn" },
      usage: buildUsage(turn.usage, s.lastContextUsed),
      // `usage` shows the context size, so agy's own turn totals (uncached vs cached input) are kept here.
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true, agyUsage: turn.usage } },
    })

    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
    }
    this.mirrorCompaction(s, turn)
  }

  private createImmediateTextStream(
    text: string,
    rawFinish: string,
    result?: AcpPromptResult,
  ): ReadableStream<LanguageModelV3StreamPart> {
    // Local statuses must not appear to be foreign model turns during handoff.
    const id = "t_1"
    const localMeta = result ? {} : { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } }
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        controller.enqueue({
          type: "text-start",
          id,
          ...localMeta,
        })
        controller.enqueue({ type: "text-delta", id, delta: text })
        controller.enqueue({
          type: "text-end",
          id,
          ...localMeta,
        })
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: rawFinish },
          usage: buildUsage(result?.usage),
          ...localMeta,
        })
        controller.close()
      },
    })
  }

  beginCompaction(sessionID: string) {
    const id = crypto.randomUUID()
    this.compactions.set(sessionID, { id })
    return id
  }

  async stopCompaction(sessionID: string, id: string, interrupted: boolean) {
    const summary = this.compactions.get(sessionID)
    if (summary?.id !== id) return
    this.compactions.delete(sessionID)
    if (interrupted) await summary.proc?.dispose()
  }

  private async selectModel(proc: AcpProcess, session: string, target: ReturnType<typeof resolveAcpModelTarget>) {
    try {
      await proc.setModel(session, target.acpModelId)
    } catch (error) {
      if (proc.isClosed) throw error
      await proc.setConfigOption(session, "model", target.baseModelId)
      if (target.thoughtLevel) await proc.setConfigOption(session, "thought_level", target.thoughtLevel)
    }
  }

  // A summary without a mirrored checkpoint and a transient generate request need the supplied
  // history, never the session's live conversation, tools, or persisted resume ID.
  private async generate(modelID: string, variant: string | undefined, options: LanguageModelV3CallOptions) {
    if (options.toolChoice?.type === "tool") throw new Error("ACP generation does not support structured output")
    await this.loadPersistedCooldown()
    if (this.cooldownForModel(modelID)) throw new Error("Antigravity cooldown active")
    const id = options.headers?.["x-acp-request"]
    const summary = id ? this.compactions.get(options.headers?.["x-opencode-session-id"] ?? "") : undefined
    if (this.disposed || id !== summary?.id) throw new Error("Interrupted ACP request")
    const target = resolveAcpModelTarget(this.catalog, modelID, variant)
    const system = stripUnsafeInternalLines(
      options.prompt.filter((m) => m.role === "system").map((m) => m.content).join("\n"),
    )
    const { parts, request } = buildHandoff(options.prompt, HANDOFF_PART_BYTES)
    let text = ""
    const proc = this.createProcFn({
      cwd: this.defaultCwd,
      onPermissionRequest: async () => ({ outcome: "cancelled" }),
      onUpdate: (_, update) => {
        if (update.sessionUpdate !== "agent_message_chunk") return
        const content = update.content
        if (!content || !("text" in content) || !content.text) return
        if (API_ERROR_ABORT_PATTERN.test(content.text)) {
          const bucket = isGlobalBreakerError(content.text) ? "global" : quotaBucketForModel(target.acpModelId)
          this.tripCircuitBreaker(content.text, bucket)
          void proc.dispose()
          return
        }
        text += content.text
      },
    })
    this.activeProcs.add(proc)
    if (summary) summary.proc = proc
    try {
      await proc.initialize()
      await proc.authenticate()
      const { sessionId } = await proc.newSession({ cwd: this.defaultCwd, mcpServers: [], systemPromptAppend: system })
      await proc.setMode(sessionId, "default")
      await this.selectModel(proc, sessionId, target)
      const send = async (blocks: AcpContentBlock[]) => {
        text = ""
        const result = await proc.prompt(sessionId, blocks, { signal: options.abortSignal, timeoutMs: 300_000 })
        if (proc.isClosed) throw new Error("ACP generation stopped")
        if (result.stopReason !== "end_turn" || !text.trim()) throw new Error("Incomplete ACP generation")
        return result
      }
      for (const part of parts) await send([{ type: "text", text: part }])
      const result = await send(request)
      return { stream: this.createImmediateTextStream(text, "stop", result) }
    } catch (error) {
      if (error instanceof Error && API_ERROR_ABORT_PATTERN.test(error.message)) {
        const bucket = isGlobalBreakerError(error.message) ? "global" : quotaBucketForModel(target.acpModelId)
        this.tripCircuitBreaker(error.message, bucket)
      }
      throw error
    } finally {
      // Core reuses the prepared request for its template reminder.
      if (summary) summary.proc = undefined
      this.activeProcs.delete(proc)
      await proc.dispose()
    }
  }

  createLanguageModel(modelID: string): LanguageModelV3 {
    const bridge = this
    return {
      specificationVersion: "v3",
      provider: ACP_PROVIDER_ID,
      modelId: modelID,
      supportedUrls: {},
      async doGenerate(options: LanguageModelV3CallOptions) {
        const { stream } = await this.doStream(options)
        const reader = stream.getReader()
        const texts: string[] = []
        const reasonings: string[] = []
        let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: "stop" }
        let usage: LanguageModelV3Usage = buildUsage()

        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value.type === "text-delta") texts.push(value.delta)
          else if (value.type === "reasoning-delta") reasonings.push(value.delta)
          else if (value.type === "finish") {
            finishReason = value.finishReason
            usage = value.usage
          } else if (value.type === "error") {
            throw value.error
          }
        }
        const content: any[] = []
        if (reasonings.length > 0) content.push({ type: "reasoning", text: reasonings.join("") })
        if (texts.length > 0) content.push({ type: "text", text: texts.join("") })
        return {
          content,
          finishReason,
          usage,
          warnings: [],
        }
      },
      async doStream(options: LanguageModelV3CallOptions) {
        options.abortSignal?.throwIfAborted()
        const hdrs = options.headers ?? {}
        const variant = String(hdrs["x-opencode-variant"] ?? "") || undefined
        const kind = hdrs["x-opencode-request-kind"]
        if (kind !== "primary") {
          if (bridge.disposed) throw new PluginDisposedError()
          if (kind !== "compaction" && kind !== "generate" && kind !== "title") throw new Error("Unknown ACP request kind")
          return bridge.generate(modelID, variant, options)
        }
        if (bridge.disposed) {
          return {
            stream: bridge.createImmediateTextStream(
              "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
              "plugin_disposed",
            ),
          }
        }
        const sessionID = String(hdrs["x-opencode-session-id"] ?? "__default__")
        const s = bridge.getOrCreateSession(sessionID)
        const requestID = hdrs["x-acp-request"]
        const checkCurrent = () => {
          if (requestID !== s.requestID) throw new Error("Interrupted by user")
          options.abortSignal?.throwIfAborted()
        }
        checkCurrent()

        // Check if this step continues an active ACP turn: with OpenCode's tool results, or after stepping aside
        const existingTurn = s.activeTurn
        if (existingTurn && (existingTurn.dispatchedCallIds.size > 0 || existingTurn.steppedAside)) {
          const matchedResults = extractToolResultsFromPrompt(
            options.prompt,
            existingTurn.dispatchedCallIds,
          )
          if (matchedResults.size > 0 || existingTurn.steppedAside) {
            existingTurn.steppedAside = false
            existingTurn.oldestStep = oldestAgyStep(options.prompt, s.agyLine)
            const stream = bridge.createBoundStream(s, existingTurn, options.abortSignal, (controller) => {
              while (existingTurn.bufferedParts.length > 0) {
                controller.enqueue(existingTurn.bufferedParts.shift()!)
              }

              // Feed OpenCode's tool results back into the waiting HTTP MCP calls
              const late: AcpContentBlock[] = []
              for (const callId of [...existingTurn.dispatchedCallIds]) {
                existingTurn.dispatchedCallIds.delete(callId)
                const pending = existingTurn.pendingMcpCalls.get(callId)
                if (!pending) continue
                existingTurn.pendingMcpCalls.delete(callId)
                if (!pending.resolved) {
                  pending.resolved = true
                  try {
                    pending.abortCleanup?.()
                  } catch {}
                  pending.abortCleanup = undefined
                  const res = matchedResults.get(callId) ?? {
                    text: "Tool result missing for " + callId,
                    isError: true,
                  }
                  pending.resolve({
                    content: [{ type: "text", text: res.text }],
                    isError: res.isError,
                  })
                } else {
                  try {
                    pending.abortCleanup?.()
                  } catch {}
                  pending.abortCleanup = undefined
                  const res = matchedResults.get(callId)
                  if (pending.deferred && res) {
                    late.push({
                      type: "text",
                      text: `<background-result kind="tool" tool="${pending.openCodeToolName}" state="${res.isError ? "failed" : "completed"}">\n${res.text}\n</background-result>`,
                    })
                  }
                }
              }

              // OpenCode delivers waiting input (a subagent report, a typed message) at this step boundary.
              const delivered = existingTurn.promptError
                ? []
                : [...late, ...unseenUserBlocks(options.prompt, s.sentUser)]
              if (delivered.length > 0 && existingTurn.steer) {
                existingTurn.promptSettled = false
                existingTurn.steer(delivered, sentUserMessages(options.prompt))
              }
              if (existingTurn.promptSettled) {
                if (existingTurn.promptError) {
                  bridge.finishControllerWithError(existingTurn, existingTurn.promptError)
                  s.activeTurn = undefined
                } else {
                  bridge.finalizeTurnStop(s, existingTurn)
                }
              } else if (!existingTurn.flushTimer && existingTurn.pendingMcpCalls.size > 0) {
                bridge.scheduleFlushToolCalls(s, existingTurn)
              }
            })
            return { stream }
          }

          // Mismatched turn (user interrupted & sent new prompt): tear down stale activeTurn
          await bridge.handleInterrupt(sessionID, "Superseded by new prompt")
        } else if (existingTurn) {
          await bridge.handleInterrupt(sessionID, "Superseded by new prompt")
        }

        await bridge.loadPersistedCooldown()

        // Per-pool breaker: the global cooldown blocks everything, otherwise
        // only the current turn's quota pool is gated — switching pools works
        // with zero lockout.
        const checkCooldown = () => {
          const cooldown = bridge.cooldownForModel(modelID)
          if (!cooldown) return
          const secs = Math.ceil((cooldown.until - Date.now()) / 1000)
          throw new Error(
            `Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${cooldown.reason}) to protect your account from retry loops.`,
          )
        }
        checkCooldown()

        await s.settlingPrompt

        // The settling prompt may have tripped a pool breaker while we waited.
        checkCooldown()

        const setupFailedResponse = (err: unknown) => {
          if (err instanceof PluginDisposedError || bridge.disposed) {
            return {
              stream: bridge.createImmediateTextStream(
                "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
                "plugin_disposed",
              ),
            }
          }
          if (err instanceof AcpResumeFailedError) {
            throw new Error(
              `Could not resume the Antigravity session: ${err.message}. Send another message to try again, or send one message with another model and switch back to start a fresh session that carries this conversation over.`,
            )
          }
          throw err
        }

        checkCurrent()
        const revertedAt = s.revertedAt
        if (revertedAt !== undefined) {
          s.revertedAt = undefined
          // A prompt sent after the revert, before its event arrived, sits in agy's conversation after the
          // reverted turns, so no fork point removes only those: agy gets the transcript instead.
          let cut: boolean
          try {
            cut =
              !s.conversationStale && (s.promptSentAt ?? 0) <= revertedAt && (await bridge.cutToRevert(s, options.prompt))
          } catch (err) {
            // agy still holds the reverted turns: the next message cuts them.
            s.revertedAt ??= revertedAt
            return setupFailedResponse(err)
          }
          if (!cut) s.conversationStale = true
        }
        // After another model's turns, or a revert that could not be forked, agy's own conversation is stale:
        // start a fresh agy session on the same process and hand it the transcript.
        // The markers are a fallback: OpenCode strips them from a reply cut by Esc, which would then look like
        // another model's turn and cost agy its conversation.
        if (s.activeHandoff) await s.activeHandoff
        checkCurrent()
        const needsHandoff = s.conversationStale ?? hasUnseenNonAcpAssistantHistory(options.prompt)
        if (needsHandoff) {
          await bridge.softResetForHandoff(sessionID)
        }

        checkCurrent()
        let ensured: { proc: AcpProcess; acpSessionId: string; freshSession: boolean }
        s.setupProc = s.proc
        try {
          ensured = await bridge.ensureAcpSession(s)
        } catch (err) {
          checkCurrent()
          return setupFailedResponse(err)
        } finally {
          if (s.requestID === requestID) s.setupProc = undefined
        }
        checkCurrent()
        const { proc, acpSessionId } = ensured
        if (ensured.freshSession) s.pendingFreshHandoff = true
        const ensuredGeneration = s.startGeneration

        // Apply model + thinking level target
        const target = resolveAcpModelTarget(bridge.catalog, modelID, variant)
        if (s.lastModelId !== target.acpModelId) {
          s.setupProc = proc
          try {
            await bridge.selectModel(proc, acpSessionId, target)
          } finally {
            if (s.setupProc === proc) s.setupProc = undefined
          }
          checkCurrent()
          s.lastModelId = target.acpModelId
        }

        // A reset landing during setModel means this request was superseded or its session deleted: stop before
        // prompting. Test stubs of ensureAcpSession install nothing, so only a generation bump or a different
        // installed proc or id counts.
        if (
          s.startGeneration !== ensuredGeneration ||
          (s.proc !== undefined && s.proc !== proc) ||
          (s.acpSessionId !== undefined && s.acpSessionId !== acpSessionId)
        ) {
          throw new StaleAcpStartError()
        }

        // A fresh agy session after another model's turns, or after a failed resume, gets the transcript
        // handoff so the earlier conversation isn't lost. Brand-new conversations (a single user turn,
        // nothing prior) stay on the raw thin prompt. A cancelled setup can leave a fresh session installed
        // without its first prompt: pendingFreshHandoff still triggers the handoff on the retry.
        const nonSystemTurnCount = options.prompt.filter((m) => m.role !== "system").length
        const hadFreshStart = s.pendingFreshHandoff === true
        options.abortSignal?.throwIfAborted()
        const handoff =
          needsHandoff || (hadFreshStart && nonSystemTurnCount > 1)
            ? buildHandoff(options.prompt, HANDOFF_PART_BYTES)
            : undefined
        // The parts go before the turn is installed, so agy's "OK" replies reach no OpenCode stream. Until the
        // last one lands agy holds only part of the history: an abort leaves conversationStale set, and the next
        // turn starts the handoff over.
        if (handoff) {
          s.conversationStale = true
          for (const part of handoff.parts) {
            checkCurrent()
            const pending = proc.prompt(acpSessionId, [{ type: "text", text: part }], { signal: options.abortSignal })
            s.activeHandoff = pending.then(() => {}, () => {})
            try {
              const result = await pending
              if (result.stopReason === "cancelled") throw new Error("Interrupted by user")
            } finally {
              s.activeHandoff = undefined
            }
          }
        }
        s.conversationStale = false
        s.pendingFreshHandoff = undefined
        checkCurrent()
        const request = handoff?.request ?? buildThinAcpPromptBlocks(options.prompt, s.sentUser)
        // agy runs a slash command, such as the `/compact` context-compress sends, only when it leads the prompt,
        // so the bridge's own text waits for the next message.
        const command = request[0]?.type === "text" && /^\/[A-Za-z][\w-]*(?:\s|$)/.test(request[0].text)
        const cutReply = handoff ? undefined : s.cutReply
        s.cutReply = command ? cutReply : undefined
        const promptBlocks = command
          ? request
          : [
              ...(handoff?.parts.length ? [{ type: "text" as const, text: HANDOFF_HEADER }] : []),
              ...(cutReply
                ? [{ type: "text" as const, text: `Your previous reply was interrupted by the user after this text:\n\n${cutReply}` }]
                : []),
              ...request,
            ]

        const turn: ActiveTurn = {
          bufferedParts: [],
          partSeq: 0,
           activeNativeTools: new Map(),
          relayedUpdateIds: new Set(),
          pendingMcpCalls: new Map(),
          dispatchedCallIds: new Set(),
          promptSettled: false,
          oldestStep: oldestAgyStep(options.prompt, s.agyLine),
        }
        s.lastContextUsed = undefined
        s.activeTurn = turn

        const stream = bridge.createBoundStream(s, turn, options.abortSignal, () => {
          if (options.abortSignal?.aborted) return
          s.pendingFreshHandoff = undefined
          // Consumed here but persisted only after the prompt settles
          // successfully: a failed first prompt retries with the preamble.
          let consumedPreambleSessionId: string | undefined
          if (s.pendingPreambleSessionId === acpSessionId && !command) {
            consumedPreambleSessionId = acpSessionId
            s.pendingPreambleSessionId = undefined
            const preamble = bridge.readPreamble(s.sessionID, s.cwd)
            if (preamble !== undefined) promptBlocks.unshift({ type: "text", text: preamble })
          }
          const send = (blocks: AcpContentBlock[], sent: SentUserMessages) => {
            const pending = proc.prompt(acpSessionId, blocks)
            turn.latestPrompt = pending
            s.sentUser = sent
            s.promptSentAt = Date.now()
            s.inputAfterStep = true
            s.lastStep = undefined
            // Track the in-flight prompt so a follow-up turn waits for a
            // cancelled prompt to settle server-side before sending a new one
            // on the same live proc. Never rejects; clears itself on settle.
            const tracked: Promise<void> = pending.then(
              (res) => {
                if (s.settlingPrompt !== tracked) return
                s.settlingPrompt = undefined
                // A finished prompt's steps have all arrived; a cancelled one may have left only its input.
                if (res?.stopReason !== "cancelled" && s.lastStep !== undefined) s.inputAfterStep = false
              },
              () => {
                if (s.settlingPrompt === tracked) s.settlingPrompt = undefined
              },
            )
            s.settlingPrompt = tracked
            pending
              .then((res) => {
                if (s.activeTurn !== turn || bridge.disposed) return
                if (res.usage) turn.usage = addUsage(turn.usage, res.usage)
                if (turn.latestPrompt !== pending) return
                if (consumedPreambleSessionId !== undefined) {
                  // Fire-and-forget like before: settling has happened, and an
                  // await here would delay turn teardown by storage round-trips.
                  void bridge.runPreambleDeliveredSet(s.sessionID, consumedPreambleSessionId)
                }
                if (turn.writingText !== undefined && !turn.textCounted) throw new AgyReplyError(turn.writingText.trim())
                turn.promptSettled = true
                turn.promptResult = res
                if (turn.flushTimer) {
                  clearTimeout(turn.flushTimer)
                  turn.flushTimer = undefined
                }
                for (const [id, call] of turn.pendingMcpCalls) {
                  if (call.emittedToOpenCode || call.userQuestion) continue
                  turn.pendingMcpCalls.delete(id)
                  try { call.abortCleanup?.() } catch {}
                  call.abortCleanup = undefined
                  if (!call.resolved) {
                    call.resolved = true
                    call.resolve({
                      content: [{ type: "text", text: "Turn ended before OpenCode tool dispatch." }],
                      isError: true,
                    })
                  }
                }
                // Wait if any OpenCode tool call is still mid-roundtrip (shouldn't happen before HTTP reply, unless aborted)
                if (turn.dispatchedCallIds.size === 0 && turn.controller) {
                  bridge.finalizeTurnStop(s, turn)
                }
              })
              .catch((err) => {
                if (s.activeTurn !== turn || turn.latestPrompt !== pending) return
                // agy may never have taken the messages: the next turn sends them again. It keeps those it failed to answer.
                const taken = err instanceof AgyReplyError
                if (!taken) s.sentUser = undefined
                if (bridge.disposed) return
                if (!taken && consumedPreambleSessionId !== undefined && s.acpSessionId === consumedPreambleSessionId) {
                  // The first prompt never settled on a live session: re-arm so
                  // the retry still carries the preamble.
                  s.pendingPreambleSessionId = consumedPreambleSessionId
                }
                turn.promptSettled = true
                const error = err instanceof Error ? err : new Error(String(err))
                turn.promptError = error

                if (isGlobalBreakerError(error.message)) {
                  // Fatal/auth-level: trip the global breaker and tear the session down.
                  bridge.tripCircuitBreaker(error.message, "global")
                  void bridge.runStorageRemove(sessionID)
                  bridge.intentionallyDisposed.add(proc)
                  bridge.activeProcs.delete(proc)
                  if (s.proc === proc) {
                    s.proc = undefined
                    s.acpSessionId = undefined
                  }
                  s.lastModelId = undefined
                  s.settlingPrompt = undefined
                  proc.killImmediate()
                } else if (API_ERROR_ABORT_PATTERN.test(error.message)) {
                  // Model-pool quota: trip only this turn's bucket and keep the live proc, session id and storage, so a
                  // healthy pool resumes the same session.
                  bridge.tripCircuitBreaker(error.message, quotaBucketForModel(s.lastModelId ?? modelID))
                }

                if (turn.flushTimer) {
                  clearTimeout(turn.flushTimer)
                  turn.flushTimer = undefined
                }
                for (const c of turn.pendingMcpCalls.values()) {
                  if (!c.resolved) {
                    c.resolved = true
                    try {
                      c.abortCleanup?.()
                    } catch {}
                    c.abortCleanup = undefined
                    c.resolve({ content: [{ type: "text", text: error.message }], isError: true })
                  } else {
                    try {
                      c.abortCleanup?.()
                    } catch {}
                    c.abortCleanup = undefined
                  }
                }
                turn.pendingMcpCalls.clear()
                // Between two steps the turn stays, for the next one to report the error.
                if (!turn.controller) return
                turn.dispatchedCallIds.clear()
                bridge.finishControllerWithError(turn, error)
                if (s.activeTurn === turn) s.activeTurn = undefined
              })
          }
          turn.steer = send
          send(promptBlocks, sentUserMessages(options.prompt))
        })

        return { stream }
      },
    }
  }
}

// agy cuts a message at about 190 KB (measured 2026-12-10).
const HANDOFF_PART_BYTES = 140_000

/** OpenCode answers a step without text or a tool with "no visible output" and asks again. */
function isVisiblePart(part: LanguageModelV3StreamPart): boolean {
  return part.type === "tool-call" || (part.type === "text-delta" && part.delta.trim() !== "")
}
