const lifecycle = new Set([
  "session.created", "session.updated", "session.renamed", "session.agent.selected", "session.archived", "session.unarchived",
  "session.deleted", "session.execution.started", "session.execution.succeeded", "session.execution.failed",
  "session.execution.interrupted", "session.idle",
])

/** @param {WindowContext} ctx */
module.exports = function model(ctx) {
  const { Server, Servers, Sessions } = ctx.services
  const pages = new Map()
  const changed = ctx.CreateSignal()
  const current = () => Servers.Current() || "local"
  const key = (sid) => `${current()}\n${sid}`

  function refresh(page) {
    if (page.request) {
      page.again = true
      return
    }
    if (page.state === "failed") page.state = "loading"
    page.request = task.defer(async () => {
      try {
        const rows = await children(Server, page.server, page.sid)
        if (pages.get(page.key) !== page) return
        page.rows = rows
        page.state = "loaded"
      } catch {
        if (pages.get(page.key) !== page) return
        page.state = "failed"
      }
      page.request = undefined
      changed.Fire()
      if (page.again) {
        page.again = false
        refresh(page)
      }
    })
  }

  Server.OnEvent("session.", { server: "*" }).Connect((event) => {
    if (!lifecycle.has(event.type)) return
    const id = event.data?.sessionID
    const parent = event.data?.parentID
    for (const page of pages.values()) {
      if (page.server !== event.serverId) continue
      if (parent && parent !== page.sid) continue
      if (parent || page.request || event.type === "session.unarchived" || page.rows.some((r) => r.id === id)) refresh(page)
    }
  })
  Server.Connected.Connect((up) => {
    if (up) for (const page of pages.values()) if (page.server === current()) refresh(page)
  })
  ctx.Disposing.Connect(() => {
    for (const page of pages.values()) page.request?.cancel()
    pages.clear()
  })

  return {
    read(sid) {
      changed.Version()
      const id = key(sid)
      if (!pages.has(id)) {
        const page = { key: id, server: current(), sid, state: "loading", rows: [] }
        pages.set(id, page)
        refresh(page)
      }
      return pages.get(id)
    },
    running(sid) {
      changed.Version()
      return pages.get(key(sid))?.rows.filter((r) => r.status === "running").length || 0
    },
    close(sid) {
      const id = key(sid)
      pages.get(id)?.request?.cancel()
      pages.delete(id)
    },
    retry(page) {
      refresh(page)
      changed.Fire()
    },
    root(page) {
      const byId = new Map(Sessions.List({ server: page.server }).map((s) => [s.id, s]))
      let id = page.sid
      const seen = new Set()
      while (!seen.has(id)) {
        seen.add(id)
        const parent = (byId.get(id) || Sessions.Get(id, page.server))?.parentId
        if (!parent) break
        id = parent
      }
      return id
    },
  }
}

/** @param {ServerService} api */
async function children(api, server, sid) {
  async function get(path) {
    const response = await api.RequestAsync("GET", path, undefined, { server })
    if (!response.ok) throw Error(`Session request: ${response.status}`)
    return response.json
  }
  const rows = []
  let path = `/api/session?parentID=${api.EncodeUri(sid)}&archived=false&order=desc&limit=200`
  while (path) {
    const json = await get(path)
    if (!Array.isArray(json?.data)) throw Error("Invalid session list")
    for (const row of json.data) {
      if (row.parentID === sid && !row.time.archived) rows.push(row)
    }
    const next = json.cursor?.next
    path = next ? `/api/session?cursor=${api.EncodeUri(next)}&limit=200` : ""
  }
  const active = (await get("/api/session/active")).data
  if (!active || typeof active !== "object" || Array.isArray(active)) throw Error("Invalid active sessions")
  return rows.sort((a, b) => b.time.created - a.time.created)
    .map((row) => ({ ...row, status: active[row.id] ? "running" : row.outcome }))
}
