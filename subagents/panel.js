const ui = require("@opencode/ui")

/** @param {View} view @param {PanelProps} props @param {I18nService} i18n */
module.exports = function panel(view, props, model, select, i18n) {
  const page = model.read(props.sessionId)
  const root = model.root(page)
  const rows = []
  if (root !== page.sid) {
    const label = i18n.T("main")
    rows.push(ui.row({
      key: "main", w: "full", h: 36, align: "center", gap: 8, px: 12, radius: 6, hover: "surface-hover",
      role: "button", label, focusable: true, onPress: () => select(page.server, root),
    }, [
      ui.icon("arrow-left", { size: 16, color: "icon-weak" }),
      ui.text(label, { color: "text-muted", truncate: true }),
    ]))
  }
  for (const child of page.rows) {
    const title = child.title || i18n.T("untitled")
    const agent = child.agent ? child.agent[0].toUpperCase() + child.agent.slice(1) : i18n.T("agent")
    const version = JSON.stringify([page.server, title, agent, child.status, view.dark])
    rows.push(view.Memo(child.id, version, () => ui.row({
      key: child.id, w: "full", minH: 44, gap: 10, px: 12, py: 6, radius: 6, align: "center", hover: "surface-hover",
      role: "button", label: title, focusable: true, onPress: () => select(page.server, child.id),
    }, [
      ui.row({ w: 16, h: 16, center: true }, [icon(child.status)]),
      ui.col({ minW: 0, grow: 1, shrink: true, gap: 0 }, [
        ui.text(title, { lineHeight: 18, truncate: true, dir: "auto" }),
        ui.text(agent, { size: 12, lineHeight: 16, color: "text-faint", truncate: true, dir: "auto" }),
      ]),
    ])))
  }
  if (page.state === "loading") {
    rows.push(ui.row({ role: "status", h: 36, px: 12, align: "center" }, [ui.shimmer(i18n.T("loading"))]))
  } else if (page.state === "failed") {
    rows.push(ui.row({ gap: 12, px: 12, py: 8, align: "center" }, [
      ui.text(i18n.T("failed"), { color: "text-muted" }),
      ui.button({ key: "retry", text: i18n.T("retry"), size: "small", variant: "ghost", onPress: () => model.retry(page) }),
    ]))
  } else if (!page.rows.length) {
    rows.push(ui.text(i18n.T("empty"), { w: "full", px: 12, py: 32, textAlign: "center", wrap: true, color: "text-muted" }))
  }
  return ui.col({ w: "full", h: "full", fill: "bg-base", scrollY: true }, [
    ui.col({ w: "full", gap: 2, px: 8, pt: 8, pb: 32 }, rows),
  ])
}

function icon(status) {
  if (status === "running") return ui.loader({ size: 14, w: 14, h: 14 })
  if (status === "succeeded") return ui.icon("circle-check", { size: 16, color: "status-success" })
  if (status === "failed") return ui.icon("circle-x", { size: 16, color: "status-danger" })
  if (status === "interrupted") return ui.icon("stop", { size: 16, color: "icon-weak" })
  return ui.icon("task", { size: 16, color: "icon-weak" })
}
