/** @param {WindowContext} ctx */
module.exports = function quota(ctx) {
  const { Server, Servers, Store, System, Models, I18n } = ctx.services
  const selected = Store.Value("provider", "")
  const changed = ctx.CreateSignal()
  const feeds = new Map()
  const current = () => Servers.Current() || "local"

  function stop(feed) {
    feed.poll?.cancel()
    feed.poll = undefined
  }

  function refresh(feed) {
    stop(feed)
    const poll = task.defer(async () => {
      const accounts = await load(Server, feed.scope).catch(() => feed.accounts)
      if (feed.poll !== poll) return
      feed.accounts = accounts
      feed.poll = task.delay(60, () => refresh(feed))
      changed.Fire()
    })
    feed.poll = poll
  }

  Server.Connected.Connect((up) => {
    const feed = feeds.get(current())
    if (!feed) return
    if (up && feed.wasDisconnected) refresh(feed)
    feed.wasDisconnected = !up
  })
  Server.OnEvent("plugin.updated", { server: "*" }).Connect((ev) => {
    const feed = feeds.get(ev.serverId)
    const directory = ev.directory || ev.data?.eventLocation?.directory
    if (feed && (!directory || directory === feed.scope.directory)) refresh(feed)
  })

  let minute
  function tick() {
    changed.Fire()
    minute = task.delay(60, tick)
  }
  ctx.Disposing.Connect(() => {
    minute?.cancel()
    feeds.forEach(stop)
  })

  function choice(directory) {
    if (!directory) return
    const server = current()
    let feed = feeds.get(server)
    if (feed?.scope.directory !== directory) {
      if (feed) stop(feed)
      // The quota belongs to the account, so the pill keeps showing it while another folder loads.
      feed = { scope: { server, directory }, accounts: feed?.accounts ?? [], wasDisconnected: feed?.wasDisconnected }
      feeds.set(server, feed)
      refresh(feed)
    }
    changed.Version()
    const accounts = feed.accounts
    if (!accounts.length) return
    const index = Math.max(0, accounts.findIndex((a) => a.providerID === selected.Get()))
    return { account: accounts[index], next: accounts[(index + 1) % accounts.length], count: accounts.length }
  }

  ctx.AddComposerPill({
    id: "quota",
    order: 30,
    draft: true,
    show(props) {
      const item = choice(props.directory)
      if (!item) return null
      if (!minute) minute = task.delay(60, tick)
      const { providerID, providerName, usage } = item.account
      const provider = providerName || Models.List().find((m) => m.providerId === providerID)?.providerName || providerID
      const now = System.Now()
      /** @type {ComposerPillSegment[]} */
      const segments = []
      for (const window of usage.windows) {
        const left = Math.max(0, Math.round(100 - window.usedPercent))
        if (segments.length) segments.push({ text: "|", tone: "faint" })
        segments.push(
          { text: window.label, tone: "base" },
          { text: `${left}%`, tone: left >= 50 ? "success" : left >= 20 ? "warning" : "danger" },
          { text: until(window.resetsAt, now), tone: "faint" },
        )
      }
      return {
        icon: providerIcon(providerID),
        iconHover: true,
        segments,
        label: segments.map((s) => s.text).join(" "),
        title: I18n.T(item.count > 1 ? "quota.switch" : "quota.account", { provider }),
      }
    },
    run(props) {
      const item = choice(props.directory)
      if (!item || item.count < 2) return
      selected.Set(item.next.providerID)
      changed.Fire()
    },
  })
}

/** @param {ServerService} server @param {ServerRequestOptions} scope */
async function load(server, scope) {
  const plugins = await server.RequestAsync("GET", "/api/plugin", undefined, scope)
  if (!plugins.ok) throw Error(`Plugin list: ${plugins.status}`)
  if (!Array.isArray(plugins.json?.data) || !plugins.json.data.some((p) =>
    p?.id === "opencode-usage-limits" && p.state?.status === "active")) throw Error("Quota: not loaded in this folder yet")
  const result = await server.RpcAsync("usage-limits", "list", {}, scope)
  if (!result.ok) throw Error(`Quota: ${result.status}`)
  const list = result.json?.output
  if (!Array.isArray(list) || !list.every((a) => typeof a?.providerID === "string" &&
    Array.isArray(a.usage?.windows) && a.usage.windows.every((w) =>
      typeof w?.label === "string" && Number.isFinite(w.resetsAt) && Number.isFinite(w.usedPercent)))) return []
  const accounts = list.filter((a) => a.usage.windows.length)
  if (!accounts.length) return []
  const providers = await server.RequestAsync("GET", "/api/provider", undefined, scope).catch(() => null)
  const names = new Map()
  if (providers?.ok && Array.isArray(providers.json?.data)) {
    for (const p of providers.json.data) if (typeof p?.name === "string") names.set(p.id, p.name)
  }
  return accounts.map((a) => ({ ...a, providerName: names.get(a.providerID) }))
}

function providerIcon(id) {
  if (id.startsWith("anthropic") || id.includes("claude")) return "anthropic"
  if (id.startsWith("openai") || id.includes("codex")) return "openai"
  if (id.startsWith("antigravity") || id.startsWith("google") || id.includes("gemini")) return "google"
  return "fallback"
}

function until(seconds, now) {
  const minutes = Math.max(0, Math.floor((seconds * 1000 - now) / 60000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  if (days > 0) return `${days}d${hours}h`
  if (hours > 0) return `${hours}h${minutes % 60}m`
  return `${minutes}m`
}
