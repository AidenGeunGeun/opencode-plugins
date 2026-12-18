import { afterEach, describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs"
import { latestCheckpoint } from "../src/agy-checkpoint.js"
import {
  ACP_PROVIDER_ID,
  buildThinAcpPromptBlocks,
  lastAgyStep,
  mirrorCut,
  mirroredSummary,
} from "../src/history-sanitizer.js"
import { agyStore, checkpointStep, field, varint } from "./agy-store.js"

describe("agy's checkpoint store", () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })
  const store = (rows: Array<[idx: number, type: number, payload: number[]]>) => {
    const fixture = agyStore(rows)
    dirs.push(fixture.dir)
    return fixture
  }

  test("reads the newest whole checkpoint: its id, index, user requests and summary", () => {
    const { dir, db } = store([
      [2, 23, checkpointStep("old", 2, "<summary>old</summary>", ["first"])],
      [4, 23, field(1, 4)],
      [8, 23, checkpointStep("new", 8, "<summary>new</summary>", ["first", "second"])],
      [9, 14, field(30, "not a checkpoint")],
    ])
    const newest = { id: "new", end: 8, text: "# User Requests\n1. first\n2. second\n\n<summary>new</summary>" }
    // While agy writes, its open connection keeps the -wal file and the rows still in it.
    expect(latestCheckpoint("conv", dir)).toEqual(newest)
    db.close()
    // Between writes agy leaves no -wal file.
    expect(latestCheckpoint("conv", dir)).toEqual(newest)
  })

  test("a checkpoint it cannot decode is reported, not replaced by an older one", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const { dir, db } = store([
      [2, 23, checkpointStep("old", 2, "<summary>old</summary>", ["first"])],
      [8, 23, field(30, [...varint(5 * 8 + 2), 50, 1, 2, 3])],
    ])
    db.close()
    expect(latestCheckpoint("conv", dir)).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][1]).toEqual(new Error("truncated protobuf field"))
    warn.mockRestore()
  })
})

describe("mirroring agy's checkpoint into OpenCode's history", () => {
  // Hook messages carry each part's agy step mark under `providerMetadata`; tool-role messages have no id.
  const user = (id: string) => ({ id, role: "user", content: [{ type: "text", text: id }] })
  const assistant = (id: string, ...steps: Array<[line: string, step: number]>) => ({
    id,
    role: "assistant",
    content: steps.map(([line, step]) => ({
      type: "text",
      text: `${line} ${step}`,
      providerMetadata: { [ACP_PROVIDER_ID]: { agyStep: { line, id: `step-${step}` } } },
    })),
  })
  const tool = { role: "tool", content: [{ type: "tool-result", id: "call", name: "shell", result: { type: "text", value: "ok" } }] }

  test("nothing to mirror when the history shows no step the checkpoint replaced", () => {
    expect(mirrorCut([user("u1"), assistant("a1", ["line", 6], ["line", 9])], "line", 5)).toBeUndefined()
  })

  test("steps of another agy conversation with the same numbers are not this checkpoint's", () => {
    expect(mirrorCut([user("u1"), assistant("a1", ["old", 2]), assistant("a2", ["line", 8])], "line", 5)).toBeUndefined()
  })

  test("a message holding steps on both sides of the cut is kept", () => {
    const history = [user("u1"), assistant("a1", ["line", 3], ["line", 7]), user("u2"), assistant("a2", ["line", 9])]
    expect(mirrorCut(history, "line", 5)).toEqual({ keepID: "a1" })
  })

  test("the kept tail starts at the next message with an id, past tool results", () => {
    const history = [user("u1"), assistant("a1", ["line", 3]), tool, user("u2"), assistant("a2", ["line", 8])]
    expect(mirrorCut(history, "line", 4)).toEqual({ keepID: "u2" })
  })

  test("nothing is kept when the checkpoint covers the whole history", () => {
    expect(mirrorCut([user("u1"), assistant("a1", ["line", 3]), tool], "line", 5)).toEqual({ keepID: undefined })
  })

  // Core wraps the summary the hook supplied into the user message that opens the folded history.
  const folded = (history: Parameters<typeof mirroredSummary>[1]) => {
    const summary = mirroredSummary({ id: "abc", text: "# User Requests\n1. first\n\n<summary>S</summary>" }, history, "line")
    const text = `<conversation-checkpoint>\nThe following is a summary.\n\n<summary>\n${summary}\n</summary>\n</conversation-checkpoint>`
    return { role: "user" as const, content: [{ type: "text" as const, text }] }
  }

  test("the mirrored checkpoint is not sent to agy again, a message quoting its marker is", () => {
    const quote = `My history starts with this line:\n<agy-checkpoint id="abc" line="line" step="step-3"/>\nWhat is it?`
    expect(
      buildThinAcpPromptBlocks([folded([assistant("a1", ["line", 3])]), { role: "user", content: [{ type: "text", text: quote }] }]),
    ).toEqual([{ type: "text", text: quote }])
  })

  test("after a fold, reverting the next turn names the newest step the folded history showed", () => {
    const history = [user("u1"), assistant("a1", ["line", 3]), assistant("a2", ["other", 12], ["line", 9])]
    expect(lastAgyStep([folded(history), { role: "user", content: [{ type: "text", text: "again" }] }])).toEqual({
      line: "line",
      id: "step-9",
      cutText: "",
    })
  })
})
