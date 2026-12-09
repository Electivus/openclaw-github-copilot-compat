# Copilot Fusion Standard in github-copilot-compat

`github-copilot-compat/fusion` asks Copilot which model to use and runs the session on it at the Fusion price.

**GitHub does not document `/auto` or the session token.** The contract below was measured on 2026-12-09 and in [Electivus/pi-github-copilot-compat@2e1230d](https://github.com/Electivus/pi-github-copilot-compat/tree/2e1230d45327076cfa21ca3a787965317a6def67) (README section "Copilot Fusion", `fusion.ts`). It can change. Official background: [Copilot Fusion](https://docs.github.com/en/copilot/concepts/models/copilot-fusion).

## Contract

1. `POST {account api}/auto` with `X-GitHub-Api-Version: 2026-09-21` and the body `{ prompt: <first 2,000 characters of the text the person wrote in the last user message>, tier: "balance", fusion: true, has_image? }`. The reply has `selected_model.id`, `session_token`, `expires_at` (seconds; 24 hours measured) and `selection_reason`.
2. Every request of the session to the routed model carries `Copilot-Session-Token` and `X-GitHub-Api-Version: 2026-09-21`: on the WebSocket handshake for `ws:/responses` models, and as request headers on Chat Completions.
3. The routed model's route comes from the account catalog, as for any other model. A pick with no route, such as Grok (Responses over HTTP only), ends the turn with an error that names the model. There is no fallback model and no HTTP substitution.

Router state (`src/fusion.ts`): `routing` (concurrent requests share one `/auto` call), `ready`, and `compacted` (routes again and keeps the old route if that fails). OpenClaw's `after_compaction` plugin hook moves a `ready` session to `compacted`, under the hook's `sessionId` and, when the compaction rotated the session, its `previousSessionId`. It lives in process memory, keyed by OpenClaw's session ID. An expired token routes again.

## Measured prices

Measured on 2026-12-09 on a Copilot Business seat. Values are `copilot_usage.token_details[].cost_per_batch`, in nano-AIU per million tokens.

| Routed model | API | Without the token | With the Fusion token |
| --- | --- | --- | --- |
| mai-code-2-flash | Responses over WebSocket | input 5.0e9, output 2.5e10 | input 3.5e9, output 1.75e10 |
| claude-opus-5.5 | `/chat/completions` | input 400e9, output 2000e9 | input 280e9, output 1400e9 |
| claude-opus-5.5 | `/v1/messages` | input 400e9, output 2000e9 | input 280e9, output 1400e9 |
| gpt-6-luna (through the plugin) | Responses over WebSocket | list: input 10e9, cache read 1e9, cache write 12e9 (12.5e9 implied), output 50e9 | input 7e9, cache read 0.7e9, cache write 8.75e9, output 35e9 |

Every measured pair is 0.70 of the price without the token, cache reads and writes included. Messages accepts the session token too. The Pi extension had measured only Chat Completions.

The prices without the token match the account catalog's list prices in credits per million tokens (`mai-code-2-flash` after its 50% promotion). The plugin therefore prices each Fusion turn at 0.70 of the routed model's catalog price (`FUSION_PRICE_FACTOR` in `src/pricing.ts`). That factor is this measurement, not a documented contract.

## Claude and Gemini picks

The plugin runs a Claude or Gemini pick on Chat Completions (OpenClaw's standard transport) with the session headers, as it runs its non-Fusion Claude and Gemini models. Messages would also be billed at the Fusion price, but the plugin does not use it. On 2026-12-09 a Fusion session through the plugin routed to `claude-opus-5.5`: `POST /auto`, then `POST /chat/completions` with the session token, and the reply ended with `stop`. OpenClaw's Chat Completions transport does not expose `copilot_usage`, so the cost OpenClaw shows for such a turn is the estimate above, not Copilot's billed amount.

## Routing input

OpenClaw appends a runtime-context block as the last user message of an agent turn. Sent to `/auto`, that block made Copilot rate a complex task as "medium complexity" and pick a smaller model. The plugin routes on the last user message that is not that block: it checks the SDK marker `isRuntimeContextMessage` and OpenClaw's `"OpenClaw runtime context:\n"` label.

From that message, `/auto` gets only the text the person wrote. OpenClaw 2026.12.5 adds around it a timestamp prefix, context blocks whose header ends with the marker `⟦openclaw:ctx⟧` (the "Conversation info" block carries the sender's name and ids), the Control UI's working context, message-tool delivery hints and a channel's context block; channel monitors may wrap the text in an envelope with the sender's label and put earlier group messages before a current-message marker. The routed model still gets the whole message. The plugin SDK does not export OpenClaw's stripper, so `src/routing-prompt.ts` follows its rules with copies of its strings; a later OpenClaw that changes them can let some of that text through to `/auto` again, where it only affects the routing. With `OPENCLAW_COPILOT_COMPAT_DEBUG=1`, the plugin logs the length and the first 200 characters of the prompt it sends.

## Not available

- Fusion High and Max: they are multi-model orchestration inside the Copilot runtime and are not reachable through `/auto`.
- Route state across process restarts. Each `openclaw agent --local` run routes again; a running Gateway keeps the route until it expires.
