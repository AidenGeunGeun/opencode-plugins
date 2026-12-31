import type { Plugin } from "@opencode/plugin/promise/plugin"
import { Database } from "bun:sqlite"
import os from "node:os"
import path from "node:path"
import { antigravityID, cacheUsage, type CacheWindow } from "./cache"
import { anthropic, antigravity, codex, type Window } from "./sources"
import { createTokens, summarize, type Names } from "./tokens"

// Serves subscription quota to the Desktop composer over plugin RPC, so OAuth tokens never leave the server, and token
// usage from the OpenCode database to the Desktop Settings page in `gui/settings.js`.
// OpenCode runs one instance per folder, but a quota belongs to the account, so all of them share the last figures in plugin
// storage. Codex and agy are asked at most once per interval, failures included, and the last figures stay up meanwhile.
const ttlMs = 5 * 60_000
const isClaude = (providerID: string) => providerID === "anthropic" || providerID.startsWith("anthropic-")

type Usage = { windows: Window[]; fetchedAt: number }

const plugin = {
  id: "opencode-usage-limits",
  async setup(context) {
    const homes = parseHomes(context.options.codexHomes)
    const binary = typeof context.options.codex === "string" ? context.options.codex : "codex"
    const agy = typeof context.options.agy === "string" ? context.options.agy : "agy"
    // OpenCode's data directory: the database, read only, and the token rollup under plugin storage.
    const data = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "opencode")
    const tokens = createTokens({
      database: path.join(data, "opencode.db"),
      file: path.join(data, "storage", "plugin", "usage-limits", "tokens.json"),
    })

    const load = async (providerID: string): Promise<Usage | null> => {
      const home = homes[providerID]
      if (home) return { windows: await codex(binary, home), fetchedAt: Date.now() }
      if (providerID === antigravityID) return { windows: await antigravity(agy), fetchedAt: Date.now() }
      return null
    }

    // The last figures of an account. A window past its reset no longer describes it.
    const last = async (providerID: string): Promise<Usage | null> => {
      const usage = (await context.storage.get(providerID)) as Usage | undefined
      const windows = usage?.windows.filter((window) => window.resetsAt * 1000 > Date.now()) ?? []
      return usage && windows.length > 0 ? { ...usage, windows } : null
    }

    const refresh = async (providerID: string) => {
      try {
        const usage = await load(providerID)
        if (usage) await context.storage.set(providerID, usage)
      } catch (error) {
        console.warn(`usage-limits: ${providerID}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    // Claude's figures come with its responses, below. The others are asked here.
    const read = async (providerID: string) => {
      const usage = await last(providerID)
      if (isClaude(providerID)) return usage
      const asked = `asked:${providerID}`
      if (Date.now() - (((await context.storage.get(asked)) as number | undefined) ?? 0) < ttlMs) return usage
      await context.storage.set(asked, Date.now())
      const refreshed = refresh(providerID)
      if (usage) return usage
      await refreshed
      return last(providerID)
    }

    const names = async (): Promise<Names> => {
      const [models, providers] = await Promise.all([
        context.model.list().catch(() => ({ data: [] })),
        context.provider.list().catch(() => ({ data: [] })),
      ])
      return {
        providers: new Map(providers.data.map((provider) => [provider.id, provider.name])),
        models: new Map(models.data.map((model) => [`${model.providerID}/${model.id}`, model.name])),
      }
    }

    const responses = await context.session.hook("http.response", (event) => {
      const providerID = event.model.providerID
      if (!isClaude(providerID)) return
      const windows = anthropic(event.response.headers)
      if (windows.length === 0) return
      // Not awaited, so a storage failure never reaches the model's response.
      void context.storage
        .set(providerID, { windows, fetchedAt: Date.now() })
        .catch((error: unknown) => console.warn(`usage-limits: ${providerID}: ${String(error)}`))
    })

    const count = { type: "integer", minimum: 0 }
    const registration = await context.rpc.register(
      {
        id: "usage-limits",
        methods: {
          read: {
            input: { type: "object", properties: { providerID: { type: "string" } }, required: ["providerID"] },
            output: {},
          },
          list: { input: {}, output: {} },
          tokens: { input: {}, output: {} },
          cache: {
            input: {
              type: "object",
              properties: {
                sessionID: { type: "string" },
                throughSeq: count,
                messageID: { type: "string" },
                input: count,
                cacheRead: count,
                cacheWrite: count,
              },
              required: ["sessionID", "throughSeq", "messageID", "input", "cacheRead", "cacheWrite"],
            },
            output: {},
          },
        },
        events: {},
      },
      {
        read: async (input) => read((input as { providerID: string }).providerID),
        cache: async (input) => {
          const filename = process.env.OPENCODE_DB ?? "opencode.db"
          if (filename === ":memory:") return null
          using db = new Database(path.resolve(data, filename), { readonly: true })
          return cacheUsage(db, input as CacheWindow)
        },
        // Every account with a quota source, in display order, skipping ones that return no data.
        list: async () => {
          const providers = await context.provider.list().catch(() => ({ data: [] }))
          const ids = providers.data.map((provider) => provider.id)
          const providerIDs = [...ids.filter(isClaude), ...Object.keys(homes), ...ids.filter((id) => id === antigravityID)]
          const results = await Promise.all(providerIDs.map(async (providerID) => ({ providerID, usage: await read(providerID) })))
          return results.filter((result) => result.usage !== null)
        },
        // Token usage by period and model. While the first backfill runs, answers within two seconds with its progress,
        // so the page asks again instead of holding one request open for the whole backfill.
        tokens: async () => {
          const days = await Promise.race([tokens.refresh(), Bun.sleep(2_000).then(() => undefined)])
          if (!days) return { status: "loading", progress: tokens.progress() }
          return { status: "ready", ...summarize(days, Date.now(), await names()) }
        },
      },
    )

    return async () => {
      tokens.dispose()
      await Promise.all([responses.dispose(), registration.dispose()])
    }
  },
} satisfies Plugin

export default plugin

function parseHomes(value: unknown): Record<string, string> {
  if (value === undefined) return {}
  if (typeof value !== "object" || value === null || Object.values(value).some((home) => typeof home !== "string"))
    throw new Error("usage-limits: codexHomes must map provider IDs to CODEX_HOME paths")
  return value as Record<string, string>
}
