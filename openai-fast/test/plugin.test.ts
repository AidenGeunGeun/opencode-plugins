import { expect, test } from "bun:test"
import type { ModelEditor } from "@opencode/plugin/promise/model"
import type { ProviderRecord } from "@opencode/plugin/promise/provider"
import type { ModelHookOptions } from "@opencode/plugin/promise/registration"
import type { SessionModelRequest } from "@opencode/plugin/promise/session"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import type { Types } from "effect"
import plugin from "../index"

const subscription = "https://chatgpt.com/backend-api/codex"
const publicAPI = "https://api.openai.com/v1"
const current = ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-6-astra"]
const future = ["gpt-6-sol", "gpt-6-terra", "gpt-6-luna", "gpt-6.1-sol"]
const ultraID = "gpt-6.1-sol-ultrafast"
type MutableModel = Types.DeepMutable<Model.Info>
type Connection = NonNullable<ProviderRecord["sourceConnection"]>
const oauth: Connection = { type: "credential", id: "chatgpt", label: "ChatGPT", method: "oauth" }
const key: Connection = { type: "credential", id: "openai-key", label: "OpenAI API key", method: "key" }
const env: Connection = { type: "env", name: "OPENAI_API_KEY" }

function model(id: string): MutableModel {
  return {
    ...Model.Info.default(Provider.ID.openai, Model.ID.make(id)),
    name: id.toUpperCase(),
    modelID: Model.ID.make(`${id}-canonical`),
    limit: { context: 500_000, input: 372_000, output: 128_000 },
    body: { service_tier: "auto", store: false },
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: [
      { id: Model.VariantID.make("high"), body: { reasoning: { effort: "high" }, service_tier: "default" } },
      { id: Model.VariantID.make("low"), settings: { temperature: 0.2 } },
    ],
  }
}

// GPT-6.1 Sol with model-level headers/settings and an xhigh variant that already pins a tier.
function sol(): MutableModel {
  const base = model("gpt-6.1-sol")
  base.headers = { "x-model-header": "kept" }
  base.settings = { temperature: 0.4 }
  base.variants = [
    {
      id: Model.VariantID.make("xhigh"),
      body: { reasoning: { effort: "xhigh" }, service_tier: "priority" },
      headers: { "x-variant-header": "kept" },
    },
    ...base.variants,
  ]
  return base
}

function ultra(base: MutableModel): MutableModel {
  return {
    ...base,
    id: Model.ID.make(`${base.id}-ultrafast`),
    name: `${base.name} Ultrafast`,
    body: { ...base.body, service_tier: "ultrafast" },
    variants: base.variants.map((variant) => ({ ...variant, body: { ...variant.body, service_tier: "ultrafast" } })),
  }
}

function sorted(models: Map<string, MutableModel>) {
  return [...models.keys()].sort()
}

function catalog(
  items: MutableModel[],
  baseURL: string | undefined = subscription,
  present = true,
  sourceConnection?: Connection,
) {
  const models = new Map(items.map((item) => [String(item.id), item]))
  const provider = { ...Provider.Info.empty(Provider.ID.openai), settings: { baseURL } }
  const record = { provider, models, ...(sourceConnection ? { sourceConnection } : {}) }
  const draft = {
    provider: {
      get: (id: string) => (present && id === "openai" ? record : undefined),
      list: () => (present ? [record] : []),
    },
    get: (providerID: string, id: string) => (providerID === "openai" ? models.get(id) : undefined),
    list: (providerID: string) => providerID === "openai" ? [...models.values()] : [],
    update: (providerID: string, id: string, update: (item: MutableModel) => void) => {
      expect(providerID).toBe("openai")
      const item = models.get(id) ?? { ...Model.Info.default(Provider.ID.openai, Model.ID.make(id)) }
      update(item)
      item.id = Model.ID.make(id)
      item.providerID = Provider.ID.openai
      models.set(id, item)
    },
  }
  return { models, provider, draft: draft as unknown as ModelEditor }
}

