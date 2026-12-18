import { expect, test } from "bun:test"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { ArtifactEditor, ArtifactProviderDefinition } from "@opencode/plugin/promise/artifact"
import type { Plugin } from "@opencode/plugin/promise/plugin"
import type { Artifact } from "@opencode/schema/artifact"

// The plugin reads its data directory at import, so point it at a scratch directory first.
process.env.XDG_DATA_HOME = await mkdtemp(path.join(tmpdir(), "artifact-pane-"))
const plugin = (await import("../index")).default

const encode = (text: string) => new TextEncoder().encode(text)
const publish = (entry: string, files: Record<string, string>) => ({
  id,
  title: "Demo",
  entry,
  visibility: "local" as const,
  destination: "pane",
  manifest: { spa: false, bindings: [], crons: [] },
  assets: Object.fromEntries(
    Object.entries(files).map(([name, text]) => [name, { bytes: encode(text), contentType: "text/plain" }]),
  ),
  serverFiles: {},
})
const signal = new AbortController().signal
const id = "art_test1" as Artifact.ID
const port = Number(process.env.ARTIFACT_TEST_PORT ?? 47399)

async function provider() {
  const added: ArtifactProviderDefinition[] = []
  const defaults: (string | undefined)[] = []
  const editor: ArtifactEditor = {
    add: (definition) => added.push(definition),
    remove: () => {},
    default: { get: () => defaults.at(-1), set: (value) => defaults.push(value) },
  }
  const context = {
    options: { port },
    experimental: {
      artifact: {
        transform: async (callback: (editor: ArtifactEditor) => void) => {
          callback(editor)
          return { dispose: async () => {} }
        },
      },
    },
  } as unknown as Parameters<Plugin["setup"]>[0]
  await plugin.setup(context)
  expect(defaults).toEqual(["pane"])
  return added[0]!
}

test("serves, replaces, and deletes artifact files", async () => {
  const pane = await provider()
  const created = await pane.create(
    publish("index.html", { "index.html": "<script src='assets/app.js'></script>", "assets/app.js": "1" }),
    { signal },
  )
  const url = new URL(created.url!)
  expect(url.origin).toBe(`http://127.0.0.1:${port}`)
  expect(url.pathname).toMatch(/^\/[0-9a-f]{48}\/art_test1\/index\.html$/)

  const page = await fetch(created.url!)
  expect(page.status).toBe(200)
  expect(page.headers.get("content-security-policy")).toBe("sandbox allow-scripts")
  expect(page.headers.get("content-type")).toContain("text/html")
  expect(await fetch(new URL("assets/app.js", created.url)).then((response) => response.text())).toBe("1")

  const updated = await pane.update(id, publish("main.html", { "main.html": "v2" }), { signal })
  expect(Object.keys(await pane.read!(id, undefined, { signal }))).toEqual(["main.html"])
  expect(await fetch(updated.url!).then((response) => response.text())).toBe("v2")
  expect((await fetch(created.url!)).status).toBe(404)

  await pane.delete(id, undefined, { signal })
  expect((await fetch(updated.url!)).status).toBe(404)
})

test("refuses a wrong token, a non-artifact path, and traversal", async () => {
  const pane = await provider()
  const created = await pane.create(publish("index.html", { "index.html": "ok" }), { signal })
  const base = new URL(created.url!)
  const token = base.pathname.split("/")[1]
  const probes = [
    `/${"0".repeat(48)}/art_test1/index.html`,
    `/${token}/token`,
    `/${token}/art_test1/..%2F..%2Ftoken`,
    `/${token}/art_test1/`,
  ]
  const statuses = await Promise.all(probes.map((probe) => fetch(new URL(probe, base)).then((r) => r.status)))
  expect(statuses).toEqual([404, 404, 404, 404])
  await pane.delete(id, undefined, { signal })
})
