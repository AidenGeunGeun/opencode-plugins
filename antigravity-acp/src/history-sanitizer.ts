import { createHash } from "node:crypto"
import type {
  LanguageModelV3Prompt,
  LanguageModelV3ToolResultOutput,
} from "@ai-sdk/provider"
import type { AcpContentBlock } from "./acp-client.js"
import { hostedToolNames } from "./native-tool-map.js"

export const ACP_PROVIDER_ID = "antigravity-acp"

export const UNSAFE_INTERNAL_SIGNATURE = /\bsession_move\b|tools\.opencode\./i

export const API_ERROR_ABORT_PATTERN =
  /API error \(attempt \d+\)|RESOURCE_EXHAUSTED|Individual quota reached|\(code 429\)|\(code 403\)|PERMISSION_DENIED/i

function truncateText(text: string, maxLen = 6000): string {
  if (text.length <= maxLen) return text
  return `${text.slice(0, maxLen)}\n... [truncated ${text.length - maxLen} chars]`
}

function stringifyCompact(value: unknown, maxLen = 2000): string {
  if (typeof value === "string") return truncateText(value, maxLen)
  try {
    return truncateText(JSON.stringify(value), maxLen)
  } catch {
    return truncateText(String(value), maxLen)
  }
}

function summarizeToolResultValue(result: any): string {
  if (!result || typeof result !== "object") return stringifyCompact(result)
  if (result.type === "content" && Array.isArray(result.value)) {
    return result.value
      .map((item: any) =>
        item?.type === "text"
          ? String(item.text ?? "")
          : `[file ${item?.mime ?? ""} ${item?.name ?? ""}]`,
      )
      .join("\n")
  }
  if ("value" in result) return stringifyCompact(result.value, 6000)
  return stringifyCompact(result, 6000)
}

/**
 * Rewrites Antigravity providerExecuted (hosted) tool calls/results into plain text blocks
 * when a non-Antigravity model runs next, preventing Anthropic/OpenAI protocol serializers
 * from rejecting unfamiliar server-executed tool names.
 *
 * This runs for every session on every other provider, so it must leave everything else as it is: a rewritten
 * compaction or effort part would destroy an OpenAI checkpoint and break Anthropic's cache and thinking.
 */
export function sanitizeForNonAcpModel(messages: any[]): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg || !Array.isArray(msg.content)) continue

    let changed = false
    const nextContent: any[] = []
    for (const part of msg.content) {
      if (!part || typeof part !== "object") {
        nextContent.push(part)
        continue
      }

      if (msg.role === "assistant") {
        const toolName = String(part.name ?? part.toolName ?? "")
        const isAcpHosted =
          (part.type === "tool-call" || part.type === "tool-result") &&
          part.providerExecuted === true &&
          (hostedToolNames.has(toolName) || toolName.startsWith("acp_"))

        if (isAcpHosted) {
          changed = true
          if (part.type === "tool-call") {
            nextContent.push({
              type: "text",
              text: `[Antigravity tool call \`${toolName}\`: ${stringifyCompact(part.input, 1200)}]`,
            })
          } else {
            nextContent.push({
              type: "text",
              text: `[Antigravity tool \`${toolName}\` result: ${summarizeToolResultValue(part.result)}]`,
            })
          }
          continue
        }
      }

      nextContent.push(part)
    }

    if (changed) {
      const merged = mergeAdjacentTextParts(nextContent)
      messages[i] =
        merged.length > 0
          ? { ...msg, content: merged }
          : {
              ...msg,
              content: [{
                type: "text",
                text: msg.role === "assistant" ? "[Antigravity turn completed]" : "[Checkpoint]",
              }],
            }
    }
  }
}

/**
 * Rewrites native compaction parts, effort parts, and provider media refs before
 * OpenCode's AI SDK adapter serializes history into LanguageModelV3Prompt.
 */
