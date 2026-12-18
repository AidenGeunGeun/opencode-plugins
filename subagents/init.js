const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const panel = require("./panel")

module.exports = plugin.defineWindow((ctx) => {
  const { Layout, Sessions, Tabs, Toast, I18n } = ctx.services
  const model = require("./model")(ctx)
  const title = I18n.T("tab.title")
  const open = () => Layout.OpenPanel("main")
  const enabled = () => !Layout.Narrow() && !!Sessions.Routed()
  let followed

  function select(server, sessionId) {
    followed = { server, sessionId }
    if (Tabs.Open({ server, sessionId })) return
    followed = undefined
    Toast.Error(I18n.T("failed"))
  }
  Sessions.RoutedChanged.Connect((session) => {
    if (!followed || !session || followed.sessionId !== session.id || followed.server !== session.serverId) return
    followed = undefined
    open()
  })

  ctx.AddPanel({
    id: "main",
    title,
    icon: "task",
    launcher: false,
    closed: { title, icon: "task" },
    tabTitle(sid) {
      const count = model.running(sid)
      return count ? `${title} ${count}` : title
    },
    label(view, props) {
      const count = model.running(props.sessionId)
      return ui.row({ gap: 6, align: "center" }, [
        ui.icon("task", { size: 16 }),
        ui.text(title),
        count > 0 && ui.text(count, { color: "text-faint", tabular: true }),
      ])
    },
    render: (view, props) => panel(view, props, model, select, I18n),
    onClose: (props) => model.close(props.sessionId),
  })
  ctx.AddMenuItem({
    menu: "session.panel",
    id: "show",
    title,
    icon: "task",
    keybind: "subagents.show",
    order: 30,
    when: enabled,
    opened: (sid) => Layout.PanelState("main", sid) !== "closed",
    run: open,
  })
  ctx.AddCommand({
    id: "show",
    title: I18n.T("command.title"),
    description: I18n.T("command.description"),
    group: I18n.T("command.category.view"),
    section: "session",
    slash: { name: "subagents" },
    enabled,
    requiresSession: true,
    bind: "mod+shift+g",
    run: open,
  })
})
