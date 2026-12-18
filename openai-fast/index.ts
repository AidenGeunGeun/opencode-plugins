import type { Plugin } from "@opencode/plugin/promise/plugin"

const supported = /^gpt-(?:5\.6-(?:sol|terra|luna)|6(?:\.\d+)?-(?:astra|sol|terra|luna))$/
const ultrafast = /^gpt-(?:6-astra|6\.1-sol|6\.2-(?:astra|sol))$/
const codex = "https://chatgpt.com/backend-api/codex"
const publicAPI = "https://api.openai.com/v1"

const plugin = {
  id: "opencode-openai-fast",
  async setup(context) {
    if (context.options.ultrafast !== undefined && typeof context.options.ultrafast !== "boolean")
      throw new Error("openai-fast: the ultrafast option must be a boolean")
    const catalog = await context.model.transform((draft) => {
      const provider = draft.provider.get("openai")
      const legacy = provider?.provider.settings?.baseURL === codex
      // SIWC and API keys share a URL; only the account-bound OAuth catalog is eligible.
      const sharing =
        provider?.provider.settings?.baseURL === publicAPI &&
        provider.sourceConnection?.type === "credential" &&
        provider.sourceConnection.method === "oauth"
      if (!legacy && !sharing) return
      for (const model of draft.list("openai")) {
        if (!model.enabled || !supported.test(String(model.id))) continue
        const modes = [
          ...(legacy ? [{ suffix: "fast", name: "Fast", tier: "priority" }] : []),
          ...(context.options.ultrafast === true && ultrafast.test(String(model.id))
            ? [{ suffix: "ultrafast", name: "Ultrafast", tier: "ultrafast" }]
            : []),
        ]
        for (const mode of modes) {
          const id = `${model.id}-${mode.suffix}`
          if (draft.get("openai", id)) continue
          draft.update("openai", id, (alias) => {
            Object.assign(alias, structuredClone(model))
            alias.name = `${model.name} ${mode.name}`
            alias.body = { ...alias.body, service_tier: mode.tier }
            alias.variants = alias.variants.map((variant) => ({
              ...variant,
              body: { ...variant.body, service_tier: mode.tier },
            }))
          })
        }
      }
    })
    const request = await context.session.hook(
      "model.request",
      async (event) => {
        if (event.baseURL !== codex) return
        const tier =
          event.model.id.endsWith("-ultrafast") && ultrafast.test(event.model.id.slice(0, -10))
            ? "ultrafast"
            : event.model.id.endsWith("-fast") && supported.test(event.model.id.slice(0, -5))
              ? "priority"
              : undefined
        if (!tier) return
        // Config overlays run after catalog transforms and can supply cold-start models.
        const models = await context.model.list()
        const model = models.data.find(
          (model) => model.providerID === event.model.providerID && model.id === event.model.id,
        )
        if (model) event.headers["x-codex-routing-hint"] = `model=${model.modelID};tier=${tier}`
      },
      { providerID: "openai" },
    )
    return async () => {
      await Promise.all([catalog.dispose(), request.dispose()])
    }
  },
} satisfies Plugin

export default plugin