export function sanitizeForAcpModel(messages: any[]): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg || !Array.isArray(msg.content)) continue

    let changed = false
    const nextContent: any[] = []
    for (const part of msg.content) {
      if (!part || typeof part !== "object") {
        nextContent.push(part)
        continue
      }
      if (part.type === "compaction") {
        changed = true
        nextContent.push({
          type: "text",
          text: part.text
            ? `[Prior conversation summary]\n${String(part.text)}`
            : "[Prior conversation checkpoint]",
        })
        continue
      }
      if (part.type === "effort") {
        changed = true
        continue
      }
      if (part.type === "media" && part.media?.source?.type === "ref") {
        changed = true
        nextContent.push({
          type: "text",
          text: `[Provider media ref ${String(part.media.source.provider ?? "")}:${String(part.media.source.id ?? "")}]`,
        })
        continue
      }
      nextContent.push(part)
    }

    if (changed) {
      const merged = mergeAdjacentTextParts(nextContent)
      messages[i] =
        msg.role === "assistant" && merged.length === 0
          ? { ...msg, content: [{ type: "text", text: "[Prior assistant step]" }] }
          : { ...msg, content: merged }
    }
  }
}

function mergeAdjacentTextParts(parts: any[]): any[] {
  const out: any[] = []
  for (const part of parts) {
    const prev = out[out.length - 1]
    if (
      part?.type === "text" &&
      prev?.type === "text" &&
      !part.providerMetadata &&
      !prev.providerMetadata
    ) {
      out[out.length - 1] = {
        ...prev,
        text: `${prev.text}\n${part.text}`,
      }
    } else {
      out.push(part)
    }
  }
  return out
}

export function extractToolResultsFromPrompt(
  prompt: LanguageModelV3Prompt,
  expectedCallIds: ReadonlySet<string>,
): Map<string, { text: string; isError: boolean }> {
  const results = new Map<string, { text: string; isError: boolean }>()
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]
    if (msg.role !== "tool" && msg.role !== "assistant") continue
    for (const part of msg.content) {
      if (part.type !== "tool-result") continue
      if (!expectedCallIds.has(part.toolCallId) || results.has(part.toolCallId)) continue
      results.set(part.toolCallId, formatToolResultOutput(part.output))
    }
    if (results.size >= expectedCallIds.size) break
  }
  return results
}

function formatToolResultOutput(output: LanguageModelV3ToolResultOutput): {
  text: string
  isError: boolean
} {
  switch (output.type) {
    case "text":
      return { text: output.value, isError: false }
    case "json":
      return { text: JSON.stringify(output.value), isError: false }
    case "error-text":
      return { text: output.value, isError: true }
    case "error-json":
      return { text: JSON.stringify(output.value), isError: true }
    case "execution-denied":
      return {
        text: output.reason ? `Tool execution denied: ${output.reason}` : "Tool execution denied",
        isError: true,
      }
    case "content": {
      const text = output.value
        .map((c) => {
          if (c.type === "text") return c.text
          if (c.type === "file-data" || c.type === "image-data") {
            const fname = "filename" in c ? c.filename : undefined
            return `[Attachment ${c.mediaType}${fname ? `: ${fname}` : ""}]`
          }
          if (c.type === "file-url" || c.type === "image-url") {
            return `[Attachment URL: ${c.url}]`
          }
          return "[Attachment]"
        })
        .join("\n")
      return { text, isError: false }
    }
    default:
      return { text: stringifyCompact(output), isError: false }
  }
}

function hasAcpMarker(msg: LanguageModelV3Prompt[number]): boolean {
  if (msg.role !== "assistant") return false
  const msgOpts = (msg as any).providerOptions
  if (msgOpts && ACP_PROVIDER_ID in msgOpts) return true
  const msgMeta = (msg as any).providerMetadata
  if (msgMeta && ACP_PROVIDER_ID in msgMeta) return true
  return (msg.content as any[]).some((part) => {
    if (!part || typeof part !== "object") return false
    const partOpts = (part as any).providerOptions
    if (partOpts && ACP_PROVIDER_ID in partOpts) return true
    const partMeta = (part as any).providerMetadata
    return !!(partMeta && ACP_PROVIDER_ID in partMeta)
  })
}

function fileDataToBase64(data: Uint8Array | string | URL): string | undefined {
  if (data instanceof Uint8Array) {
    return Buffer.from(data).toString("base64")
  }
  if (typeof data === "string") {
    // data: URIs carry inline base64 after the marker. The wrapper regex alone
    // is not trusted: the captured payload must itself be valid non-empty
    // base64 (no whitespace, padded length, base64 alphabet only).
    if (data.startsWith("data:")) {
      const match = /^data:[^,]*;base64,(.*)$/s.exec(data)
      if (!match) return undefined
      const payload = match[1]
      if (!payload || payload.length === 0) return undefined
      if (/\s/.test(payload)) return undefined
      if (payload.length % 4 !== 0) return undefined
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return undefined
      return payload
    }
    // Raw inline base64 is also accepted (no URL/path/whitespace, valid
    // alphabet, padded length). Anything else — URLs, filesystem paths,
    // plain strings, refs — falls back to an "[Attached file]" placeholder
    // and is never sent as image bytes.
    if (isInlineBase64(data)) return data
    return undefined
  }
  return undefined
}

