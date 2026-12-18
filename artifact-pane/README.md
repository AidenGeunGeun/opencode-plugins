# Artifact Pane for OpenCode

Makes OpenCode artifacts open in the OpenCode Desktop browser pane. The plugin registers a `pane`
artifact provider and makes it the default. It saves each artifact under
`~/.local/share/opencode/artifact-pane/<id>/` and serves it at
`http://127.0.0.1:47310/<token>/<id>/<entry>`.

The token is random, saved once in `artifact-pane/token`, and the only key to the files, so the
pane opens them without the OpenCode server password. Pages get the headers OpenCode's own local
provider uses: scripts run in a sandboxed origin that cannot call the server's API.

The provider prompt tells the agent to open a new or updated artifact with
`tools.browser.tabs.open({ url })` in the same execute call when browser tools are available. Desktop
can capture hidden tabs. On macOS, keep the OpenCode window visible and unminimized for screenshots.

## Setup

This package targets the `@opencode/plugin` 2.5.1 API. Build with Bun:

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

Turn on artifacts, add the built directory to OpenCode's configuration, and allow publishing to the
pane. OpenCode asks before an agent creates or updates an artifact on a provider other than its own,
unless a rule names `artifact_publish`; a blanket allow does not count.

```json
"experimental": { "artifacts": true },
"plugins": [{ "package": "/Users/you/projects/opencode-plugins/artifact-pane/dist" }],
"permissions": [{ "action": "artifact_publish", "resource": "pane:local", "effect": "allow" }]
```

Port 47310 is the default. Keep it fixed: each artifact stores its URL when it is created. To change
it, set `"options": { "port": <port> }` on the plugin entry.
