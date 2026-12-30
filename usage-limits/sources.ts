// One rolling quota window. `resetsAt` is epoch seconds.
export type Window = { label: string; usedPercent: number; resetsAt: number }

const timeoutMs = 15_000

/**
 * Claude Pro/Max quota from the headers of an ordinary Claude response. The endpoint behind Claude Code's /usage answers
 * 429 after a few requests, so nothing here asks for it.
 */
export function anthropic(headers: Headers): Window[] {
  return ["5h", "7d"].flatMap((label) => {
    const used = Number(headers.get(`anthropic-ratelimit-unified-${label}-utilization`) ?? NaN)
    const resetsAt = Number(headers.get(`anthropic-ratelimit-unified-${label}-reset`) ?? NaN)
    if (!Number.isFinite(used) || !Number.isFinite(resetsAt)) return []
    return [{ label, usedPercent: used * 100, resetsAt }]
  })
}

type AgyBucket = { id: string; remaining_fraction: number; reset_time?: string }

/**
 * Antigravity quota from `agy usage --json`, the official CLI's own report for the Google AI plan login. Only the
 * Gemini pool: the Claude and GPT pool is a separate allowance these sessions do not use. A full window has no reset
 * time and is left out.
 */
export async function antigravity(binary: string): Promise<Window[]> {
  const child = Bun.spawn([binary, "usage", "--json"], {
    env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    stdout: "pipe",
    stderr: "ignore",
  })
  const timer = setTimeout(() => child.kill(), timeoutMs)
  try {
    const body = (await new Response(child.stdout).json()) as {
      command?: { data?: { groups?: { buckets?: AgyBucket[] }[] } }
    }
    const buckets = body.command?.data?.groups?.flatMap((group) => group.buckets ?? []) ?? []
    if (buckets.length === 0) throw new Error("agy usage returned no quota buckets")
    return [
      ["5h", "gemini-5h"],
      ["7d", "gemini-weekly"],
    ].flatMap(([label, id]) => {
      const bucket = buckets.find((bucket) => bucket.id === id)
      if (!bucket?.reset_time) return []
      return [{ label, usedPercent: (1 - bucket.remaining_fraction) * 100, resetsAt: Date.parse(bucket.reset_time) / 1000 }]
    })
  } finally {
    clearTimeout(timer)
  }
}

type CodexWindow = { usedPercent: number; windowDurationMins: number; resetsAt: number } | null

/**
 * ChatGPT quota through `codex app-server`, the way the Codex CLI reads it. OpenCode's ChatGPT token-sharing token
 * is rejected by the usage endpoints and its responses carry no limit headers, so each account needs a Codex
 * login in its own CODEX_HOME.
 */
export async function codex(binary: string, home: string): Promise<Window[]> {
  const child = Bun.spawn([binary, "app-server"], {
    env: { ...process.env, CODEX_HOME: home },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  })
  const timer = setTimeout(() => child.kill(), timeoutMs)
  try {
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`)
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "opencode-usage", version: "0" } } })
    send({ jsonrpc: "2.0", method: "initialized" })
    send({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: {} })
    await child.stdin.flush()
    const reply = await response(child.stdout, 2)
    const limits = (reply.result as { rateLimits?: { primary?: CodexWindow; secondary?: CodexWindow } } | undefined)
      ?.rateLimits
    if (!limits) throw new Error(`Codex rate limits unavailable: ${JSON.stringify(reply.error ?? null)}`)
    return [limits.primary, limits.secondary].flatMap((window) =>
      window ? [{ label: label(window.windowDurationMins), usedPercent: window.usedPercent, resetsAt: window.resetsAt }] : [],
    )
  } finally {
    clearTimeout(timer)
    child.kill()
  }
}

async function response(stream: ReadableStream<Uint8Array>, id: number) {
  const decoder = new TextDecoder()
  let buffer = ""
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true })
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    for (const line of lines) {
      if (!line.trim()) continue
      const message = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown }
      if (message.id === id) return message
    }
  }
  throw new Error("Codex app-server exited before replying")
}

function label(minutes: number) {
  if (minutes % 1440 === 0) return `${minutes / 1440}d`
  return `${Math.round(minutes / 60)}h`
}