function host(options: Record<string, unknown> = {}) {
  const transforms: Array<{ callback: (draft: ModelEditor) => void; disposed: boolean }> = []
  const hooks: Array<{
    name: string
    callback: (event: SessionModelRequest) => void | Promise<void>
    scope?: ModelHookOptions
    disposed: boolean
  }> = []
  const effective = { models: new Map<string, MutableModel>() }
  const context = {
    options,
    model: {
      list: async () => ({ data: [...effective.models.values()].filter((item) => item.enabled) }),
      transform: async (callback: (draft: ModelEditor) => void) => {
        const entry = { callback, disposed: false }
        transforms.push(entry)
        return {
          dispose: async () => {
            entry.disposed = true
          },
        }
      },
    },
    session: {
      hook: async (
        name: string,
        callback: (event: SessionModelRequest) => void | Promise<void>,
        scope?: ModelHookOptions,
      ) => {
        const entry = { name, callback, scope, disposed: false }
        hooks.push(entry)
        return {
          dispose: async () => {
            entry.disposed = true
          },
        }
      },
    },
  }
  return {
    transforms,
    hooks,
    effective,
    start: async () => plugin.setup(context as unknown as Parameters<typeof plugin.setup>[0]),
  }
}

async function setup(options: Record<string, unknown> = {}) {
  const { transforms, hooks, effective, start } = host(options)
  const cleanup = await start()
  return {
    hooks,
    transforms,
    cleanup,
    apply: (input: ReturnType<typeof catalog>) => {
      transforms.filter((entry) => !entry.disposed).forEach((entry) => entry.callback(input.draft))
      effective.models = input.models
      return input.models
    },
    request: async (
      id: string,
      providerID = "openai",
      headers: Record<string, string> = {},
      baseURL: string | null = subscription,
    ) => {
      const event: SessionModelRequest = {
        sessionID: Session.ID.create(),
        agent: Agent.ID.make("build"),
        model: { id: Model.ID.make(id), providerID: Provider.ID.make(providerID) },
        kind: "primary",
        baseURL: baseURL ?? undefined,
        headers,
      }
      for (const hook of hooks) {
        if (!hook.disposed && (!hook.scope?.providerID || hook.scope.providerID === providerID))
          await hook.callback(event)
      }
      return event
    },
  }
}

test("registers one OpenAI model request hook and disposes both registrations", async () => {
  const harness = await setup()
  expect(plugin.id).toBe("opencode-openai-fast")
  expect(harness.transforms).toHaveLength(1)
  expect(harness.hooks.map(({ name, scope }) => ({ name, scope }))).toEqual([
    { name: "model.request", scope: { providerID: "openai" } },
  ])
  await harness.cleanup()
  expect(harness.transforms[0].disposed).toBe(true)
  expect(harness.hooks[0].disposed).toBe(true)
})

test("keeps the native Ultrafast model's own capabilities and settings", async () => {
  const native = model(ultraID)
  const original = structuredClone(native)
  const harness = await setup({ ultrafast: true })
  harness.apply(catalog([sol(), native]))
  expect(native).toEqual(original)
})

test("adds all four current Fast models without changing base models or wire IDs", async () => {
  const harness = await setup()
  const bases = current.map(model)
  const before = structuredClone(bases)
  const models = harness.apply(catalog(bases))
  expect([...models.keys()]).toEqual([...current, ...current.map((id) => `${id}-fast`)])
  expect(bases).toEqual(before)
  for (const base of bases) {
    const fast = models.get(`${base.id}-fast`)!
    expect(fast).toEqual({
      ...base,
      id: Model.ID.make(`${base.id}-fast`),
      name: `${base.name} Fast`,
      body: { ...base.body, service_tier: "priority" },
      variants: base.variants.map((variant) => ({ ...variant, body: { ...variant.body, service_tier: "priority" } })),
    })
    expect(fast.limit).not.toBe(base.limit)
    expect(fast.variants).not.toBe(base.variants)
    expect(fast.variants[0].body?.reasoning).not.toBe(base.variants[0].body?.reasoning)
  }
})

