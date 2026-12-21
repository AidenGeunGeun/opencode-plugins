import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { cacheUsage } from "../cache"

test("cache counts reported ACP prompts, not tool gauges, within the matched window", () => {
  using db = new Database(":memory:")
  db.run("CREATE TABLE session_message (session_id, type, seq, id, data)")
  function add(seq: number, providerID: string, input: number, read: number, cached?: number) {
    const data = {
      model: { providerID, id: "same" },
      tokens: { input, cache: { read, write: 0 } },
      native: cached === undefined ? {} : { agyUsage: { inputTokens: 80, cachedReadTokens: cached, cachedWriteTokens: 20 } },
    }
    db.run("INSERT INTO session_message VALUES ('s', 'assistant', ?, ?, ?)", [seq, `m${seq}`, JSON.stringify(data)])
  }
  add(1, "ordinary", 1, 0) // Before compaction
  add(2, "antigravity-acp", 50, 0)
  add(3, "antigravity-acp", 0, 50, 200)
  add(4, "antigravity-acp", 50, 0, 0)
  add(5, "ordinary", 50, 0)
  add(6, "ordinary", 50, 0)
  add(7, "ordinary", 1, 0) // After the snapshot
  const window = { sessionID: "s", throughSeq: 6, messageID: "m6", input: 200, cacheRead: 50, cacheWrite: 0 }
  expect(cacheUsage(db, window)).toEqual({
    acp: true, count: 4, misses: 2, input: 260, cacheRead: 200, cacheWrite: 40,
    steps: [
      { prompt: 300, cacheRead: 200, miss: false },
      { prompt: 100, cacheRead: 0, miss: true },
      { prompt: 50, cacheRead: 0, miss: false },
      { prompt: 50, cacheRead: 0, miss: true },
    ],
  })
  expect(cacheUsage(db, { ...window, input: 199 })).toBeNull()
})
