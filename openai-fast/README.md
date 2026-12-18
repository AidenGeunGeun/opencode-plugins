# OpenAI Fast for OpenCode

Adds Fast model choices to OpenCode's existing ChatGPT subscription integration. Select **GPT-5.6
Sol Fast**, **Terra Fast**, **Luna Fast**, or **GPT-6 Astra Fast** and choose the reasoning effort
normally. Optional Ultrafast choices support **GPT-6 Astra**, **GPT-6.1 Sol**, **GPT-6.2 Astra**, and **GPT-6.2 Sol**,
including XHIGH.
Standard model choices keep their existing behavior.

The plugin clones available base catalog models, including their reasoning variants. OpenCode
applies user model configuration afterward, so mirror custom limits and reasoning defaults on the
regular and Fast model IDs. Configure each Fast alias with its canonical `modelID` and priority body
as well; this keeps aliases usable before the remote model catalog finishes loading. Requests use
the canonical model ID and the selected mode's `service_tier` in the model and every reasoning
variant. Only the legacy Codex route receives `x-codex-routing-hint`; the public SIWC route does
not. OpenCode owns OAuth, streaming, WebSocket connections, retries, and session history.

GPT-6 Sol, Terra, and Luna aliases, and aliases for point releases such as GPT-6.1 Sol, are added
only when their enabled base models appear in the OpenCode catalog. An alias does not grant model access or guarantee priority capacity. For ChatGPT
authentication, the response object's `service_tier` is not an end-to-end Fast indicator; `default`
does not mean Fast was ignored. See the [Codex maintainer
explanation](https://github.com/openai/codex/issues/14204#issuecomment-4033184620). Validate request
routing separately from throughput.

## Setup

This package targets the `@opencode/plugin` 2.5.1 API. Build with Bun:

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

Add the built directory to OpenCode's `plugins` configuration:

```json
{ "package": "/Users/you/projects/opencode-plugins/openai-fast/dist" }
```

Ultrafast alias generation is off by default. To enable it explicitly:

```json
{
  "package": "/Users/you/projects/opencode-plugins/openai-fast/dist",
  "options": { "ultrafast": true }
}
```

This adds `gpt-6-astra-ultrafast`, `gpt-6.1-sol-ultrafast`, `gpt-6.2-astra-ultrafast`, and
`gpt-6.2-sol-ultrafast` only when their enabled base
models exist. It works on the legacy Codex route and OpenCode's account-bound OAuth catalog for
public Sign in with ChatGPT (SIWC). API-key catalogs and custom endpoints are left unchanged.
Existing native Fast and Ultrafast models take precedence over aliases. Enabling the option exposes
choices; it neither changes agent assignments nor verifies account entitlement.

For example, the corresponding model entry is:

```json
"gpt-6-astra-fast": {
  "modelID": "gpt-6-astra",
  "name": "GPT-6 Astra Fast",
  "body": { "service_tier": "priority" }
}
```

Keep a configured base model before its Fast alias in the model map so OpenCode can inherit it
during a cold start. Mirror any custom limits, reasoning defaults, and variant overrides in this
entry. The request hook reads the final effective catalog, including these configuration overrides,
to obtain the routing model ID. Explicitly configured Ultrafast aliases also receive legacy routing
without enabling automatic alias generation. Use `service_tier: "ultrafast"` in the alias body and
every variant body; inherited priority/default variant bodies would otherwise override that tier.
Models absent from the bundled catalog may initially use OpenCode's HTTP transport and switch to
its WebSocket transport when the remote catalog arrives. Provider transport settings remain yours
to configure; this plugin does not force HTTP or WebSockets.

Connect OpenAI using OpenCode's ChatGPT login. Fast uses included usage at 2.5x Standard and
purchased credits at 2x; Ultrafast uses included usage at 8x and purchased credits at 6x. Codex
Ultrafast requires Pro $500 or an eligible Enterprise/Edu plan. Public SIWC entitlement is decided
by the backend, not this plugin. See [Codex Speed](https://developers.openai.com/codex/speed) and
[Pricing](https://learn.chatgpt.com/docs/pricing). API-key accounts are outside this plugin's scope.

## Request reference

The legacy routing header follows Codex's request implementation in
[`rust-v0.164.0`](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/core/src/client.rs#L1280-L1295).
The body tier follows the [Ultrafast guide](https://developers.openai.com/api/docs/guides/ultrafast-mode).
This plugin adds no HTTP response interceptor and performs no custom transport or credential
handling.