for (const baseURL of ["https://api.openai.com/v1", "https://proxy.example/codex", "", undefined]) {
  test(`does not create aliases outside the ChatGPT route (${String(baseURL)})`, async () => {
    const harness = await setup()
    const input = catalog(current.map(model), baseURL === undefined ? "" : baseURL)
    if (baseURL === undefined) delete (input.provider.settings as { baseURL?: string }).baseURL
    expect([...harness.apply(input).keys()]).toEqual(current)
    expect((await harness.request("gpt-6-astra-fast")).headers).toEqual({})
  })
}

test("does not invent unavailable models or duplicate Fast aliases", async () => {
  const harness = await setup()
  expect(harness.apply(catalog([], subscription, false)).size).toBe(0)
  expect(harness.apply(catalog([])).size).toBe(0)
  const disabled = model("gpt-6-astra")
  disabled.enabled = false
  const items = [
    disabled,
    model("gpt-5.6-sol-fast"),
    model("gpt-5.6"),
    model("gpt-7-sol"),
    model("gpt-6-astra-preview"),
  ]
  expect([...harness.apply(catalog(items)).keys()]).toEqual(items.map((item) => String(item.id)))
})

test("adds future GPT6 Sol Terra Luna only when their enabled base exists", async () => {
  const harness = await setup()
  for (const id of future) {
    const enabled = model(id)
    expect([...harness.apply(catalog([enabled])).keys()]).toEqual([id, `${id}-fast`])
    enabled.enabled = false
    expect([...harness.apply(catalog([enabled])).keys()]).toEqual([id])
  }
})

test("routes Fast requests by canonical model ID while leaving ordinary and other providers unchanged", async () => {
  const harness = await setup()
  const available = [...current, ...future]
  harness.apply(catalog(available.map(model)))
  for (const id of available) {
    expect((await harness.request(`${id}-fast`, "openai", { accept: "application/json" })).headers).toEqual({
      accept: "application/json",
      "x-codex-routing-hint": `model=${id}-canonical;tier=priority`,
    })
    expect((await harness.request(id, "openai", { "x-codex-routing-hint": "existing" })).headers).toEqual({
      "x-codex-routing-hint": "existing",
    })
    expect((await harness.request(`${id}-fast`, "anthropic")).headers).toEqual({})
  }
  expect((await harness.request("unknown-fast")).headers).toEqual({})
})

test("reloads effective catalog values without retaining stale request models", async () => {
  const harness = await setup()
  const initial = catalog([model("gpt-6-astra")])
  harness.apply(initial)
  harness.apply(initial)
  expect([...initial.models.keys()]).toEqual(["gpt-6-astra", "gpt-6-astra-fast"])
  expect(initial.models.get("gpt-6-astra-fast")!.name).toBe("GPT-6-ASTRA Fast")
  const updated = model("gpt-6-astra")
  updated.modelID = Model.ID.make("new-wire-model")
  updated.limit.context = 999_000
  expect(harness.apply(catalog([updated])).get("gpt-6-astra-fast")!.limit.context).toBe(999_000)
  expect((await harness.request("gpt-6-astra-fast")).headers["x-codex-routing-hint"]).toBe(
    "model=new-wire-model;tier=priority",
  )
  harness.apply(catalog([]))
  expect((await harness.request("gpt-6-astra-fast")).headers).toEqual({})
  harness.apply(catalog([updated]))
  harness.apply(catalog([updated], "https://api.openai.com/v1"))
  expect((await harness.request("gpt-6-astra-fast")).headers).toEqual({})
  harness.apply(catalog([updated]))
  await harness.cleanup()
  expect((await harness.request("gpt-6-astra-fast")).headers).toEqual({})
  expect(harness.apply(catalog([updated])).size).toBe(1)
  const reloaded = await setup()
  expect((await reloaded.request("gpt-6-astra-fast")).headers).toEqual({})
})

