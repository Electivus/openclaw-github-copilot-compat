# GitHub Copilot compat provider for OpenClaw

An [OpenClaw](https://github.com/openclaw/openclaw) provider plugin, `github-copilot-compat`, for GitHub Copilot. It runs next to OpenClaw's built-in `github-copilot` provider and does not change it.

- **Responses over WebSocket** for the models whose account catalog advertises `ws:/responses` (GPT and MAI Code). One socket per request. If the socket fails, the turn ends with an error: the plugin never falls back to HTTP and never resends a request after sending it. Requests are stateless (`store: false`), so the plugin asks for each reply's encrypted reasoning (`include: ["reasoning.encrypted_content"]`), keeps it in the reply's thinking block, and sends it back with the next request to the same model. It never sends reasoning to another model, including after a Fusion session moves to another model. An image in a tool result goes out as an `input_image` part of the `function_call_output` on models that take images.
- **Chat Completions** for the models that advertise `/chat/completions` and not `ws:/responses` (Claude and Gemini), through OpenClaw's standard transport.
- **Copilot Fusion Standard** as the model `github-copilot-compat/fusion`.

Each model's route comes from your account's `/models` catalog, never from its name. Models that offer Responses only over HTTP (Grok) are left out.

The plugin exists for the same reason as [hermes-github-copilot-compat](https://github.com/Electivus/hermes-github-copilot-compat) and [pi-github-copilot-compat](https://github.com/Electivus/pi-github-copilot-compat): networks and organizations where the built-in provider's transports are blocked or refused, and only Chat Completions and Responses over WebSocket work.

This is an independent project. It is not affiliated with, endorsed by, or supported by GitHub or the OpenClaw maintainers. It uses your own Copilot subscription, and your use of Copilot stays under GitHub's terms.

## Requirements

- OpenClaw 2026.12.5 or later.
- A GitHub Copilot subscription on github.com. GHE.com accounts (`*.ghe.com`, data residency) are not supported.

## Install

Build a package and install it by copy:

    git clone https://github.com/Electivus/openclaw-github-copilot-compat.git
    cd openclaw-github-copilot-compat
    sh scripts/pack.sh
    openclaw plugins install .scratch/github-copilot-compat-0.2.0.tgz --force --accept-capabilities

`scripts/pack.sh` bundles `index.ts` and `src/` into `dist/index.js` with the `bun` that ships with OpenClaw, then writes a ustar archive. Set `BUN=/path/to/bun` to use another `bun`. OpenClaw installs an archive only when it contains compiled JavaScript, and it rejects archives with a global PAX header, which `git archive` of a commit produces. `--force` confirms a local source outside ClawHub, and the installer warns that it cannot verify the archive's provenance.

A running Gateway applies the plugin right away. Check it with `openclaw plugins inspect github-copilot-compat`.

For development, link the checkout instead: `openclaw plugins install --link . --force --accept-capabilities`. When `dist/index.js` exists, OpenClaw loads it instead of `index.ts`, so run `sh scripts/build.sh` after each change or delete `dist/`.

## Sign in

The plugin reuses the built-in provider's sign-in through `providerAuthAliases`, so you sign in once. Use the Control UI (**Settings → Models → GitHub Copilot**), or this command while the Gateway is stopped:

    openclaw models auth login-github-copilot

The sign-in can end with "no eligible live model could be selected" when your organization refuses the built-in provider's client identity (see [Client identity](#client-identity)). The plugin still works. List its models:

    openclaw models list --provider github-copilot-compat --refresh

## Choose a model

Use your account's model IDs with the provider prefix:

    openclaw agent --model github-copilot-compat/gpt-6-luna --message "..."
    openclaw agent --model github-copilot-compat/claude-sonnet-5.5 --message "..."
    openclaw agent --model github-copilot-compat/fusion --message "..."

## Client identity

The plugin sends `Copilot-Integration-Id: vscode-chat` by default. OpenClaw's built-in provider sends `copilot-developer-cli`, the Copilot CLI integration, and an organization that disables the Copilot CLI policy answers its `/models` request with HTTP 403. Every other header is the one the built-in provider sends. Set another value in `plugins.entries.github-copilot-compat.config.integrationId`.

## Copilot Fusion

`fusion` asks Copilot's `/auto` endpoint for a model (`tier: "balance"`) and runs the session on that model with a session token: over WebSocket when the model advertises `ws:/responses`, over Chat Completions for Claude and Gemini. If Copilot picks a model that the plugin cannot reach, the turn ends with an error that names the model. `/auto` gets only the text the person wrote in the last user message: not the runtime context, the sender's name and ids, or the other blocks OpenClaw adds around it ([routing input](docs/fusion.md#routing-input)).

On 2026-12-09, on a Copilot Business seat, the session token priced every measured pair at 70% of the model's list price: over WebSocket (`mai-code-2-flash`), and for Claude Opus 5.5 on both Chat Completions and Messages. GitHub documents a 30% discount on model costs with [Copilot Fusion](https://docs.github.com/en/copilot/concepts/models/copilot-fusion) on paid plans until 2026-12-31. Details: [docs/fusion.md](docs/fusion.md).

**GitHub does not document `/auto` or the session token.** The contract was measured live and in [pi-github-copilot-compat](https://github.com/Electivus/pi-github-copilot-compat), and it can change. Only Fusion Standard is available. High and Max run inside the Copilot runtime and are not reachable this way. The route lives in memory: a running Gateway keeps a session's route until the token expires (24 hours), and each `openclaw agent --local` run routes again. After OpenClaw compacts a session (its `after_compaction` plugin hook), the next turn asks `/auto` again with the last user message; if that routing fails, the session keeps its model.

## Cost

OpenClaw shows each reply's cost from the model's price and the reply's token counts. Prices come from your account's `/models` catalog. Copilot lists them only when the catalog is requested with `X-GitHub-Api-Version: 2026-06-01`, so the plugin requests it a second time with that header and reads `billing.token_prices` from it. Routes and limits still come from the catalog without the header: the versioned one also advertises long-context windows (1,000,000 tokens on `gpt-6-luna` instead of 400,000), and the plugin does not adopt them.

- The catalog lists whole credits per `batch_size` tokens, and a credit is USD 0.01, as [pi-github-copilot-compat](https://github.com/Electivus/pi-github-copilot-compat) documents. The plugin converts them to USD per million tokens. A free model lists a `batch_size` of 0 and every price at 0.
- When the `long_context` tier has other prices than the `default` tier, a request whose prompt is above the default tier's `context_max` costs the long-context prices, for the whole request.
- A running promotion in `billing.promo` (`discount_percent` until `ends_at`) is taken off every price. MAI Code 2 and MAI Code 2 Flash had a 50% promotion in December 2026, and the price measured without the Fusion token matched the discounted one.
- A Fusion turn's estimate is 0.70 of the routed model's price, because every Fusion request carries the session token. That is the discount measured on 2026-12-09 (see [Copilot Fusion](#copilot-fusion)), not a contract. Over the WebSocket the recorded total is Copilot's own bill (below): on a Fusion turn routed to `gpt-6-luna`, Copilot billed every kind of token at 0.70 of its list price, and its cache writes at 8.75 credits per million, which is 0.70 of 12.5, not of the 12 the catalog lists.

On the WebSocket, Copilot reports each reply's billed amount in `copilot_usage.total_nano_aiu`, and the plugin records it as the reply's total cost (an AIU is a catalog credit, so USD 0.01). On 2026-12-09, for a `gpt-5.6-luna` reply, that amount (446,550,000 nano-AIU) equalled the catalog estimate (USD 0.0044655). On Chat Completions the cost is the estimate: OpenClaw's transport does not expose `copilot_usage`. The catalog drops the fraction of a credit (it lists 12 for `gpt-6-luna` cache writes, which Pi infers to be 12.5). If the priced catalog cannot be read, estimates show 0.

## Claude prompt cache

Copilot caches a Claude prompt for five minutes by itself. With OpenClaw's long cache retention, the plugin marks the system prompt and the last message of each Chat Completions request to a model that also lists `/v1/messages` (the Claude models) with `copilot_cache_control: { "type": "ephemeral", "ttl": "1h" }`, as [pi-github-copilot-compat](https://github.com/Electivus/pi-github-copilot-compat) does. Copilot then keeps the prefix up to each mark for one hour. Turn it on per model or for every model:

    agents:
      defaults:
        models:
          "github-copilot-compat/claude-sonnet-5.5":
            params:
              cacheRetention: "long"

A Fusion session routed to Claude gets the marks too. Pi measured a one-hour write at twice the input price, against 1.25 times for the five-minute cache, so long retention pays off when a session pauses for more than five minutes. GitHub does not document `ttl` on Chat Completions. On 2026-12-09, with `claude-haiku-4.5` and long retention, Copilot accepted the marks, and a request sent 414 seconds after the previous one, past the five-minute lifetime, still read 21,882 prompt tokens from the cache. In those replies Copilot's Chat Completions `usage` reported cache reads but no cache writes, so OpenClaw's estimate counts the written tokens as input.

## Debugging

Set `OPENCLAW_COPILOT_COMPAT_DEBUG=1` in OpenClaw's environment to log, for each Fusion routing, the length and the first 200 characters of the text sent to `/auto`, and the chosen model with Copilot's `selection_reason`. Without the variable, the chosen model and the reason go to the debug log only. No token is logged.

## Limitations

- Reasoning summaries appear as thinking when Copilot sends them; they are not sent back. A reply's reasoning without a summary shows as an empty thinking block that carries the encrypted item.
- On Chat Completions (Claude, Gemini), cost is an estimate from the catalog's list prices (see [Cost](#cost)); OpenClaw's transport does not expose Copilot's billed amount.

Design and rejected alternatives: [docs/design.md](docs/design.md).

## Development

The tests run offline against a loopback server, with synthetic credentials and redacted recordings of real Copilot traffic in `test/fixtures`. They need the `openclaw` package:

    npm install --no-save --ignore-scripts openclaw@2026.12.5
    npm test                                # against index.ts
    npm run build && npm run test:dist      # against dist/index.js
    sh scripts/pack.sh && sh scripts/verify-install.sh .scratch/github-copilot-compat-0.2.0.tgz

`scripts/verify-install.sh` installs the archive by copy into a throwaway OpenClaw profile (`~/.openclaw-compat-pack-check`) and checks that the real loader loads it. It never touches your default profile. It uses the newest OpenClaw under `~/.openclaw/runtime`; set `OPENCLAW_PACKAGE` to another `openclaw` package directory.

## License

[MIT](LICENSE)
