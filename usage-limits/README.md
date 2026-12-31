# Usage limits for OpenCode

Serves remaining subscription quota to the Desktop composer through plugin RPC `usage-limits`, so OAuth
tokens stay on the server. `list` returns every readable account; `read` takes one `providerID`. Codex and
`agy` are asked at most once in five minutes, failures included. All folders and sessions share the last figures, which stay up while new ones load.

- `anthropic` and any `anthropic-<n>` provider: the 5h and 7d headers that come with every Claude response, so
  it makes no requests of its own. The last values stay in plugin storage until their reset time. An account
  shows up after its first response, and use outside OpenCode shows with the next one.
- ChatGPT accounts: `codex app-server`'s `account/rateLimits/read`. OpenCode's token-sharing token cannot
  read quota, so each account needs its own Codex login in a separate `CODEX_HOME`.
- `antigravity-acp`: the Gemini pool's 5h and weekly windows from `agy usage --json`, the official CLI's own report.
  A window that is still full has no reset time and is not shown.

```json
{
  "package": "/Users/you/projects/opencode-plugins/usage-limits/dist",
  "options": {
    "codex": "/Users/you/.local/bin/codex",
    "agy": "/Users/you/.local/bin/agy",
    "codexHomes": { "openai-ultra": "/Users/you/.codex-ultra" }
  }
}
```

Sign a Codex home in with `CODEX_HOME=<path> codex login`, using the account that matches the provider. Two homes
signed in to the same account show it twice.

## Token usage

Rune's Settings › Usage page shows totals by kind and model for the last 7 days, 30 days and all
time. Output includes reasoning. Click the composer quota pill to cycle accounts and see reset times.
Approve the Rune plugin's `server-write` capability for its RPCs. Token totals group `anthropic-2`
with `anthropic`, `openai-ultra` with `openai`, and `-fast`/`-ultrafast` models with their base model.

`tokens` reads `opencode.db` read-only. Steps older than 48 hours are frozen per local day, provider and model
into `~/.local/share/opencode/storage/plugin/usage-limits/tokens.json`, so deleting a session keeps its past
usage. The first request backfills that file in paced chunks; each later request re-reads only the last
48 hours.

`cache` reads one session from the configured database (`OPENCODE_DB`, default `opencode.db`).
Pass the Context snapshot's `sessionID`, `throughSeq`, last step's `messageID` and session totals
(`input`, `cacheRead`, `cacheWrite`). It returns totals, request and miss counts and up to 200 recent
samples, or `null` if the window no longer matches. Antigravity ACP contributes one sample per
reported prompt, not one per tool step. This does not change the Settings totals.

`bun run build` publishes both entries under `dist/`. Either the package root or `dist/` resolves
the same built server and GUI. For `bun run typecheck`, set `RUNE_TYPES` to the matching Desktop
`plugins/opencode.d.ts`.

The Anthropic, Google and OpenAI icons are distributed under the [OpenCode MIT license](gui/icons/LICENSE).
