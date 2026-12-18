import { Database } from "bun:sqlite"
import { mkdir, rename } from "node:fs/promises"
import path from "node:path"

/** `[input, output, reasoning, cacheRead, cacheWrite, steps]` of one day, provider and model. */
export type Counts = [number, number, number, number, number, number]
/** Local day (`YYYY-MM-DD`) → `provider/model` as stored → counts. */
export type Days = Record<string, Record<string, Counts>>
/** The persisted part: every step created before `frozenBefore`. */
export type Rollup = { version: 1; frozenBefore: number; days: Days }

export type Totals = {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  steps: number
}
export type ModelUsage = Totals & { provider: string; providerName: string; model: string; modelName: string }
export type Period = { totals: Totals; models: ModelUsage[] }
/** Display names by provider ID and by `provider/model`. */
export type Names = { providers: ReadonlyMap<string, string>; models: ReadonlyMap<string, string> }

const hour = 3_600_000

// A step's row is created when it starts and gets its tokens when it completes. Steps take minutes and the longest
// seen took about 90 minutes, so rows older than this window no longer change and are frozen.
const recentMs = 48 * hour

// SQLite blocks the server's thread while it reads a chunk, so a chunk holds at most this many messages (about 30 ms
// on a 7 GB database) and the loop rests at least as long as the chunk took before the next one.
const chunkRows = 1_500

// Two accounts of one vendor count as one provider.
const providerGroups: Record<string, string> = { "openai-ultra": "openai", "anthropic-2": "anthropic" }

const query = `
  SELECT
    message.time_created AS time,
    json_extract(message.data, '$.model.providerID') AS provider,
    json_extract(message.data, '$.model.id') AS model,
    json_extract(message.data, '$.tokens.input') AS input,
    json_extract(message.data, '$.tokens.output') AS output,
    json_extract(message.data, '$.tokens.reasoning') AS reasoning,
    json_extract(message.data, '$.tokens.cache.read') AS cacheRead,
    json_extract(message.data, '$.tokens.cache.write') AS cacheWrite
  FROM session_message AS message
  JOIN session_v2 AS session ON session.id = message.session_id
  WHERE message.time_created >= ?1 AND message.time_created < ?2
    AND message.type = 'assistant'
    -- A fork copies its parent's messages with their original times; count only its own.
    AND (session.fork_session_id IS NULL OR message.time_created >= session.time_created)
`

type Row = {
  time: number
  provider: string | null
  model: string | null
  input: number | null
  output: number | null
  reasoning: number | null
  cacheRead: number | null
  cacheWrite: number | null
}

/**
 * Token usage from the OpenCode database, kept current without rescanning it. The first refresh backfills every
 * frozen step into the rollup file in small paced chunks; later refreshes freeze only what aged past the recent
 * window since the last one, then re-read the recent window through the `time_created` index.
 */
export function createTokens(paths: { database: string; file: string }) {
  const state: { running?: Promise<Days>; progress: number } = { progress: 0 }
  const controller = new AbortController()

  return {
    /** Share of the backfill done, 0 to 1. */
    progress: () => state.progress,
    /** Every day's counts, frozen and recent. Concurrent calls share one refresh. */
    refresh() {
      state.running ??= refresh(paths, state, controller.signal).finally(() => {
        state.running = undefined
      })
      return state.running
    },
    /** Stops a running backfill; what it froze so far stays saved. */
    dispose: () => controller.abort(),
  }
}

export async function refresh(
  paths: { database: string; file: string },
  state: { progress: number },
  signal: AbortSignal,
  now = Date.now(),
): Promise<Days> {
  const db = new Database(paths.database, { readonly: true })
  try {
    const stored = await load(paths.file)
    const boundary = now - recentMs
    const start = stored?.frozenBefore ?? first(db) ?? boundary
    const frozen = stored?.days ?? {}
    const saved = { at: performance.now() }

    await paced(db, start, boundary, frozen, signal, async (from) => {
      state.progress = (from - start) / (boundary - start)
      // A restart during the backfill resumes from the last save.
      if (from === boundary || performance.now() - saved.at < 10_000) return
      await save(paths.file, { version: 1, frozenBefore: from, days: frozen })
      saved.at = performance.now()
    })
    const frozenBefore = Math.max(start, boundary)
    if (frozenBefore !== stored?.frozenBefore) await save(paths.file, { version: 1, frozenBefore, days: frozen })

    // The recent window joins the frozen days only in what this refresh returns.
    await paced(db, frozenBefore, Number.MAX_SAFE_INTEGER, frozen, signal)
    return frozen
  } finally {
    db.close()
  }
}

