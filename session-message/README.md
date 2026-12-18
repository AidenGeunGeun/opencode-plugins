# Session Message for OpenCode

Adds a `session_message` tool: a top-level session messages another top-level session by ID or exact
title.

The tool refuses subagents as senders or recipients. Use the subagent tool with a session ID to
continue a child task; OpenCode delivers its result directly to the parent.

Code Mode shows agents only the description's first line and the input field docs. Those state facts
about the environment, so the agent makes the call: an idle receiver wakes for each message, and a
background subagent's final result reaches its parent on its own. The `text` doc gives examples to send
and to skip, because models read "milestone" differently: send what the receiver can act on now, such as
a decision another session needs, and skip progress reports.

`to` is a session ID or a top-level session's exact title (case-insensitive). The tool
sends only when it names exactly one allowed session. Otherwise it returns the reason, such as no such
ID, several sessions with that title (with their IDs), or no exact title (with up to ten titles
containing it).

The receiver gets the text wrapped in `<session-message from="<title> (<id>)">`. A busy session reads it after its current step.
The text is stored once; metadata holds only `source` and the sender's title. Compatible clients can show
it as a collapsible `Message from <title>` row that opens to the text as Markdown, and other clients
show the description `Message from <title>`.

## Setup

This package targets the `@opencode/plugin` 2.5.1 API. Build with Bun:

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

Add the built directory to OpenCode's configuration:

```json
"plugins": [{ "package": "/Users/you/projects/opencode-plugins/session-message/dist" }]
```
