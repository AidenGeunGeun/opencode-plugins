import type { Database } from "bun:sqlite"

export const antigravityID = "antigravity-acp"

export type CacheWindow = {
  sessionID: string
  throughSeq: number
  messageID: string
  input: number
  cacheRead: number
  cacheWrite: number
}

type Row = {
  id: string
  provider: string
  model: string
  input: number | null
  read: number
  write: number
  fresh: number | null
  cached: number | null
  written: number | null
}

const query = `
  SELECT id,
    json_extract(data, '$.model.providerID') AS provider,
    json_extract(data, '$.model.id') AS model,
    json_extract(data, '$.tokens.input') AS input,
    json_extract(data, '$.tokens.cache.read') AS read,
    json_extract(data, '$.tokens.cache.write') AS write,
    coalesce(json_extract(data, '$.native.agyUsage.inputTokens'),
             json_extract(data, '$.native.agyUsage.input_tokens')) AS fresh,
    coalesce(json_extract(data, '$.native.agyUsage.cachedReadTokens'),
             json_extract(data, '$.native.agyUsage.cached_read_tokens')) AS cached,
    coalesce(json_extract(data, '$.native.agyUsage.cachedWriteTokens'),
             json_extract(data, '$.native.agyUsage.cached_write_tokens')) AS written
  FROM session_message
  WHERE session_id = ? AND type = 'assistant' AND seq <= ?
  ORDER BY seq DESC
`

type Sample = { prompt: number; cacheRead: number; miss: boolean }

export function cacheUsage(db: Database, window: CacheWindow) {
  const steps: Sample[] = []
  const result = { input: 0, cacheRead: 0, cacheWrite: 0, count: 0, misses: 0, acp: false, steps }
  let { input, cacheRead, cacheWrite } = window
  let newest = true
  let next: { model: string; step: Sample } | undefined
  // Core slices the chart to 200 steps, but its three totals cover the entire active window.
  for (const row of db.query<Row, [string, number]>(query).iterate(window.sessionID, window.throughSeq)) {
    if (row.input === null || row.input + row.read + row.write <= 0) continue
    if (newest && row.id !== window.messageID) return null
    newest = false
    input -= row.input
    cacheRead -= row.read
    cacheWrite -= row.write
    if (input < 0 || cacheRead < 0 || cacheWrite < 0) return null

    const acp = row.provider === antigravityID
    result.acp ||= acp
    const fresh = acp ? row.fresh : row.input
    const read = acp ? row.cached : row.read
    const write = acp ? row.written ?? 0 : row.write
    if (fresh !== null && read !== null && Number.isSafeInteger(fresh + read + write) &&
        fresh >= 0 && read >= 0 && write >= 0 && fresh + read + write > 0) {
      const model = `${row.provider}/${row.model}`
      if (next?.model === model && next.step.cacheRead * 2 < next.step.prompt) {
        next.step.miss = true
        result.misses++
      }
      const step = { prompt: fresh + read + write, cacheRead: read, miss: false }
      next = { model, step }
      if (steps.length < 200) steps.push(step)
      result.input += fresh
      result.cacheRead += read
      result.cacheWrite += write
      result.count++
    }
    if (!input && !cacheRead && !cacheWrite) {
      steps.reverse()
      return result
    }
  }
  return null
}