/** Scans `[from, to)` in chunks of `chunkRows` messages, resting between them. */
async function paced(
  db: Database,
  from: number,
  to: number,
  days: Days,
  signal: AbortSignal,
  chunked?: (from: number) => Promise<void>,
) {
  const cut = db.query<{ time: number }, [number]>(
    `SELECT time_created AS time FROM session_message WHERE time_created >= ? ORDER BY time_created LIMIT 1 OFFSET ${chunkRows}`,
  )
  for (let next = from; next < to; ) {
    signal.throwIfAborted()
    const began = performance.now()
    // The index alone finds where the next chunk ends; a timestamp shared past the limit still moves forward.
    const end = Math.min(to, Math.max(next + 1, cut.get(next)?.time ?? to))
    scan(db, next, end, days)
    next = end
    await chunked?.(next)
    if (next < to) await Bun.sleep(Math.max(performance.now() - began, 5))
  }
}

/** Adds every completed step created in `[from, to)` to `days`. */
export function scan(db: Database, from: number, to: number, days: Days) {
  for (const row of db.query<Row, [number, number]>(query).iterate(from, to)) {
    // A step still running has no tokens yet.
    if (row.input === null || !row.provider || !row.model) continue
    const key = `${row.provider}/${row.model}`
    const bucket = (days[localDay(row.time)] ??= {})
    const counts = (bucket[key] ??= [0, 0, 0, 0, 0, 0])
    counts[0] += row.input
    counts[1] += row.output ?? 0
    counts[2] += row.reasoning ?? 0
    counts[3] += row.cacheRead ?? 0
    counts[4] += row.cacheWrite ?? 0
    counts[5] += 1
  }
}

/** The last 7 and 30 local days, today included, and all time, each grouped by provider and base model. */
export function summarize(days: Days, now: number, names: Names) {
  const today = new Date(now)
  const since = (count: number) =>
    localDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() - count + 1).getTime())
  return {
    week: period(days, since(7), names),
    month: period(days, since(30), names),
    all: period(days, "", names),
  }
}

/** The provider and model a stored `provider/model` counts under: one vendor's accounts and speed tiers merge. */
export function group(key: string) {
  const slash = key.indexOf("/")
  const provider = key.slice(0, slash)
  return {
    provider: providerGroups[provider] ?? provider,
    model: key.slice(slash + 1).replace(/-(ultra)?fast$/, ""),
    source: provider,
  }
}

export function localDay(ms: number) {
  const date = new Date(ms)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

/** Total tokens of every kind. */
export function total(counts: Totals) {
  return counts.input + counts.output + counts.reasoning + counts.cacheRead + counts.cacheWrite
}

function period(days: Days, since: string, names: Names): Period {
  const models = new Map<string, ModelUsage>()
  const totals = empty()
  for (const [date, bucket] of Object.entries(days)) {
    if (date < since) continue
    for (const [key, counts] of Object.entries(bucket)) {
      const grouped = group(key)
      const id = `${grouped.provider}/${grouped.model}`
      const usage = models.get(id) ?? {
        ...empty(),
        provider: grouped.provider,
        providerName: names.providers.get(grouped.provider) ?? grouped.provider,
        model: grouped.model,
        modelName: names.models.get(id) ?? names.models.get(`${grouped.source}/${grouped.model}`) ?? grouped.model,
      }
      models.set(id, usage)
      add(usage, counts)
      add(totals, counts)
    }
  }
  return { totals, models: [...models.values()].toSorted((a, b) => total(b) - total(a)) }
}

function add(target: Totals, counts: Counts) {
  target.input += counts[0]
  target.output += counts[1]
  target.reasoning += counts[2]
  target.cacheRead += counts[3]
  target.cacheWrite += counts[4]
  target.steps += counts[5]
}

function empty(): Totals {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, steps: 0 }
}

function first(db: Database) {
  return (
    db.query<{ time: number | null }, []>("SELECT min(time_created) AS time FROM session_message").get()?.time ??
    undefined
  )
}

async function load(file: string): Promise<Rollup | undefined> {
  const source = Bun.file(file)
  if (!(await source.exists())) return undefined
  const rollup = (await source.json()) as Rollup
  return rollup.version === 1 ? rollup : undefined
}

// Written beside the target and renamed over it, so a crash never leaves a half-written rollup.
async function save(file: string, rollup: Rollup) {
  await mkdir(path.dirname(file), { recursive: true })
  await Bun.write(`${file}.tmp`, JSON.stringify(rollup))
  await rename(`${file}.tmp`, file)
}
