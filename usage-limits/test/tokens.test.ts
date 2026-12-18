import { Database } from "bun:sqlite"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { group, localDay, refresh, summarize, type Days, type Rollup } from "../tokens"

const hour = 3_600_000
const now = new Date(2026, 10, 9, 12).getTime()
const names = { providers: new Map([["openai", "OpenAI"]]), models: new Map([["openai/gpt-6.1-sol", "GPT-6.1 Sol"]]) }

const dir = { path: "" }
const paths = () => ({
  database: path.join(dir.path, "opencode.db"),
  file: path.join(dir.path, "rollup", "tokens.json"),
})

beforeEach(async () => {
  dir.path = await mkdtemp(path.join(os.tmpdir(), "usage-limits-"))
  const db = new Database(paths().database)
  db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, fork_session_id TEXT, time_created INTEGER NOT NULL)")
  db.run(
    "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)",
  )
  db.run("CREATE INDEX session_message_time_created_idx ON session_message (time_created)")
  db.run("INSERT INTO session_v2 VALUES ('root', NULL, 0), ('fork', 'root', ?)", [now - 3 * hour])
  db.close()
})

afterEach(() => rm(dir.path, { recursive: true, force: true }))

function insert(id: string, time: number, model: string, tokens?: number, session = "root") {
  const [providerID, ...rest] = model.split("/")
  const data = {
    model: { providerID, id: rest.join("/") },
    ...(tokens === undefined
      ? {}
      : { tokens: { input: tokens, output: 2, reasoning: 1, cache: { read: 10 * tokens, write: 3 } } }),
  }
  const db = new Database(paths().database)
  db.run("INSERT OR REPLACE INTO session_message VALUES (?, ?, 'assistant', ?, ?)", [
    id,
    session,
    time,
    JSON.stringify(data),
  ])
  db.close()
}

function remove(id: string) {
  const db = new Database(paths().database)
  db.run("DELETE FROM session_message WHERE id = ?", [id])
  db.close()
}

const run = (at = now) => refresh(paths(), { progress: 0 }, new AbortController().signal, at)

test("backfills older steps into the rollup file and keeps the recent window out of it", async () => {
  insert("old", now - 40 * 24 * hour, "anthropic/claude-opus-5-5", 100)
  insert("week", now - 5 * 24 * hour, "anthropic/claude-opus-5-5", 10)
  insert("recent", now - hour, "anthropic/claude-opus-5-5", 1)

  const days = await run()
  const rollup = (await Bun.file(paths().file).json()) as Rollup

  expect(rollup.frozenBefore).toBe(now - 48 * hour)
  expect(Object.values(rollup.days).flatMap((day) => Object.values(day))).toEqual([
    [100, 2, 1, 1000, 3, 1],
    [10, 2, 1, 100, 3, 1],
  ])
  expect(days[localDay(now - hour)]?.["anthropic/claude-opus-5-5"]).toEqual([1, 2, 1, 10, 3, 1])
})

test("counts a step that completes after it was first seen, and keeps frozen steps after they are deleted", async () => {
  insert("old", now - 10 * 24 * hour, "anthropic/claude-opus-5-5", 100)
  insert("running", now - hour, "anthropic/claude-opus-5-5")
  expect(summarize(await run(), now, names).all.totals.steps).toBe(1)

  remove("old")
  insert("running", now - hour, "anthropic/claude-opus-5-5", 5)
  const totals = summarize(await run(now + hour), now + hour, names).all.totals

  expect(totals.steps).toBe(2)
  expect(totals.input).toBe(105)
})

test("freezes steps that aged out of the recent window between refreshes exactly once", async () => {
  insert("a", now - 47 * hour, "anthropic/claude-opus-5-5", 7)
  await run()
  await run(now + 2 * hour)
  const later = await run(now + 4 * hour)

  expect(summarize(later, now + 4 * hour, names).all.totals.input).toBe(7)
  expect(((await Bun.file(paths().file).json()) as Rollup).frozenBefore).toBe(now - 44 * hour)
})

test("skips a fork's copies of its parent's steps but counts its own", async () => {
  insert("copied", now - 5 * hour, "anthropic/claude-opus-5-5", 50, "fork")
  insert("own", now - hour, "anthropic/claude-opus-5-5", 1, "fork")

  expect(summarize(await run(), now, names).all.totals.input).toBe(1)
})

test("merges each vendor's accounts and speed tiers into one provider and base model", () => {
  expect(group("anthropic-2/claude-opus-5-5").provider).toBe("anthropic")
  expect(group("openai-ultra/gpt-6.1-sol-ultrafast")).toEqual({
    provider: "openai",
    model: "gpt-6.1-sol",
    source: "openai-ultra",
  })
  expect(group("openai/gpt-6.1-sol-fast").model).toBe("gpt-6.1-sol")
  expect(group("openrouter/anthropic/claude-fast-thing").model).toBe("anthropic/claude-fast-thing")
})

test("sums periods of local days, groups models, sorts by total and falls back to ids for names", () => {
  const row = (input: number): [number, number, number, number, number, number] => [input, 0, 0, 0, 0, 1]
  const days: Days = {
    [localDay(now)]: { "openai/gpt-6.1-sol": row(1), "openai-ultra/gpt-6.1-sol-ultrafast": row(2) },
    [localDay(now - 6 * 24 * hour)]: { "anthropic/claude-opus-5-5": row(10) },
    [localDay(now - 7 * 24 * hour)]: { "anthropic/claude-opus-5-5": row(100) },
    [localDay(now - 40 * 24 * hour)]: { "anthropic/claude-opus-5-5": row(1000) },
  }

  const summary = summarize(days, now, names)

  expect(summary.week.totals.input).toBe(13)
  expect(summary.month.totals.input).toBe(113)
  expect(summary.all.totals.steps).toBe(5)
  expect(summary.week.models.map((model) => [model.providerName, model.modelName, model.input, model.steps])).toEqual([
    ["anthropic", "claude-opus-5-5", 10, 1],
    ["OpenAI", "GPT-6.1 Sol", 3, 2],
  ])
})