/**
 * Conservative inline-base64 test: standard alphabet only, padded length, a
 * minimum size so short ids/tokens never masquerade as images, and no URL,
 * scheme, or whitespace markers anywhere in the string.
 *
 * Real base64-encoded JPEGs start with `/9j/` — a leading `/` alone must NOT
 * reject them. Only known filesystem path prefixes (`/tmp/`, `/var/`,
 * `/home/`, `/Users/`, `/etc/`, `/usr/`, `/opt/`, `./`, `../`, `~/`) plus
 * backslashes still reject; everything else starting with `/` that matches
 * the base64 alphabet is accepted as inline image bytes.
 */
const KNOWN_PATH_PREFIXES = [
  "/tmp/",
  "/var/",
  "/home/",
  "/Users/",
  "/etc/",
  "/usr/",
  "/opt/",
  "./",
  "../",
  "~/",
] as const

function isInlineBase64(data: string): boolean {
  if (data.length < 32 || data.length % 4 !== 0) return false
  if (/\s/.test(data)) return false
  if (data.includes("://")) return false
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(data)) return false
  if (data.includes("\\")) return false
  for (const prefix of KNOWN_PATH_PREFIXES) {
    if (data.startsWith(prefix)) return false
  }
  // Unix-path-shaped strings like `/workspace/assets/screenshots/abcdef` use
  // only path-safe chars and slashes but are not image bytes. A leading `/`
  // with 2+ path-like segments (`[A-Za-z0-9_.-]+`) and no base64-only markers
  // (`=` padding or `+`) is rejected — except real JPEG base64, which starts
  // with `/9j/` and must keep working.
  if (data.startsWith("/") && !data.startsWith("/9j/")) {
    const rest = data.slice(1)
    if (rest.includes("/")) {
      const segments = data.split("/").filter(Boolean)
      if (
        segments.length >= 2 &&
        segments.every((seg) => /^[A-Za-z0-9_.\-]+$/.test(seg)) &&
        !/[+=]/.test(data)
      ) {
        return false
      }
    }
  }
  return /^[A-Za-z0-9+/]*={0,2}$/.test(data)
}

/** The user-role messages of a prompt that agy has been sent: how many, and the last one, to recognise it again. */
export interface SentUserMessages {
  readonly count: number
  readonly last: string
}

// Files count by type, name and size: hashing an attached image's bytes on every step would be slow.
const contentKey = (msg: LanguageModelV3Prompt[number] | undefined) =>
  createHash("sha256")
    .update(
      JSON.stringify(
        msg?.role === "user"
          ? msg.content.map((part) =>
              part.type === "text" ? part.text : [part.mediaType, part.filename, String(part.data).length],
            )
          : undefined,
      ),
    )
    .digest("hex")

export function sentUserMessages(prompt: LanguageModelV3Prompt): SentUserMessages {
  const users = prompt.filter((msg) => msg.role === "user")
  return { count: users.length, last: contentKey(users.at(-1)) }
}

/**
 * The user-role messages agy has not received yet, in order: everything after its last reply or tool result and
 * after what was already sent. OpenCode can deliver several at once (subagent reports, a typed message), and
 * delivers some together with tool results in the middle of a turn. Local status replies never reached agy, so
 * they do not end the run. `sent` matters when a reply was cut before any output: OpenCode then leaves no
 * assistant message, and the cancelled request would otherwise go out again. It is ignored when the history no
 * longer holds that message at that position (a revert).
 */