test("reads late config-created Astra Fast and subsequent wire ID overrides from the effective catalog", async () => {
  const harness = await setup()
  const effective = harness.apply(catalog([]))
  expect(effective.size).toBe(0)
  const configured = {
    ...model("gpt-6-astra-fast"),
    modelID: Model.ID.make("gpt-6-astra"),
    body: { reasoning: { effort: "medium" }, service_tier: "priority" },
  }
  effective.set("gpt-6-astra-fast", configured)
  const before = structuredClone(configured)
  expect((await harness.request("gpt-6-astra-fast")).headers["x-codex-routing-hint"]).toBe(
    "model=gpt-6-astra;tier=priority",
  )
  expect(configured).toEqual(before)
  configured.modelID = Model.ID.make("gpt-6-astra-late-wire")
  expect((await harness.request("gpt-6-astra-fast")).headers["x-codex-routing-hint"]).toBe(
    "model=gpt-6-astra-late-wire;tier=priority",
  )
})

test("never adds a routing hint outside the effective ChatGPT request URL", async () => {
  const harness = await setup()
  harness.apply(catalog(current.map(model)))
  for (const baseURL of ["https://api.openai.com/v1", "https://proxy.example/codex", "", null]) {
    const headers = { "x-codex-routing-hint": "existing", accept: "application/json" }
    expect((await harness.request("gpt-6-astra-fast", "openai", { ...headers }, baseURL)).headers).toEqual(headers)
  }
})

for (const ultrafast of ["true", 1, 0, null, {}, []]) {
  test(`rejects a non-boolean ultrafast option before registering anything (${JSON.stringify(ultrafast)})`, async () => {
    const harness = host({ ultrafast })
    await expect(harness.start()).rejects.toThrow(/ultrafast/)
    expect(harness.transforms).toHaveLength(0)
    expect(harness.hooks).toHaveLength(0)
  })
}

test("keeps one transform and one OpenAI request hook when Ultrafast is enabled", async () => {
  const harness = await setup({ ultrafast: true })
  expect(harness.transforms).toHaveLength(1)
  expect(harness.hooks.map(({ name, scope }) => ({ name, scope }))).toEqual([
    { name: "model.request", scope: { providerID: "openai" } },
  ])
  await harness.cleanup()
  expect(harness.transforms[0].disposed).toBe(true)
  expect(harness.hooks[0].disposed).toBe(true)
})

for (const options of [{}, { ultrafast: false }]) {
  test(`does not generate Ultrafast unless opted in (${JSON.stringify(options)})`, async () => {
    const harness = await setup(options)
    const models = harness.apply(catalog([sol()]))
    expect([...models.keys()]).toEqual(["gpt-6.1-sol", "gpt-6.1-sol-fast"])
    expect(harness.apply(catalog([sol()], publicAPI, true, oauth)).size).toBe(1)
  })
}

test("generates supported Ultrafast aliases on the legacy route, cloning everything but the tier", async () => {
  const harness = await setup({ ultrafast: true })
  const available = [...current, ...future]
  const bases = available.map((id) => (id === "gpt-6.1-sol" ? sol() : model(id)))
  const before = structuredClone(bases)
  const models = harness.apply(catalog(bases))
  expect(sorted(models)).toEqual(
    [...available, ...available.map((id) => `${id}-fast`), "gpt-6-astra-ultrafast", ultraID].sort(),
  )
  expect(models.get("gpt-6-astra-ultrafast")).toEqual(ultra(bases.find((item) => String(item.id) === "gpt-6-astra")!))
  expect(bases).toEqual(before)
  const base = bases.find((item) => String(item.id) === "gpt-6.1-sol")!
  const alias = models.get(ultraID)!
  expect(alias).toEqual(ultra(base))
  expect(alias.modelID).toBe(Model.ID.make("gpt-6.1-sol-canonical"))
  expect(alias.variants.map((variant) => variant.id)).toEqual(["xhigh", "high", "low"].map((id) => Model.VariantID.make(id)))
  expect(alias.variants[0]).toEqual({
    id: Model.VariantID.make("xhigh"),
    body: { reasoning: { effort: "xhigh" }, service_tier: "ultrafast" },
    headers: { "x-variant-header": "kept" },
  })
  expect(alias.variants[2].body).toEqual({ service_tier: "ultrafast" })
  expect(alias.limit).not.toBe(base.limit)
  expect(alias.headers).not.toBe(base.headers)
  expect(alias.variants).not.toBe(base.variants)
  expect(alias.variants[0].body?.reasoning).not.toBe(base.variants[0].body?.reasoning)
  // The existing Fast alias for the same base keeps its priority tier.
  expect(models.get("gpt-6.1-sol-fast")!.body?.service_tier).toBe("priority")
  expect(models.get("gpt-6.1-sol-fast")!.variants[0].body?.service_tier).toBe("priority")
})

