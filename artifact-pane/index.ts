import type { ArtifactFile } from "@opencode/plugin/promise/artifact"
import type { Plugin } from "@opencode/plugin/promise/plugin"
import { randomBytes } from "node:crypto"
import { mkdir, readdir, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

const root = path.join(
  process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"),
  "opencode",
  "artifact-pane",
)

// The same headers OpenCode's local provider uses: scripts run, but in an opaque origin that cannot reach the
// server's API. Module scripts load cross-origin from that opaque origin, so CORS must allow them.
const headers = {
  "access-control-allow-origin": "*",
  "cache-control": "no-cache",
  "content-security-policy": "sandbox allow-scripts",
  "x-content-type-options": "nosniff",
}

// Setup runs once per location, but every location serves the same directory, so one listener per process.
let listening: Promise<string> | undefined

const plugin = {
  id: "opencode-artifact-pane",
  async setup(context) {
    const port = context.options.port ?? 47310
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("artifact-pane: the port option must be an integer from 1 to 65535")
    const base = await (listening ??= listen(port))
    const url = (id: string, entry: string) => `${base}/${id}/${entry.split("/").map(encodeURIComponent).join("/")}`
    const registration = await context.experimental.artifact.transform((editor) => {
      editor.add({
        id: "pane",
        name: "Desktop pane",
        capabilities: ["static"],
        audiences: ["local"],
        defaultAudience: "local",
        prompt:
          "Artifacts are saved on this machine and served at an absolute http://127.0.0.1 URL that the OpenCode Desktop browser pane opens without signing in. When browser tools are available, open a new or updated artifact's url with tools.browser.tabs.open({ url }) in the same execute call, so the user sees it without an extra step. browser.screenshot works on hidden tabs. On macOS the OpenCode window must not be hidden or minimized.",
        // Every artifact lives in this machine's data directory; the port only shapes its URL.
        destination: async () => "pane",
        create: async (input) => {
          await replace(input.id, input.assets)
          return { url: url(input.id, input.entry) }
        },
        // OpenCode reads every pane artifact live through this. Artifacts published before OpenCode 2.5 have no
        // snapshot or pinned destination, so without it they could not be read, updated or deleted.
        read: (id) => readFiles(id),
        update: async (id, input) => {
          await replace(id, input.assets)
          return { url: url(id, input.entry) }
        },
        delete: (id) => rm(path.join(root, id), { recursive: true, force: true }),
      })
      editor.default.set("pane")
    })
    return () => registration.dispose()
  },
} satisfies Plugin

export default plugin

// URLs are stored with each artifact, so the port and token must stay the same across restarts.
async function listen(port: number) {
  const file = path.join(root, "token")
  const saved = await Bun.file(file).exists()
  const token = saved ? (await Bun.file(file).text()).trim() : randomBytes(24).toString("hex")
  if (!saved) {
    await mkdir(root, { recursive: true })
    await writeFile(file, token, { mode: 0o600 })
  }
  try {
    Bun.serve({ hostname: "127.0.0.1", port, fetch: (request) => serve(request, token) })
  } catch (error) {
    // Another OpenCode process, or this one before a plugin reload, already serves the same directory and token.
    if ((error as { code?: string }).code !== "EADDRINUSE") throw error
  }
  return `http://127.0.0.1:${port}/${token}`
}

async function serve(request: Request, token: string) {
  const [key, id, ...rest] = new URL(request.url).pathname.slice(1).split("/")
  const dir = path.join(root, id ?? "")
  const target = path.join(dir, ...rest.map(decodeURIComponent))
  if (key !== token || !id?.startsWith("art_") || !target.startsWith(dir + path.sep))
    return new Response("Not found", { status: 404 })
  const file = Bun.file(target)
  if (!(await file.exists())) return new Response("Not found", { status: 404 })
  return new Response(file, { headers })
}

// OpenCode validates artifact paths before a provider sees them, and an update replaces every file.
async function replace(id: string, assets: Readonly<Record<string, ArtifactFile>>) {
  const dir = path.join(root, id)
  await rm(dir, { recursive: true, force: true })
  await Promise.all(Object.entries(assets).map(([name, file]) => Bun.write(path.join(dir, name), file.bytes)))
}

async function readFiles(id: string) {
  const dir = path.join(root, id)
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  return Object.fromEntries(
    await Promise.all(
      entries
        .filter((entry) => entry.isFile())
        .map(async (entry) => {
          const file = path.join(entry.parentPath, entry.name)
          return [path.relative(dir, file).split(path.sep).join("/"), await Bun.file(file).bytes()] as const
        }),
    ),
  )
}
