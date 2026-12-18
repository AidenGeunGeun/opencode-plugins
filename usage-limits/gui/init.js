const plugin = require("@opencode/plugin")

module.exports = plugin.defineWindow((ctx) => {
  require("./quota")(ctx)
  require("./settings")(ctx)
})