test("never generates Ultrafast for unsupported, disabled, or future models", async () => {
  const harness = await setup({ ultrafast: true })
  const others = ["gpt-5.6-sol", "gpt-6-sol", "gpt-6.1-terra", "gpt-6.1-luna", "gpt-6.1-astra", "gpt-6.3-sol"]
  const models = harness.apply(catalog(others.map(model)))
  expect(sorted(models)).toEqual([...others, ...others.map((id) => `${id}-fast`)].sort())
  const disabled = sol()
  disabled.enabled = false
  expect([...harness.apply(catalog([disabled])).keys()]).toEqual(["gpt-6.1-sol"])
  expect([...harness.apply(catalog([disabled], publicAPI, true, oauth)).keys()]).toEqual(["gpt-6.1-sol"])
  expect(harness.apply(catalog([], subscription, false)).size).toBe(0)
})

test("repeated Ultrafast transforms are stable and follow base updates", async () => {
  const harness = await setup({ ultrafast: true })
  const input = catalog([sol()])
  harness.apply(input)
  const snapshot = structuredClone(input.models)
  harness.apply(input)
  harness.apply(input)
  expect(input.models).toEqual(snapshot)
  expect(sorted(input.models)).toEqual(["gpt-6.1-sol", "gpt-6.1-sol-fast", ultraID])
  const updated = sol()
  updated.modelID = Model.ID.make("new-sol-wire")
  updated.limit.context = 999_000
  const alias = harness.apply(catalog([updated])).get(ultraID)!
  expect(alias).toEqual(ultra(updated))
  expect((await harness.request(ultraID)).headers["x-codex-routing-hint"]).toBe("model=new-sol-wire;tier=ultrafast")
})

test("generates body-only Ultrafast on the public API URL for the built-in OAuth catalog", async () => {
  const harness = await setup({ ultrafast: true })
  const available = [...current, ...future]
  const bases = available.map((id) => (id === "gpt-6.1-sol" ? sol() : model(id)))
  const models = harness.apply(catalog(bases, publicAPI, true, oauth))
  // Fast stays legacy-only even with the opt-in.
  expect(sorted(models)).toEqual([...available, "gpt-6-astra-ultrafast", ultraID].sort())
  expect(models.get(ultraID)).toEqual(ultra(bases.find((item) => String(item.id) === "gpt-6.1-sol")!))
  expect(models.get("gpt-6-astra-ultrafast")).toEqual(ultra(bases.find((item) => String(item.id) === "gpt-6-astra")!))
  for (const baseURL of [publicAPI, "https://proxy.example/v1", null]) {
    const headers = { accept: "application/json" }
    expect((await harness.request(ultraID, "openai", { ...headers }, baseURL)).headers).toEqual(headers)
  }
})