export function unseenUserBlocks(prompt: LanguageModelV3Prompt, sent?: SentUserMessages): AcpContentBlock[] {
  const lastSeen = prompt.findLastIndex(
    (msg) => msg.role === "tool" || (msg.role === "assistant" && !isLocalStatusMessage(msg)),
  )
  const lastSent = sent && prompt.flatMap((msg, index) => (msg.role === "user" ? [index] : []))[sent.count - 1]
  const sentIndex = lastSent !== undefined && contentKey(prompt[lastSent]) === sent?.last ? lastSent : -1
  return prompt.slice(Math.max(lastSeen, sentIndex) + 1).flatMap((msg): AcpContentBlock[] =>
    msg.role !== "user" || mirroredCheckpoint(msg)
      ? []
      : msg.content.flatMap((part): AcpContentBlock[] => {
          if (part.type === "text") return part.text.length > 0 ? [{ type: "text", text: part.text }] : []
          const b64 = fileDataToBase64(part.data)
          return part.mediaType.startsWith("image/") && b64
            ? [{ type: "image", data: b64, mimeType: part.mediaType }]
            : [{ type: "text", text: `[Attached file: ${part.filename ?? "file"} (${part.mediaType})]` }]
        }),
  )
}

/**
 * Prompt for a turn on a session agy already owns: only what it has not received. Antigravity keeps its own
 * history through `session/new` / `session/resume`, so earlier turns are never replayed.
 */
export function buildThinAcpPromptBlocks(prompt: LanguageModelV3Prompt, sent?: SentUserMessages): AcpContentBlock[] {
  const blocks = unseenUserBlocks(prompt, sent)
  return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }]
}

/**
 * Local plugin status/cooldown replies (circuit-open, restart-skip, missing
 * CLI) are emitted by `createImmediateTextStream` with a
 * `{ [ACP_PROVIDER_ID]: { localStatus: true } }` marker. They are neither ACP
 * turns nor foreign model turns and must be skipped when scanning history.
 */
export function isLocalStatusMessage(msg: LanguageModelV3Prompt[number]): boolean {
  const check = (holder: any): boolean => {
    if (!holder || typeof holder !== "object") return false
    const meta = holder.providerMetadata?.[ACP_PROVIDER_ID] ?? holder.providerOptions?.[ACP_PROVIDER_ID]
    return !!meta && typeof meta === "object" && (meta as any).localStatus === true
  }
  if (check(msg)) return true
  if (check((msg as any).providerOptions)) return true
  if (check((msg as any).providerMetadata)) return true
  const content = (msg as any).content
  if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object") continue
      if (check(part)) return true
    }
  }
  return false
}

/**
 * T3-Code-style `create_with_handoff` detector.
 * Returns true only when there are UNSEEN non-ACP assistant turns since the
 * last ACP turn (i.e. the user switched to a normal model and back).
 * Normal ACP-to-ACP flow (only ACP assistant turns + latest user) returns false.
 *
 * Local plugin status replies (`localStatus: true`) are skipped entirely:
 * they are neither a completed ACP handoff checkpoint nor a foreign model turn.
 */
export function hasUnseenNonAcpAssistantHistory(prompt: LanguageModelV3Prompt): boolean {
  const nonSystem = prompt.filter((m) => m.role !== "system")
  if (nonSystem.length === 0) return false
  let lastAcpIdx = -1
  for (let i = nonSystem.length - 1; i >= 0; i--) {
    const msg = nonSystem[i] as any
    if (isLocalStatusMessage(msg)) continue
    if (hasAcpMarker(nonSystem[i])) {
      lastAcpIdx = i
      break
    }
  }
  const unseen = nonSystem.slice(lastAcpIdx + 1)
  for (const msg of unseen) {
    if (isLocalStatusMessage(msg as any)) continue
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue
    if (msg.content.length === 0) continue
    if (!hasAcpMarker(msg)) return true
  }
  return false
}

/**
 * Whether the history shows model output after the message `id`, or no longer holds that message (a fold or a
 * revert took it, so what followed cannot be told). OpenCode keeps no assistant message for a request that
 * failed or was stopped before any output.
 */
export function outputSince(messages: ReadonlyArray<{ readonly id?: string; readonly role: string }>, id: string): boolean {
  const asked = messages.findIndex((msg) => msg.id === id)
  return asked < 0 || messages.slice(asked + 1).some((msg) => msg.role === "assistant" || msg.role === "tool")
}

/**
 * The agy step that produced the history's latest assistant output, from the mark `agyStepMetadata` gives each
 * part, and the text after it. Undefined when that output carries no mark: OpenCode replays the mark only to the
 * model that wrote it, and not for the tail of a reply cut short, so `cutText` is the text Esc cut. A folded
 * history with no assistant output since the fold names its step in the mirrored checkpoint.
 */
