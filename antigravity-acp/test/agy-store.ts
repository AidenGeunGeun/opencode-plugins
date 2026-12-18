import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

export const varint = (n: number): number[] => (n < 0x80 ? [n] : [(n % 0x80) | 0x80, ...varint(Math.floor(n / 0x80))])

export const field = (number: number, value: number | string | number[]): number[] => {
  if (typeof value === "number") return [...varint(number * 8), ...varint(value)]
  const bytes = typeof value === "string" ? [...new TextEncoder().encode(value)] : value
  return [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes]
}

export const checkpointStep = (id: string, idx: number, summary: string, requests: string[]) =>
  field(30, [
    ...field(5, summary),
    ...field(12, idx),
    ...field(28, id),
    ...requests.flatMap((request) => field(30, field(1, request))),
  ])

/** An agy conversation store holding `rows` in `<dir>/conv.db`, in WAL mode like agy's; `db` is still open. */
export function agyStore(rows: Array<[idx: number, type: number, payload: number[]]>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-store-"))
  const db = new DatabaseSync(path.join(dir, "conv.db"))
  db.exec("PRAGMA journal_mode = WAL")
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)")
  const insert = db.prepare("INSERT INTO steps VALUES (?, ?, ?)")
  for (const [idx, type, payload] of rows) insert.run(idx, type, new Uint8Array(payload))
  return {
    dir,
    db,
    // The bridge reads agy's store under the home folder; this conversation id leads from there to the fixture.
    conversation: path.relative(
      path.join(os.homedir(), ".gemini", "antigravity-cli", "conversations"),
      path.join(dir, "conv"),
    ),
  }
}