const ineligible: Array<[string, string | undefined, Connection | undefined]> = [
  ["public API without source connection", publicAPI, undefined],
  ["public API key connection", publicAPI, key],
  ["public API environment connection", publicAPI, env],
  ["proxy URL with OAuth", "https://proxy.example/v1", oauth],
  ["public API trailing slash with OAuth", `${publicAPI}/`, oauth],
  ["public API without version with OAuth", "https://api.openai.com", oauth],
  ["legacy trailing slash with OAuth", `${subscription}/`, oauth],
  ["empty URL with OAuth", "", oauth],
  ["missing URL with OAuth", undefined, oauth],
]
for (const [label, baseURL, connection] of ineligible) {
  test(`does not generate Ultrafast or Fast for ${label}`, async () => {
    const harness = await setup({ ultrafast: true })
    const input = catalog([sol(), model("gpt-6-astra")], baseURL ?? "", true, connection)
    if (baseURL === undefined) delete (input.provider.settings as { baseURL?: string }).baseURL
    expect([...harness.apply(input).keys()]).toEqual(["gpt-6.1-sol", "gpt-6-astra"])
  })
}

test("routes generated Ultrafast by canonical model ID on the legacy URL only", async () => {
  const harness = await setup({ ultrafast: true })
  harness.apply(catalog([sol(), model("gpt-6-astra")]))
  expect((await harness.request(ultraID, "openai", { accept: "application/json" })).headers).toEqual({
    accept: "application/json",
    "x-codex-routing-hint": "model=gpt-6.1-sol-canonical;tier=ultrafast",
  })
  expect((await harness.request("gpt-6.1-sol-fast")).headers["x-codex-routing-hint"]).toBe(
    "model=gpt-6.1-sol-canonical;tier=priority",
  )
  expect((await harness.request("gpt-6-astra-ultrafast")).headers["x-codex-routing-hint"]).toBe(
    "model=gpt-6-astra-canonical;tier=ultrafast",
  )
  expect((await harness.request("gpt-6.1-sol")).headers).toEqual({})
  expect((await harness.request(ultraID, "anthropic")).headers).toEqual({})
  for (const baseURL of [publicAPI, "https://proxy.example/codex", "", null]) {
    const headers = { "x-codex-routing-hint": "existing" }
    expect((await harness.request(ultraID, "openai", { ...headers }, baseURL)).headers).toEqual(headers)
  }
  await harness.cleanup()
  expect((await harness.request(ultraID)).headers).toEqual({})
})

test("routes late config-created Ultrafast with the default option and ignores missing or disabled aliases", async () => {
  const harness = await setup()
  const effective = harness.apply(catalog([sol()]))
  expect(effective.has(ultraID)).toBe(false)
  expect((await harness.request(ultraID)).headers).toEqual({})
  const configured = { ...ultra(sol()), modelID: Model.ID.make("gpt-6.1-sol") }
  effective.set(ultraID, configured)
  const before = structuredClone(configured)
  expect((await harness.request(ultraID)).headers["x-codex-routing-hint"]).toBe("model=gpt-6.1-sol;tier=ultrafast")
  expect(configured).toEqual(before)
  configured.modelID = Model.ID.make("gpt-6.1-sol-late-wire")
  expect((await harness.request(ultraID)).headers["x-codex-routing-hint"]).toBe(
    "model=gpt-6.1-sol-late-wire;tier=ultrafast",
  )
  configured.enabled = false
  expect((await harness.request(ultraID)).headers).toEqual({})
  effective.delete(ultraID)
  expect((await harness.request(ultraID)).headers).toEqual({})
})

test("never routes Ultrafast hints for unsupported aliases even when configured", async () => {
  const harness = await setup({ ultrafast: true })
  const effective = harness.apply(catalog([]))
  const unsupported = [
    "gpt-6-sol-ultrafast",
    "gpt-6.1-terra-ultrafast",
    "gpt-6.3-sol-ultrafast",
    "gpt-5.6-sol-ultrafast",
    "gpt-6.1-sol-fast-ultrafast",
    "gpt-6.1-sol-ultrafast-fast",
  ]
  for (const id of unsupported) effective.set(id, model(id))
  for (const id of unsupported) expect((await harness.request(id)).headers).toEqual({})
})
