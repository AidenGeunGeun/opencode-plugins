# OpenCode plugins

Seven independently installed plugins for OpenCode V2. Each Bun package has its own lockfile.

| Plugin | Purpose | Load from |
| --- | --- | --- |
| [Antigravity ACP](antigravity-acp/README.md) | Gemini via Google's local `agy acp` | `antigravity-acp/` |
| [Artifact pane](artifact-pane/README.md) | Local artifact previews | `artifact-pane/dist/` |
| [OpenAI Fast](openai-fast/README.md) | Fast model variants | `openai-fast/dist/` |
| [Session message](session-message/README.md) | Messages between top-level sessions | `session-message/dist/` |
| [Subagents](subagents/plugin.toml) | Rune panel for child sessions | Copy `subagents/` into Rune's user plugins directory |
| [Tavily Advanced](tavily-advanced/index.ts) | Advanced web search with Firecrawl fallback | `tavily-advanced/dist/` |
| [Usage limits](usage-limits/README.md) | Subscription quotas and usage in Rune | `usage-limits/dist/` including the GUI |

## Install and check

Work in a checkout not loaded by a running server. Enter the desired package directory. For Usage
limits, first export `RUNE_TYPES` as the absolute path to the matching Desktop `plugins/opencode.d.ts`.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test    # except tavily-advanced
bun run build   # except antigravity-acp
```

Subagents needs none of these steps. From `usage-limits/`, check both GUIs with
`bun run typecheck:gui ../subagents/*.js`. Use a compatible Rune plugin contract and review
the requested capabilities before granting trust.

For server plugins, add an absolute directory path from the table to `plugins` in `opencode.jsonc`.
For example:

```json
{ "plugins": [{ "package": "/absolute/path/to/opencode-plugins/openai-fast/dist" }] }
```

## License

[MIT](LICENSE). Antigravity ACP includes [code by system1970](antigravity-acp/LICENSE).
The Anthropic, Google and OpenAI icons in Usage limits are [from OpenCode](usage-limits/gui/icons/LICENSE).
