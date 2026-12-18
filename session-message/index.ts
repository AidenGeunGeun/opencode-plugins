import type { Plugin } from "@opencode/plugin/promise/plugin"

type Sessions = Parameters<Plugin["setup"]>[0]["session"]
type Session = Awaited<ReturnType<Sessions["get"]>>

// Code Mode shows only the first line (cut at 120 characters) and the input field docs, so the guidance lives there as
// facts about the environment, leaving the call to the agent. The rest is for clients that send the whole description.
const description = `Message another top-level session. It wakes an idle receiver, so send only what it must act on now.

The receiver gets <session-message from="title (id)">. Your own session ID is in $OPENCODE_SESSION_ID.`

const plugin = {
  id: "opencode-session-message",
  async setup(context) {
    const registration = await context.tool.transform((editor) => {
      editor.add({
        name: "session_message",
        description,
        input: {
          type: "object",
          properties: {
            to: {
              type: "string",
              description: `A top-level session's ID or exact title. Your own subagents take information and work through the subagent tool. Other top-level sessions belong to other work; message them when the user asks.`,
            },
            text: {
              type: "string",
              // Models read "milestone" differently (busy senders reported every commit), so concrete examples set the
              // bar: send what the receiver can act on now and skip progress reports.
              description: [
                "What the receiver can act on now and cannot read from the repo. Fold updates into one message.",
                `Send: "I am changing config/ports.ts now; hold your edits there." / "worker-a is free for your run from 15:00."`,
                `Skip: "Launched the pilot on worker-b." / "Committed 32bfdc0, continuing." Nobody acts on these.`,
              ].join("\n"),
            },
          },
          required: ["to", "text"],
          additionalProperties: false,
        },
        execute: async (raw, tool) => {
          // OpenCode validates the input against the JSON Schema above before calling execute.
          const input = raw as { to: string; text: string }
          const sender = await context.session.get({ sessionID: tool.sessionID })
          const target = await resolve(context.session, input.to.trim(), sender)
          if (typeof target === "string") return { content: `Not sent: ${target}` }
          const refusal = refuse(sender, target)
          if (refusal) return { content: `Not sent: ${refusal}` }
          const from = sender.title ?? sender.id
          // Compatible clients show the text between the first and last lines as a collapsible Markdown row.
          await context.session.synthetic({
            sessionID: target.id,
            text: `<session-message from=${JSON.stringify(`${sender.title ?? ""} (${sender.id})`)}>\n${input.text}\n</session-message>`,
            description: `Message from ${from}`,
            metadata: { source: "session-message", from },
          })
          return { content: `Sent to ${target.title ?? target.id} (${target.id}).` }
        },
      })
    })
    return () => registration.dispose()
  },
} satisfies Plugin

export default plugin

// Sends only to one unambiguous session; anything else comes back as the reason, with IDs to retry with.
async function resolve(sessions: Sessions, to: string, self: Session) {
  if (to === self.id) return "that is this session."
  if (to.startsWith("ses_")) return (await get(sessions, to)) ?? `no session has ID ${to}.`
  const similar = (await sessions.list({ search: to, parentID: null, archived: false })).data.filter(
    (item) => item.id !== self.id,
  )
  const exact = similar.filter((item) => item.title?.toLowerCase() === to.toLowerCase())
  if (exact.length === 1) return exact[0]!
  if (exact.length > 1) return `${exact.length} sessions are titled ${JSON.stringify(to)}. Send again with an ID:\n${list(exact)}`
  return `no session is titled ${JSON.stringify(to)}.${similar.length ? ` Titles containing it:\n${list(similar)}` : ""}`
}

// A parent runs its subagents through the subagent tool, which tracks each run and returns its result, including each
// turn's final message. Messages beside that flood the parent with engineering detail it does not plan with.
function refuse(sender: Session, target: Session) {
  if (sender.parentID)
    return "a subagent reports to its parent only by ending its turn; the final message reaches the parent on its own."
  if (target.parentID === sender.id)
    return `give your subagent information or work with the subagent tool and sessionID ${target.id}. That tool tracks the subagent's run and returns its result; a message would wake it outside the run.`
  if (target.parentID) return "that is another session's subagent. Only its parent directs it, through the subagent tool."
}

// A missing session rejects with an empty message, which would reach the agent as a blank error.
async function get(sessions: Sessions, sessionID: string) {
  return sessions.get({ sessionID }).catch(() => undefined)
}

function list(items: Session[]) {
  return items
    .slice(0, 10)
    .map((item) => `${item.id}  ${item.title ?? ""}  (${item.location.directory})`)
    .join("\n")
}