export function lastAgyStep(
  prompt: LanguageModelV3Prompt,
): { line: string; id: string; cutText: string } | undefined {
  const last = prompt.findLast((msg) => msg.role === "assistant" && !isLocalStatusMessage(msg))
  if (last?.role !== "assistant") {
    const mirrored = prompt.map(mirroredCheckpoint).findLast((mark) => mark !== undefined)
    return mirrored && { ...mirrored, cutText: "" }
  }
  const marked = last.content.findLastIndex((part) => part.providerOptions?.[ACP_PROVIDER_ID]?.agyStep !== undefined)
  const mark = last.content[marked]?.providerOptions?.[ACP_PROVIDER_ID]?.agyStep as
    | { line?: unknown; id?: unknown }
    | undefined
  if (typeof mark?.line !== "string" || typeof mark.id !== "string") return undefined
  const cutText = last.content
    .slice(marked + 1)
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("")
  return { line: mark.line, id: mark.id, cutText }
}

/** A history whose parts may carry agy step marks: the prompt `doStream` receives, or a hook's messages. */
export type MarkedHistory = ReadonlyArray<{ readonly id?: string; readonly content: string | ReadonlyArray<object> }>

/** The oldest step of agy conversation `line` that the history still shows, from the marks of `agyStepMetadata`. */
export function oldestAgyStep(messages: MarkedHistory, line: string | undefined): number | undefined {
  return messages
    .flatMap((msg) => agySteps(msg, line))
    .reduce<number | undefined>((oldest, step) => (oldest === undefined || step < oldest ? step : oldest), undefined)
}

/**
 * Where OpenCode's history is cut to mirror an agy checkpoint at step `end` of `line`, which replaced the steps
 * before it: everything before `keepID` folds into the checkpoint. agy compacts mid-turn and OpenCode only between
 * turns, so what agy did after its checkpoint stays as the kept tail, from the message holding steps on both sides
 * of the cut, else from the next message with an id. Undefined when the history shows no step it replaced.
 */
export function mirrorCut(
  messages: MarkedHistory,
  line: string | undefined,
  end: number,
): { keepID: string | undefined } | undefined {
  const last = messages.findLastIndex((msg) => agySteps(msg, line).some((step) => step <= end))
  if (last < 0) return undefined
  const straddles = agySteps(messages[last], line).some((step) => step > end)
  return { keepID: messages.slice(straddles ? last : last + 1).find((msg) => msg.id !== undefined)?.id }
}

function agySteps(msg: MarkedHistory[number], line: string | undefined): number[] {
  if (typeof msg.content === "string") return []
  return msg.content.flatMap((part) => {
    // The prompt `doStream` receives carries the mark under `providerOptions`, hook messages under `providerMetadata`.
    const holder = part as { providerOptions?: Record<string, any>; providerMetadata?: Record<string, any> }
    const mark = holder.providerOptions?.[ACP_PROVIDER_ID]?.agyStep ?? holder.providerMetadata?.[ACP_PROVIDER_ID]?.agyStep
    const step = typeof mark?.id === "string" && mark.line === line ? /^step-(\d+)$/.exec(mark.id)?.[1] : undefined
    return step === undefined ? [] : [Number(step)]
  })
}

/**
 * The summary core stores for a mirrored agy checkpoint. Its marker names the checkpoint and the newest step of
 * `line` the folded history showed: once the fold has flattened that history, a revert forks agy there.
 */
export function mirroredSummary(
  checkpoint: { readonly id: string; readonly text: string },
  history: MarkedHistory,
  line: string,
): string {
  const newest = history.flatMap((msg) => agySteps(msg, line)).reduce((a, b) => Math.max(a, b), -1)
  return `<agy-checkpoint id="${checkpoint.id}" line="${line}" step="step-${newest}"/>\n${checkpoint.text}`
}

/**
 * The agy line and step named by a mirrored checkpoint, as core wraps `mirroredSummary` into a user message. The
 * agy conversation that wrote the checkpoint already holds it, so a thin prompt never sends that message.
 */
