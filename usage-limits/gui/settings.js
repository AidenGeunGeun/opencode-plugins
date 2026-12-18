const ui = require("@opencode/ui")
const periods = ["week", "month", "all"]

/** @param {WindowContext} ctx */
module.exports = function settings(ctx) {
  const { Server, Servers, Layout, I18n } = ctx.services
  const changed = ctx.CreateSignal()
  const title = I18n.T("usage.title")
  let period = "month"
  let page

  function close() {
    page?.request?.cancel()
    page?.heartbeat?.cancel()
    page = undefined
  }
  ctx.Disposing.Connect(close)

  // Rune caches Settings even across reopen and has no page-close hook. A visible render
  // acknowledges the probe. Check idle pages less often; don't poll the RPC once loaded.
  function heartbeat() {
    page.visible = false
    changed.Fire()
    page.heartbeat = task.delay(0.5, () => {
      if (!page.visible) {
        close()
        changed.Fire()
        return
      }
      if (page.reply.status === "loading") return heartbeat()
      page.heartbeat = task.delay(4.5, heartbeat)
    })
  }

  async function load(current) {
    try {
      const res = await Server.RpcAsync("usage-limits", "tokens", {}, { server: current.server })
      current.reply = res.ok && valid(res.json?.output) ? res.json.output : { status: "error" }
    } catch {
      current.reply = { status: "error" }
    }
    current.request = undefined
    if (page === current) changed.Fire()
  }

  ctx.AddSettingsPage({
    id: "usage",
    title,
    icon: "window-analytics",
    entries: [{ id: "usage", title, keywords: "tokens usage models cache input output" }],
    renderActions() {
      changed.Version()
      const ready = page?.reply.status === "ready"
      return ui.frame({
        direction: "row", role: "group", label: title, h: 28, radius: 6, offset: { y: -4 },
        fill: "surface-1", border: "border-base", borderWidth: 0.5, opacity: ready ? 1 : 0.45,
      }, periods.map((id) => {
        const selected = period === id
        const text = I18n.T(`period.${id}`)
        return ui.frame({
          key: id, role: "radio", label: text, selected, disabled: !ready, focusable: ready,
          h: 28, radius: 6, hoverGroup: ready,
          onPress: ready ? () => {
            period = id
            changed.Fire()
          } : undefined,
        }, [ui.frame({
          px: 12, h: 28, radius: 6, center: true, fill: selected ? "bg-base" : undefined,
          border: selected ? "border-strong" : undefined, borderWidth: 0.5,
        }, [ui.text(text, { weight: 440, tracking: -0.04, color: selected ? "text-chrome" : "text-muted", hoverGroupColor: "text-chrome" })])])
      }))
    },
    render(view) {
      changed.Version()
      const server = Servers.Current() || "local"
      if (page?.server !== server) {
        close()
        period = "month"
        page = { server, reply: { status: "loading" }, heartbeat: task.delay(0.5, heartbeat) }
      }
      const reply = page.reply
      if (!page.visible && reply.status === "loading" && !page.request) page.request = task.defer(load, page)
      page.visible = true
      if (reply.status === "ready") return dashboard(view, I18n, Layout.Narrow(), reply[period])
      return ui.row({ w: "full", py: 96, gap: 8, center: true, role: "status" }, reply.status === "loading"
        ? [ui.loader({ size: 16 }), reply.progress !== undefined && ui.text(`${Math.floor(reply.progress * 100)}%`, { color: "text-muted", tabular: true })]
        : [ui.icon("circle-exclamation", { size: 16, color: "icon-weak" }), ui.text(I18n.T("unavailable"), { color: "text-muted" })])
    },
  })
}

function valid(reply) {
  if (reply?.status === "loading") return Number.isFinite(reply.progress)
  const counts = (row) => ["input", "output", "reasoning", "cacheRead", "cacheWrite", "steps"].every((k) => Number.isFinite(row?.[k]))
  return reply?.status === "ready" && periods.every((id) => {
    const data = reply[id]
    return counts(data?.totals) && Array.isArray(data.models) && data.models.every((m) =>
      counts(m) && ["model", "modelName", "provider", "providerName"].every((key) => typeof m[key] === "string"))
  })
}

