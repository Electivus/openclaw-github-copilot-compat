# Design

**Goal:** an installable OpenClaw provider for GitHub Copilot that streams Responses over WebSocket on models that advertise `ws:/responses`, runs Claude and Gemini on Chat Completions, and offers Copilot Fusion Standard, next to the unchanged native `github-copilot` provider.

## Shape

- **Own id `github-copilot-compat`.** OpenClaw 2026.12.5 rejects a second owner for `github-copilot` (`src/plugins/registry-registrars-providers.ts`), and changing the native provider is not installable.
- **Route per model** (`src/routes.ts`): a discriminated union, `ws-responses | chat-completions | unsupported`, computed from the account's `/models` row (endpoints, policy, streaming, tool calls). Never from the model name. A model that advertises `ws:/responses` runs on the WebSocket only.
- **Prices** (`src/pricing.ts`): `billing.token_prices` from a second `/models` request with `X-GitHub-Api-Version: 2026-06-01`, the only one that lists billing. Credits per `batch_size` tokens at USD 0.01 a credit, converted to OpenClaw's USD per million, with a whole-request `tieredPricing` above the default tier's `context_max` when the long-context prices differ, and a running `billing.promo` discount. Routes and limits stay those of the unversioned request, whose windows are the default tier's. A Fusion turn is priced at 0.70 of the routed model (measured, see `docs/fusion.md`). The WebSocket stream prices its usage with the SDK's `calculateCost` and, when the terminal event carries `copilot_usage.total_nano_aiu`, records that billed amount as the total (`totalOrigin: "provider-billed"`, nano-AIU / 1e11 = USD); OpenClaw's Chat Completions transport prices from the model's `cost` only.
- **Claude one-hour cache** (`wrapStreamFn` in `src/provider.ts`): cache retention reaches the plugin through the hook's `extraParams` (`agents.*.params.cacheRetention`) or the turn's `cacheRetention` option; OpenClaw forwards the option to a stream only for providers whose cache it knows. With `long`, an `onPayload` step marks the system message and the last message with `copilot_cache_control: { type: "ephemeral", ttl: "1h" }` when the request's model is on Chat Completions and also lists `/v1/messages` in the catalog. The check runs per request, so a Fusion pick qualifies too.
- **Fusion session** (`src/fusion.ts`): the `routing | ready | compacted` state machine, keyed by OpenClaw's session id. The entry registers OpenClaw's `after_compaction` plugin hook, which marks the hook context's `sessionId` (and `previousSessionId` when the compaction rotated the session) as `compacted`.
- **Auth:** manifest `providerAuthAliases: { "github-copilot-compat": "github-copilot" }`. One sign-in with the native provider serves both. Runtime reads that profile through the public auth-store API (`src/auth-store.ts`) and resolves the account's API host with `/copilot_internal/user`, as the native provider does.

## Why a custom Responses stream (option B), not the standard transport (option A)

Rejected (A): OpenClaw's `openai-responses` transport takes its fetch only from the host (`createResponsesRequestFetch(model) ?? buildGuardedModelFetch(model)` → `host.buildModelFetch`, `packages/ai/src/transports/openai-responses-client.ts`). `StreamOptions` has no fetch or connector field, the transport factory is not exported to third-party plugins, and its native WebSocket mode is limited to official OpenAI endpoints. A plugin therefore cannot swap the wire under the standard Responses transport.

So the split is:

| Route | Transport |
| --- | --- |
| `ws-responses` | `createStreamFn` → `src/responses-stream.ts`: full history projected to Responses input, one socket per request via `openProviderWebSocket` (host proxy/TLS/SSRF policy), events reduced to OpenClaw's assistant stream. A reasoning model's request asks for `reasoning.encrypted_content`; each encrypted reasoning item is kept as a thinking block whose `thinkingSignature` is the item's JSON (OpenClaw's Responses convention) and is sent back, with `summary: []`, only when the assistant message came from the same wire model (`responseModel ?? model`). A tool result with images is sent as a list of `input_text` and `input_image` parts in `function_call_output.output`, as OpenClaw's own Responses transport does, when the model takes images. |
| `chat-completions` | OpenClaw's standard `openai-completions` transport; the plugin adds headers in `wrapStreamFn`, and with long cache retention an `onPayload` step that marks Claude requests with `copilot_cache_control` |
| `fusion` | `createStreamFn`: `/auto`, then the routed model's route with `Copilot-Session-Token` and `X-GitHub-Api-Version: 2026-09-21` |

## Not done

- Reasoning summaries are shown, not sent back. Encrypted reasoning is not carried across a Fusion reroute.
- Chat Completions cost is an estimate from list prices: OpenClaw's transport does not expose `copilot_usage`. The catalog drops the fraction of a credit.
- Fusion route state is per process: `agent --local` runs route again each time; a running Gateway keeps the session's route until it expires or OpenClaw compacts the session.
- Claude cache writes on Chat Completions are priced as input: Copilot's `usage` reported no cache writes when measured.