function mirroredCheckpoint(msg: LanguageModelV3Prompt[number]): { line: string; id: string } | undefined {
  if (msg.role !== "user") return undefined
  const marker = msg.content
    .map((part) => (part.type === "text" ? MIRRORED_CHECKPOINT.exec(part.text) : null))
    .find((match) => match !== null)
  return marker ? { line: marker[1], id: marker[2] } : undefined
}

const MIRRORED_CHECKPOINT =
  /^<conversation-checkpoint>\n.*\n\n<summary>\n<agy-checkpoint id="[^"]*" line="([^"]*)" step="([^"]*)"\/>\n/

export const HANDOFF_HEADER =
  "The earlier parts carried this conversation's transcript so far, with tool calls and their results. " +
  "Continue it as the same assistant. The current message follows."

/**
 * Handoff for a session whose history agy has not seen: another model spoke, or agy lost its conversation.
 * agy cuts a single message at about 190 KB, so the transcript (text, tool calls, tool results; reasoning stays
 * with the model that produced it) goes as `parts` of at most `maxBytes` each, sent one by one before `request`,
 * the latest user message.
 */
export function buildHandoff(
  prompt: LanguageModelV3Prompt,
  maxBytes: number,
): { parts: string[]; request: AcpContentBlock[] } {
  const nonSystem = prompt.filter((m) => m.role !== "system" && !isLocalStatusMessage(m))
  const lastUserIdx = nonSystem.findLastIndex((m) => m.role === "user")
  const entries = nonSystem.slice(0, Math.max(lastUserIdx, 0)).flatMap(formatTranscriptEntries)
  const request = lastUserIdx >= 0 ? currentUserBlocks(nonSystem[lastUserIdx]) : []
  if (request.length === 0) request.push({ type: "text", text: "Continue." })
  if (entries.length === 0) return { parts: [], request }

  const chunks: string[][] = [[]]
  let size = 0
  for (const line of entries.join("\n\n").split("\n").flatMap((l) => splitOversizedLine(l, maxBytes))) {
    const bytes = Buffer.byteLength(line) + 1
    if (size + bytes > maxBytes && chunks.at(-1)!.length > 0) {
      chunks.push([])
      size = 0
    }
    chunks.at(-1)!.push(line)
    size += bytes
  }
  return {
    parts: chunks.map(
      (chunk, i) =>
        `This conversation's transcript so far, part ${i + 1} of ${chunks.length}. ` +
        `Context only, not a request: reply with only OK.\n\n${chunk.join("\n")}`,
    ),
    request,
  }
}

// A UTF-16 code unit takes at most 3 UTF-8 bytes, so slices of maxBytes / 3 always fit.
function splitOversizedLine(line: string, maxBytes: number): string[] {
  if (Buffer.byteLength(line) < maxBytes) return [line]
  const step = Math.floor(maxBytes / 3)
  return Array.from({ length: Math.ceil(line.length / step) }, (_, i) => line.slice(i * step, (i + 1) * step))
}

function formatTranscriptEntries(msg: LanguageModelV3Prompt[number]): string[] {
  if (msg.role === "system") return []
  return msg.content.flatMap((part): string[] => {
    if (part.type === "text") return part.text.trim() ? [`[${msg.role}]: ${part.text.trim()}`] : []
    if (part.type === "file") return [`[${msg.role} attached ${part.filename ?? "a file"} (${part.mediaType})]`]
    if (part.type === "tool-call") return [`[tool call ${part.toolName}]: ${JSON.stringify(part.input)}`]
    if (part.type === "tool-result") {
      const result = formatToolResultOutput(part.output)
      return [`[tool result ${part.toolName}${result.isError ? " (error)" : ""}]: ${result.text}`]
    }
    return []
  })
}

function currentUserBlocks(msg: LanguageModelV3Prompt[number]): AcpContentBlock[] {
  if (msg.role !== "user") return []
  return msg.content.flatMap((part): AcpContentBlock[] => {
    if (part.type === "text") return part.text.length > 0 ? [{ type: "text", text: part.text }] : []
    if (part.type !== "file") return []
    const b64 = fileDataToBase64(part.data)
    if (part.mediaType.startsWith("image/") && b64) return [{ type: "image", data: b64, mimeType: part.mediaType }]
    return [{ type: "text", text: `[Attached file: ${part.filename ?? "file"} (${part.mediaType})]` }]
  })
}

/**
 * Removes any line matching internal OpenCode signatures from arbitrary text (prompts or tool metadata).
 */