/** @param {View} view @param {I18nService} i18n */
function dashboard(view, i18n, narrow, data) {
  const colors = view.dark ? ["#5e80fa", "#2eaf5a", "#e4429e", "#ac8833"] : ["#3250df", "#198b43", "#c83d8b", "#ac8833"]
  const kinds = ["cacheRead", "input", "cacheWrite", "output"].map((key, i) => ({
    fill: ui.hex(colors[i]), label: i18n.T(`kind.${key}`),
    value: (row) => row[key] + (key === "output" ? row.reasoning : 0),
  }))
  const sum = (row) => kinds.reduce((total, kind) => total + kind.value(row), 0)
  const decimal = (n) => i18n.Number(n, { maxFraction: 1 })
  function compact(n) {
    let unit = 0
    while (n >= 999.95 && unit < 4) {
      n /= 1000
      unit++
    }
    return decimal(n) + ["", "K", "M", "B", "T"][unit]
  }
  const swatch = (kind) => ui.box({ w: 8, h: 8, radius: 2, fill: kind.fill })
  function bar(row, scale) {
    const total = sum(row)
    const present = kinds.filter((kind) => kind.value(row) > 0)
    const drawn = present.filter((kind) => kind.value(row) / total * scale >= 0.005)
    if (!drawn.length && present.length) drawn.push(present.reduce((a, b) => a.value(row) > b.value(row) ? a : b))
    const hit = ui.row({ w: "full", py: 4 }, [
      ui.row({ w: `${Math.max(0.5, scale * 100)}%`, minW: 4, h: 8, radius: 4, gap: 2, clip: true },
        drawn.map((kind) => ui.box({ w: 0, minW: 1, h: 8, fill: kind.fill, grow: kind.value(row) }))),
    ])
    if (!present.length) return hit
    return ui.tooltip({ w: "full", side: "top", gap: 4 }, [hit,
      ui.col({ gap: 4 }, present.map((kind) => ui.row({ gap: 8, align: "center" }, [
        swatch(kind), ui.text(kind.label, { w: 80 }), ui.text(compact(kind.value(row)), { w: 58, textAlign: "end", tabular: true }),
      ]))),
    ])
  }
  const { totals, models } = data
  const total = sum(totals)
  const card = Object.freeze({ w: "full", radius: 8, fill: "surface-1", border: "border-weak", borderWidth: 0.5 })
  const label = Object.freeze({ size: 12, lineHeight: 16, weight: 440, color: "text-muted" })
  return ui.col({ w: "full", gap: 32 }, [
    ui.col(card, { key: "summary", pad: 20, gap: 16 }, [
      ui.row({ w: "full", align: "end", justify: "between" }, [
        ui.col({ gap: 6 }, [
          ui.text(i18n.T("tokens"), label),
          ui.text(compact(total), { size: 32, weight: 600, lineHeight: 36, tracking: -0.6 }),
        ]),
        ui.col({ gap: 6, align: "end" }, [
          ui.text(i18n.T("steps"), label),
          ui.text(compact(totals.steps), { size: 15, lineHeight: 20, weight: 530 }),
        ]),
      ]),
      bar(totals, 1),
      ui.row({ w: "full", cols: narrow ? 2 : 4, gap: 16, pt: 4 }, kinds.map((kind) =>
        ui.col({ gap: 4 }, [
          ui.row({ gap: 6, align: "center" }, [swatch(kind), ui.text(kind.label, label)]),
          ui.text(compact(kind.value(totals)), { weight: 530 }),
          ui.text(`${decimal(total ? kind.value(totals) * 100 / total : 0)}%`, { size: 12, tabular: true, color: "text-faint" }),
        ]))),
    ]),
    ui.col({ key: "models", w: "full", gap: 16 }, [
      ui.text(i18n.T("models"), { role: "heading", weight: 530 }),
      ui.col(card, { px: 20 }, models.length ? models.map((row, i) => ui.frame({
        direction: "col", w: "full", pt: 14, pb: 12, gap: 6,
        border: "border-base", borderSides: [0, 0, i < models.length - 1 ? 0.5 : 0, 0],
      }, [
        ui.row({ w: "full", align: "center", gap: 8 }, [
          ui.text(row.modelName, { weight: 530, truncate: true, minW: 0, shrink: true, dir: "auto" }),
          ui.text(row.providerName, label, { truncate: true, shrink: true, minW: 0, dir: "auto" }),
          ui.spacer({ grow: 1 }),
          ui.text(compact(sum(row)), { weight: 530, tabular: true }),
        ]),
        bar(row, sum(row) / Math.max(1, sum(models[0]))),
      ])) : [ui.text(i18n.T("empty"), { py: 20, color: "text-muted" })]),
    ]),
  ])
}
