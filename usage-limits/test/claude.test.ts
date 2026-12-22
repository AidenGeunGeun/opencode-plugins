import { expect, test } from "bun:test"
import plugin from "../index"

type Handlers = { list: (input: object) => Promise<{ providerID: string; usage: { windows: object[] } }[]> }

// One plugin instance per open project, all sharing the server's plugin storage.
async function open(storage: Map<string, unknown>) {
  let respond = (_event: object) => {}
  let handlers = {} as Handlers
  const registration = { dispose: async () => {} }
  await plugin.setup({
    options: {},
    provider: { list: async () => ({ data: [{ id: "anthropic" }, { id: "anthropic-2" }] }) },
    storage: { get: async (key: string) => storage.get(key), set: async (key: string, value: unknown) => void storage.set(key, value) },
    session: { hook: async (_name: string, callback: typeof respond) => ((respond = callback), registration) },
    rpc: { register: async (_definition: object, value: Handlers) => ((handlers = value), registration) },
  } as unknown as Parameters<typeof plugin.setup>[0])
  return {
    list: () => handlers.list({}),
    respond: (providerID: string, headers: Record<string, string>) =>
      respond({ model: { providerID }, response: new Response("", { headers }) }),
  }
}

const hour = 3600
const now = () => Math.floor(Date.now() / 1000)
const reported = (label: string, used: string, resetsAt: number) => ({
  [`anthropic-ratelimit-unified-${label}-utilization`]: used,
  [`anthropic-ratelimit-unified-${label}-reset`]: String(resetsAt),
})

test("a Claude account keeps showing its last reported quota in every project", async () => {
  const storage = new Map<string, unknown>()
  const [first, second] = [await open(storage), await open(storage)]
  const weekly = now() + 100 * hour

  first.respond("anthropic-2", { ...reported("5h", "0.5", now() + hour), ...reported("7d", "0.25", weekly) })
  first.respond("anthropic-2", reported("7d", "0.75", weekly))
  first.respond("anthropic-2", {})

  expect(await second.list()).toMatchObject([
    { providerID: "anthropic-2", usage: { windows: [{ label: "7d", usedPercent: 75, resetsAt: weekly }] } },
  ])
})

test("drops a Claude window once it has reset", async () => {
  const project = await open(new Map())
  project.respond("anthropic", { ...reported("5h", "1", now() - 1), ...reported("7d", "0.5", now() + hour) })
  project.respond("anthropic-2", reported("7d", "0.5", now() - 1))

  expect((await project.list()).map((account) => [account.providerID, account.usage.windows.length])).toEqual([["anthropic", 1]])
})
