# opencode-antigravity-acp

See [AGENTS.md](AGENTS.md) for the ACP boundaries.

Use your **Antigravity subscription models** inside **OpenCode Desktop & CLI** through Google's official local
`agy acp` stdio protocol — seamless cross-model & same-process model switching via a transcript handoff.

---

## Terms of Service & Compliance — Read First

This plugin drives **only** the official local `agy acp --stdio` Agent Client Protocol server installed by Google. It
never extracts OAuth tokens, never spoofs IDE/API headers, and never replays private HTTP endpoints.

- Antigravity Terms: https://antigravity.google/terms
- Why third-party clients are restricted: https://antigravity.google/docs/faq#why-cant-i-use-third-party-software-such-as-claude-code-openclaw-or-opencode-with-my-antigravity-login
- ACP authentication docs: https://antigravity.google/docs/ide/extensions/acp#authentication
- Community ToS clarification: https://discuss.ai.google.dev/t/tos-clarification-is-opencode-antigravity-acp-official-agy-acp-in-opencode-permitted-under-the-antigravity-terms-of-service/202970/2

### Auth boundary: `oauth-personal` vs `GEMINI_API_KEY` vs `agent-platform`

- **Consumer default (`oauth-personal`):** thin personal Google sign-in via your local `agy` CLI. After
  `initialize`, the plugin calls official `authenticate` with `{ methodId: "oauth-personal" }`. Use this for normal
  personal Antigravity usage.
- **`GEMINI_API_KEY` (`gemini-api-key`):** if `GEMINI_API_KEY` is set (or `ANTIGRAVITY_ACP_AUTH_METHOD=gemini-api-key`),
  the plugin authenticates with `{ methodId: "gemini-api-key" }` using the Developer API key path documented for ACP.
  Benign already-authenticated responses are ignored so cached/env auth keeps working.
- **`agent-platform`:** set `ANTIGRAVITY_ACP_AUTH_METHOD=agent-platform` (with `GOOGLE_CLOUD_PROJECT` /
  `GOOGLE_CLOUD_LOCATION` + Application Default Credentials) for Gemini Enterprise Agent Platform usage.
- You can force a method explicitly with `ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal|oauth-business|gemini-api-key|agent-platform`.

You are responsible for complying with the Antigravity Terms of Service, quota limits, and any Google policy changes. Every request runs against your real Antigravity account and shares your quota.

---

## Why ACP instead of OAuth / API-proxy plugins?

Plugins like OAuth token extractors or local reverse proxies pull credentials out of local storage and replay private
Cloud Code / Antigravity HTTP endpoints with spoofed headers. Combined with automated retry loops on `429` responses,
that pattern routinely triggers abuse bans.

This plugin follows the same official-harness architecture used by tools like **T3 Code** and **Zed ACP**:

| Aspect | OAuth / Proxy Plugins | `opencode-antigravity-acp` |
| :--- | :--- | :--- |
| **Auth & headers** | Extracts OAuth tokens; spoofs IDE/API headers | None — spawns your local signed-in `agy acp` binary directly + official `authenticate` |
| **Protocol** | Unofficial private HTTP API emulation | Official stdio JSON-RPC Agent Client Protocol (`agy acp --stdio`) |
| **Prompt injection** | Raw outer-harness system prompts / tool schemas leak upstream | Instructions go through agy's official system-prompt extension; OpenCode's tools only through one MCP server |
| **History replay** | Replays foreign model turns verbatim (incl. tool calls) | Cross-model switches replay the whole transcript (text, tool calls, results; no reasoning) in parts under agy's limit |
| **429 / Quota error handling** | Often retries repeatedly in tight loops | The turn fails without a retry; a quota error also starts a 60s persisted cooldown |

---

## Features

