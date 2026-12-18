import type { Plugin } from "@opencode/plugin/promise/plugin"

type Context = Parameters<Plugin["setup"]>[0]

const plugin = {
  id: "opencode-tavily-advanced",
  async setup(context) {
    const registration = await context.websearch.transform((editor) => {
      editor.add({
        id: "tavily-advanced",
        name: "Tavily Advanced",
        // A pinned provider never fails over in core, so a failed Tavily search (credits used up, outage) falls back
        // to Firecrawl here when a Firecrawl key is connected.
        execute: async (input, search) => {
          const signal = AbortSignal.any([search.signal, AbortSignal.timeout(40_000)])
          try {
            return await tavily(input.query, await apiKey(context, "tavily"), signal)
          } catch (error) {
            const key = search.signal.aborted ? undefined : await apiKey(context, "firecrawl").catch(() => undefined)
            if (!key) throw error
            return firecrawl(input.query, key, AbortSignal.any([search.signal, AbortSignal.timeout(40_000)]))
          }
        },
      })
    })
    return () => registration.dispose()
  },
} satisfies Plugin

export default plugin

// Reuses keys connected to OpenCode's built-in integrations, so each service has one key to manage.
async function apiKey(context: Context, integrationID: string) {
  const connection = await context.integration.connection.active(integrationID)
  const credential = connection && (await context.integration.connection.resolve(connection))
  if (credential?.type !== "key") throw new Error(`Connect a ${integrationID} API key.`)
  return credential.key
}

async function tavily(query: string, key: string, signal: AbortSignal) {
  const response = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    // Advanced depth costs 2 credits per search instead of 1, for the most relevant snippets.
    body: JSON.stringify({
      query,
      search_depth: "advanced",
      chunks_per_source: 3,
      max_results: 8,
      include_published_date: true,
    }),
    signal,
  })
  if (!response.ok) throw new Error(`Tavily search failed (HTTP ${response.status}): ${await response.text()}`)
  const body: {
    results: { url: string; title: string; content: string; published_date?: string | null }[]
  } = await response.json()
  return body.results.map((item) => {
    // Tavily sends a date string such as "Tue, 11 Mar 2025 17:00:00 GMT", or null when it finds none. Core rejects
    // the whole search if `published` is not a finite number, so an unparsable date is dropped.
    const published = Date.parse(item.published_date ?? "")
    return {
      url: item.url,
      title: item.title,
      content: item.content,
      time: Number.isFinite(published) ? { published } : {},
    }
  })
}

// Costs 2 credits per search; `description` carries query-relevant page highlights by default.
async function firecrawl(query: string, key: string, signal: AbortSignal) {
  const response = await fetch("https://api.firecrawl.dev/v2/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, limit: 8 }),
    signal,
  })
  if (!response.ok) throw new Error(`Firecrawl search failed (HTTP ${response.status}): ${await response.text()}`)
  const body: { data: { web?: { url: string; title?: string | null; description?: string | null }[] } } =
    await response.json()
  return (body.data.web ?? []).map((item) => ({
    url: item.url,
    ...(item.title ? { title: item.title } : {}),
    ...(item.description ? { content: item.description } : {}),
    time: {},
  }))
}
