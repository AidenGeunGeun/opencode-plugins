import { expect, test } from "bun:test"
import path from "node:path"
import { AcpProcess, type AcpPermissionOutcome } from "../src/acp-client.js"

test("a prompt agy refuses while it waits for an answer goes again after the answer", async () => {
  const asked = Promise.withResolvers<void>()
  const refused = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<AcpPermissionOutcome>()
  const proc = new AcpProcess({
    cwd: import.meta.dir,
    binaryPath: path.join(import.meta.dir, "fake-agy"),
    onPermissionRequest: () => {
      asked.resolve()
      return answer.promise
    },
    onUpdate: () => refused.resolve(),
  })
  try {
    void proc.prompt("s", [{ type: "text", text: "first" }]).catch(() => {})
    await asked.promise
    const second = proc.prompt("s", [{ type: "text", text: "second" }])
    await refused.promise
    answer.resolve({ outcome: "selected", optionId: "allow" })

    expect(await second).toEqual({
      stopReason: "end_turn",
      seen: ["took first", "refused second", "answer", "took second"],
    })
  } finally {
    await proc.dispose()
  }
})