- **Seamless cross-model & fast same-process switching (T3-Code-style `create_with_handoff`):** switch freely between
  Antigravity ACP and normal OpenCode models—or between different Antigravity models on the same `agy acp` process—in
  the same session with no lock-outs and no lost context. By default, the normal ACP-to-ACP flow sends only the user
  messages and instruction updates agy has not seen, with image attachments, via `buildThinAcpPromptBlocks`. Returning
  from normal-model turns starts a fresh `agy acp` session (`session/new`)
  and restores the earlier conversation via a transcript handoff (`buildHandoff`): user and assistant text, tool calls
  and tool results, sent as parts of up to 140 KB each because agy cuts a single message at about 190 KB, followed by
  the latest prompt. Reasoning stays with the model that produced it. A revert forks agy's conversation at the
  last step the history kept, and uses the handoff only when it cannot.
- **`oc` relay:** attaches only the single `oc` MCP server (`execute`, `subagent`, etc.). `agy` loads its tools up front
  through Google's `_meta.antigravity.eagerMcpServers` option (agy 1.5.26 or newer), so the model can call them without
  reading each schema first.
- **Messages while the model works:** a message sent during a turn reaches `agy` after the model reply or file tool that
  is running, and `agy` reads it with its next model call.
- **Native tool cards:** known `agy` tools use [OpenCode display names and fields](#native-tool-names); `agy` still
  runs them, except its command tool, which is always refused.
- **Accurate token & context usage reporting:** tracks live `usage_update` context size and per-turn token usage
  (preserving usage on interrupts and isolating turns cleanly).
- **Robust process & session lifecycle:** process-group teardown, stdio guards, prompt deadlines and `AbortSignal`
  cancellation, plus session-scoped cleanup when OpenCode sessions are deleted. Each session has one `agy` process of
  about 150 MB, because sessions in a shared one
  [see each other's project rules](https://github.com/google-antigravity/antigravity-cli/issues/2302). It closes after an
  hour without a turn, and the next message resumes the conversation in a new one.
- **Explicit ACP `authenticate()` + oauth env scrub:** after `initialize`, the bridge calls official `authenticate`
  (`oauth-personal` by default, `gemini-api-key` when `GEMINI_API_KEY` is set, or `ANTIGRAVITY_ACP_AUTH_METHOD`
  override), ignoring benign already-authenticated errors. When spawning `agy acp` for `oauth-personal`, ambient
  `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `GOOGLE_APPLICATION_CREDENTIALS` are scrubbed so stray keys never collide with
  the personal login (kept for `gemini-api-key` / `agent-platform`).
- **Dynamic Live Model & Reasoning Effort Discovery:** Queries `agy acp` (`session/new` `configOptions` +
  `models.availableModels`), caches the catalog in OpenCode plugin storage (6h TTL, deduplicated across open
  workspaces), and exposes all models with their individual reasoning efforts (`low`, `medium`, `high`, `xhigh` where
  supported) without family-collapsing in OpenCode Desktop.
- **Zero Impact on Normal OpenCode Usage:** `McpRelayServer` and `agy acp` processes start lazily only when an
  `antigravity-acp/*` model is invoked. Normal OpenCode providers keep full Code Mode and prompt/response paths
  untouched.

---

## Safety Guardrails & Honest Risks

### Built-in Guardrails

1. **Zero token extraction / zero spoofing:** Never reads Antigravity auth databases or modifies official `agy` headers or binaries.
2. **Instructions through agy's own extension:** OpenCode's `system` parts are cleared (`input.system = []`) for ACP
   models. The agent prompt and instruction entries go to agy on `session/new` / `session/resume` through its official
   system-prompt extension (`_meta.antigravity.systemPrompt.append`); later instruction updates go with the next
   message. Tool schemas reach agy only through the `oc` MCP server; the `input.tools` allowlist is kept only so relayed
   `oc` round-trips are permitted. `session/prompt` carries the new user messages and attachments, with a transcript handoff when needed,
   and a [preamble file](#optional-preamble), if you create one, on the first prompt.
3. **Transcript handoff:** Cross-model switches carry over the transcript with tool calls and results, but not reasoning or tool
   schemas. Antigravity starts a clean native session after a switch.
4. **Failed turns fail, without a retry:** `agy` reports a provider or quota error as ordinary text. The bridge tells it
   from a reply by the usage update that follows every reply but no error, records the turn as failed and vetoes
   OpenCode's retries. A quota or access error (`RESOURCE_EXHAUSTED`, `code 429`, `code 403`, `PERMISSION_DENIED`) also
   starts a persisted 60-second cooldown.
5. **Clean plugin disable / reload:** Disposing mid-turn terminates the AI SDK stream cleanly without emitting retryable error chunks so OpenCode doesn't enter retry loops.

### Honest Risks to Know

- **Not zero-risk:** Every request runs against your real Antigravity account and shares your Antigravity usage
  quota. Upstream terms of service, rate limits, or `agy acp` flags can change at Google's discretion.
- **Local CLI requirement:** Requires `agy` installed and authenticated on your machine.

---

## Prerequisites

1. **OpenCode** `>= 2.3.2`
2. **Antigravity CLI (`agy`)** installed and signed in (`agy --version` should work)
   - If OpenCode Desktop launches from a GUI menu without `~/.local/bin` or `/opt/homebrew/bin` in `PATH`, the
     plugin automatically probes common install paths and also supports setting `AGY_BIN=/path/to/agy`.

---

## Installation

Follow the [repository setup](../README.md) and point the plugin package at the source directory:

```json
{ "package": "/absolute/path/to/opencode-plugins/antigravity-acp" }
```

Select a model under **Antigravity (ACP)** in the model picker.

---

## Native tool names

Known `agy` tool calls show as native OpenCode cards by default. Only the displayed names and inputs change. `agy`
still runs its own tools, except its command tool (`run_command`, kind `execute`): the bridge always refuses it, so
commands run through OpenCode's `shell`. Its other permission requests follow OpenCode's `antigravity.<kind>` rules.
A rejected request ends `agy`'s turn at once with no reply (seen on 2026-12-12), so allow `antigravity.*` for agents
that run on this provider. Unknown names with no recognized kind fall back to `acp_<name>` with raw inputs. Set
`ANTIGRAVITY_ACP_NATIVE_TOOLS=off` to use legacy names and raw inputs for all native calls.

| `agy` tool names | Fallback ACP kind | OpenCode name | Example fields |
| :--- | :--- | :--- | :--- |
| `run_command`, `execute` | `execute` | `shell` | `CommandLine` → `command`, `Cwd` → `workdir` |
| `read_file`, `view_file` | `read` | `read` | `Path` → `path` |
| `write_to_file`, `write_file` | `edit` with `CodeContent` or `content` | `write` | `TargetFile` → `path`, `CodeContent` → `content` |
| `edit_file`, `replace_file_content`, `multi_replace_file_content` | `edit` | `edit` | `Path` → `path`, `Target` → `oldString`, `Replacement` → `newString`, alone or in `Edits` |
| `grep_search`, `search` | `search` | `grep` | `Query` → `pattern`, `SearchPath` → `path` |
| `find_by_name` | — | `glob` | `Pattern` → `pattern`, `SearchDirectory` → `path` |
| `list_dir` | — | `list` | `DirectoryPath` → `path` |
| `read_url_content` | `fetch` | `webfetch` | `Url` → `url` |
| `search_web` | — | `websearch` | `query` → `query` |

Names take precedence over fallback kinds. An edit with several changes shows all of them in one card. If any required field is
missing, the call falls back to `acp_<name>` with the raw input unchanged. Execution is unchanged.

### Add support for another agy tool

1. Add one row to `toolMappings` in [`src/native-tool-map.ts`](src/native-tool-map.ts): list the `agy` name(s), the
   OpenCode `toolName`, and aliases for each display field. Add a fallback `kind` only if it reliably identifies that
   shape.
2. Add one case to `examples` in [`test/native-tool-map.test.ts`](test/native-tool-map.test.ts) with a representative,
   sanitized input and the expected display fields. Run `bun test test/native-tool-map.test.ts`.

## Optional preamble

The preamble is off by default. To opt in, create `~/.config/opencode/antigravity-acp-preamble.md` under your home
directory or point `ANTIGRAVITY_ACP_PREAMBLE_FILE` to another file. No preamble is sent unless the selected file exists,
is readable, and renders to nonblank text. An override does not fall back to the default file.
`ANTIGRAVITY_ACP_PREAMBLE=off` disables both paths.

The preamble is a separate text block at the start of the first prompt to a new ACP session, before the latest user
message, after any handoff history. It is not resent on follow-ups. The delivered marker is persisted per session once
the first prompt settles (a failed first prompt retries with the preamble), so a plugin reload does not repeat an
already-delivered preamble; a resumed session with no stored marker counts as delivered rather than injecting
mid-conversation. The bridge substitutes `{{SESSION_ID}}` (the OpenCode session ID) and `{{DIRECTORY}}` (the session's
working directory). It omits lines matching internal OpenCode control signatures, ignores files larger than 64 KiB, and
caps the rendered text at 4,000 characters.

The rendered text goes to the model, including any substituted values. Include only information you intend to share.
See the
[generic example](examples/antigravity-acp-preamble.example.md).

## Updates and timers

- The bridge starts agy with its automatic updates off. Run `agy update` when you want a new version.
- agy's own `schedule` tool holds the turn open until the timer ends, and agy asks no permission for it. To refuse the
  tool, use a
  [hook](https://antigravity.google/docs/hooks) in `~/.gemini/config/hooks.json`:

  ```json
  {
    "opencode-timers": {
      "PreToolUse": [
        {
          "matcher": "schedule",
          "hooks": [
            {
              "type": "command",
              "command": "echo '{\"decision\": \"deny\", \"reason\": \"This timer would hold the turn open and block the user. Commands and subagents you started through oc wake you when they finish, so end your turn instead of waiting. To wait for anything else, start a shell command from oc with background: true that exits once it is done. Only the orchestrator can schedule a later check, with tools.automation.create through execute.\"}'"
            }
          ]
        }
      ]
    }
  }
  ```

## Automatic compaction

agy compacts long conversations by itself. To choose when, set `autoCompact` to a token count (`400K`) or a share of the
context window (`80%`). It needs agy 1.5.32 or newer.

```json
{ "package": "/absolute/path/to/opencode-plugins/antigravity-acp", "options": { "autoCompact": "400K" } }
```

## Debugging tool shapes

Set `ANTIGRAVITY_ACP_DEBUG_TOOLS=1` to log native tool shapes as JSON Lines. The bridge attempts one write per exact
`agy` name/kind pair per plugin process and prints one warning to stderr when logging is enabled. Logged values are
redacted (home directory path → `~`, email addresses → `<email>`, and token-like strings → `<redacted>`) before
individual strings are truncated to 300 characters. Logging is off unless explicitly enabled; the output path alone
does not enable it.

**Privacy:** Redaction is best-effort and the log can still contain command and file snippets. Keep it private and review it before sharing any excerpt. The bridge skips files it cannot open safely.

### Environment variables

Set these in the environment of the process that loads the plugin.

| Variable | Behavior |
| :--- | :--- |
| `ANTIGRAVITY_ACP_NATIVE_TOOLS` | On by default; `off` restores `acp_<name>` and raw inputs. |
| `ANTIGRAVITY_ACP_PREAMBLE` | `off` disables the preamble, even if a file is configured. Otherwise a populated file is required. |
| `ANTIGRAVITY_ACP_PREAMBLE_FILE` | Overrides `~/.config/opencode/antigravity-acp-preamble.md`. |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS` | Only `1` enables logging. |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE` | Overrides `antigravity-acp-toolcalls.jsonl` in the OS temporary directory. |

## Development

```bash
bun install --frozen-lockfile
bun run typecheck
bun test
```

## Contributing & Security

- See [CONTRIBUTING.md](./CONTRIBUTING.md) for development workflow and safety invariants.
- See [SECURITY.md](./SECURITY.md) for the security model and reporting guidelines.

## License

[MIT](./LICENSE) © system1970
