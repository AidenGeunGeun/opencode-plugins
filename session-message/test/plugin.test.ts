import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/promise/plugin"
import plugin from "../index"

const sessions = [
  { id: "ses_lead", title: "app", parentID: undefined, location: { directory: "/work/app" } },
  { id: "ses_build", title: "App build", parentID: undefined, location: { directory: "/work/app" } },
  { id: "ses_worker", title: "app worker", parentID: "ses_lead", location: { directory: "/work/app" } },
  { id: "ses_styles", title: "app styles", parentID: "ses_lead", location: { directory: "/work/app" } },
  { id: "ses_other", title: "app styles", parentID: "ses_web", location: { directory: "/work/web" } },
  { id: "ses_web", title: "web", parentID: undefined, location: { directory: "/work/web" } },
  { id: "ses_stranger", title: "styles", parentID: undefined, location: { directory: "/work/web" } },
  { id: "ses_stranger2", title: "Styles", parentID: undefined, location: { directory: "/work/docs" } },
]

async function tool(self: string) {
  const sent: { sessionID: string; text: string; description: string; metadata: unknown }[] = []
  const tools: {
    execute: (input: { to: string; text: string }, context: { sessionID: string }) => Promise<{ content: string }>
  }[] = []
  const context = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.find((item) => item.id === sessionID)
        // Like OpenCode, a missing session rejects with an empty message.
        if (!session) throw new Error("")
        return session
      },
      list: async ({ search, parentID }: { search: string; parentID: null }) => ({
        data: sessions.filter(
          (item) => (item.parentID ?? null) === parentID && item.title.toLowerCase().includes(search.toLowerCase()),
        ),
      }),
      synthetic: async (input: (typeof sent)[number]) => sent.push(input),
    },
    tool: {
      transform: async (callback: (editor: { add: (tool: (typeof tools)[number]) => void }) => void) => {
        callback({ add: (definition) => tools.push(definition) })
        return { dispose: async () => {} }
      },
    },
  } as unknown as Parameters<Plugin["setup"]>[0]
  await plugin.setup(context)
  const send = (to: string) => tools[0]!.execute({ to, text: "preview at build/site" }, { sessionID: self })
  return { send, sent }
}

test("a top-level session reaches one unambiguous top-level session and says why otherwise", async () => {
  const { send, sent } = await tool("ses_lead")

  expect((await send("app")).content).toBe('Not sent: no session is titled "app". Titles containing it:\nses_build  App build  (/work/app)')
  expect((await send("nothing")).content).toBe('Not sent: no session is titled "nothing".')
  expect((await send("styles")).content).toStartWith('Not sent: 2 sessions are titled "styles".')
  expect((await send("ses_lead")).content).toBe("Not sent: that is this session.")
  expect((await send("ses_missing")).content).toBe("Not sent: no session has ID ses_missing.")
  expect((await send("ses_styles")).content).toStartWith("Not sent: give your subagent information or work with the subagent tool")
  expect((await send("ses_other")).content).toStartWith("Not sent: that is another session's subagent.")
  expect(sent).toHaveLength(0)

  expect((await send("app build")).content).toBe("Sent to App build (ses_build).")
  expect(sent).toEqual([
    {
      sessionID: "ses_build",
      text: '<session-message from="app (ses_lead)">\npreview at build/site\n</session-message>',
      description: "Message from app",
      metadata: { source: "session-message", from: "app" },
    },
  ])
})

test("a subagent sends nothing, not even to its parent", async () => {
  const { send, sent } = await tool("ses_worker")

  expect((await send("ses_lead")).content).toStartWith("Not sent: a subagent reports to its parent only by ending its turn")
  expect((await send("web")).content).toStartWith("Not sent: a subagent reports to its parent only by ending its turn")
  expect(sent).toHaveLength(0)
})