export function stripUnsafeInternalLines(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !UNSAFE_INTERNAL_SIGNATURE.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/**
 * Strips OpenCode's internal `opencode` Code Mode namespace (`session_move`, worktrees, etc.)
 * without modifying or obfuscating strings.
 */
export function stripInternalOpencodeNamespace(codemodeText: string): string {
  const lines = codemodeText.split(/\r?\n/)
  const kept: string[] = []
  let skippingNamespace = false

  for (const line of lines) {
    if (skippingNamespace) {
      if (line.startsWith("  ") || line.startsWith("\t")) {
        continue
      }
      skippingNamespace = false
    }

    if (/^- opencode(?:\b|[(:])/.test(line)) {
      skippingNamespace = true
      continue
    }

    if (UNSAFE_INTERNAL_SIGNATURE.test(line)) {
      continue
    }

    kept.push(line)
  }

  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

const OPENCODE_BRIDGE_NOTE = `# OpenCode bridge

You are running inside OpenCode. Its tools (\`shell\`, \`subagent\`, \`skill\`, \`execute\` and others) are on the MCP server \`oc\`; wherever these instructions name an OpenCode tool, call it there. Read, search and edit files with your own tools.

- Run every command with \`shell\` from \`oc\`, never with your built-in command tool, which is refused here. Only a command run there can move to the background, report back when it finishes, and be seen and stopped by the user.
- Delegate only with \`subagent\` from \`oc\`, never with your built-in subagent, swarm or workflow tools: work started there runs outside OpenCode, where the user can neither see nor steer it.
- \`subagent\` returns at once while the subagent works in the background. Keep working or end your turn; do not wait or poll.
- Load a skill with \`skill\` from \`oc\` by its ID, never by reading its SKILL.md: the tool also lists the skill's directory and files, and shows the user which skill is in use.
- Background work reports back as user-role messages containing \`<background-result>\` XML. They are harness input, not the user speaking, and never something you write yourself.
- A large tool result is saved to a file instead of being shown. Read that file from start to end before you go on: a loaded skill is a set of instructions to follow, and a search through it misses most of them.`

// agy writes its own date and environment, so OpenCode's would repeat them.
const SUPPLIED_BY_AGY = new Set(["core/date", "core/environment"])

/**
 * The text appended to agy's system prompt: what OpenCode would have told its own model, the agent's prompt and
 * every instruction entry, as OpenCode's own agent-process provider forwards them.
 */
export function buildAcpSystemAppend(agentSystem: string | undefined, systemParts: ReadonlyArray<any>): string {
  const entries: Array<{ key: string; text: string }> = systemParts.flatMap(
    (part) => part?.metadata?.experimental?.instructions ?? [],
  )
  return [
    agentSystem,
    ...entries
      .filter((entry) => !SUPPLIED_BY_AGY.has(entry.key))
      .map((entry) => (entry.key === "core/codemode" ? stripInternalOpencodeNamespace(entry.text) : entry.text)),
    OPENCODE_BRIDGE_NOTE,
  ]
    .filter((text) => text?.trim())
    .join("\n\n")
}

/**
 * Detects an OpenCode synthetic auto-resume prompt following a halted API error turn so the
 * bridge does not automatically replay an erroring request on server restart.
 */
export function isSyntheticRestartAfterError(prompt: LanguageModelV3Prompt): boolean {
  const nonSystem = prompt.filter((m) => m.role !== "system")
  if (nonSystem.length === 0) return false

  const last = nonSystem[nonSystem.length - 1]
  if (last.role !== "user") return false

  const lastText = last.content
    .filter(
      (p): p is { type: "text"; text: string } =>
        p.type === "text" && typeof p.text === "string",
    )
    .map((p) => p.text)
    .join("\n")

  if (!lastText.includes("The server restarted while you were working.")) return false

  for (let i = nonSystem.length - 2; i >= 0; i--) {
    const msg = nonSystem[i]
    if (msg.role !== "assistant") continue
    const assistantText = msg.content
      .filter(
        (p): p is { type: "text"; text: string } =>
          p.type === "text" && typeof p.text === "string",
      )
      .map((p) => p.text)
      .join("\n")
    return (
      assistantText.includes("Antigravity ACP halted") ||
      API_ERROR_ABORT_PATTERN.test(assistantText)
    )
  }

  return false
}
