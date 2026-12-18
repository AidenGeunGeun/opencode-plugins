import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

/** A checkpoint agy wrote when it compacted its conversation. */
export interface AgyCheckpoint {
  readonly id: string
  /** The checkpoint's own step index: the steps it replaced come before it. */
  readonly end: number
  /** What agy's model reads in place of the replaced steps: the user requests, then agy's summary. */
  readonly text: string
}

// agy cuts its listed user requests to a shared budget of about this size; byte parity with agy is not a goal.
const REQUESTS_BYTES = 80 * 1024

/**
 * The newest whole checkpoint in agy's store for a conversation. agy keeps no record of a compaction anywhere else:
 * there is no ACP notification and no export. The store's format is agy's own and undocumented, so a checkpoint
 * that cannot be read logs a warning, which shows when an agy update changed it.
 */
export function latestCheckpoint(
  conversationID: string,
  directory = path.join(os.homedir(), ".gemini", "antigravity-cli", "conversations"),
): AgyCheckpoint | undefined {
  const file = path.join(directory, `${conversationID}.db`)
  try {
    // A read-only open of a WAL database fails on macOS when no -wal file exists, and a read-write open would leave
    // -wal and -shm files in agy's store. Without a -wal file nobody is writing, so the file alone is complete.
    const db = new DatabaseSync(existsSync(`${file}-wal`) ? file : `file:${file}?immutable=1`, { readOnly: true })
    try {
      for (const row of db.prepare("SELECT step_payload FROM steps WHERE step_type = 23 ORDER BY idx DESC").iterate()) {
        const checkpoint = decodeCheckpoint(row.step_payload as Uint8Array)
        if (checkpoint) return checkpoint
      }
      return undefined
    } finally {
      db.close()
    }
  } catch (err) {
    console.warn(`[antigravity-acp] could not read agy's checkpoint in ${file}`, err)
    return undefined
  }
}

/** Undefined for a stripped checkpoint, a row without field 30. */
function decodeCheckpoint(payload: Uint8Array): AgyCheckpoint | undefined {
  const body = fields(payload).find(([number, value]) => number === 30 && value instanceof Uint8Array)?.[1]
  if (!(body instanceof Uint8Array)) return undefined
  const checkpoint = fields(body)
  const value = (number: number) => checkpoint.find(([n]) => n === number)?.[1]
  const summary = value(5)
  const end = value(12)
  const id = value(28)
  if (!(summary instanceof Uint8Array) || typeof end !== "number" || !(id instanceof Uint8Array)) {
    throw new Error("checkpoint without its summary, end or id")
  }
  const requests = checkpoint.flatMap(([number, item]) => {
    if (number !== 30) return []
    const message = item instanceof Uint8Array ? fields(item).find(([n]) => n === 1)?.[1] : undefined
    if (!(message instanceof Uint8Array)) throw new Error("user request without its message")
    return [message]
  })
  const decoder = new TextDecoder()
  const share = Math.floor(REQUESTS_BYTES / requests.length)
  const listed = requests.map((message, index) => {
    const head = decoder.decode(message.subarray(0, share))
    return `${index + 1}. ${message.length > share ? `${head}<truncated ${message.length - share} bytes>` : head}`
  })
  return {
    id: decoder.decode(id),
    end,
    text: ["# User Requests", ...listed, "", decoder.decode(summary)].join("\n"),
  }
}

/** The varint and length-delimited fields of a protobuf message, in order; fixed-size fields are skipped. */
function fields(bytes: Uint8Array): Array<[number, number | Uint8Array]> {
  const out: Array<[number, number | Uint8Array]> = []
  let at = 0
  const take = (length: number) => {
    if (at + length > bytes.length) throw new Error("truncated protobuf field")
    at += length
    return bytes.subarray(at - length, at)
  }
  const varint = () => {
    let value = 0
    for (let scale = 1; ; scale *= 128) {
      const byte = take(1)[0]
      value += (byte & 0x7f) * scale
      if (byte < 0x80) return value
    }
  }
  while (at < bytes.length) {
    const key = varint()
    const number = Math.floor(key / 8)
    const wire = key % 8
    if (wire === 0) out.push([number, varint()])
    else if (wire === 2) out.push([number, take(varint())])
    else if (wire === 1) take(8)
    else if (wire === 5) take(4)
    else throw new Error(`unsupported protobuf wire type ${wire}`)
  }
  return out
}
