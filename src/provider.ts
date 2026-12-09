// The github-copilot-compat provider: catalog from the account, a route per model, and
// one stream per route. Network and the default transport are injected for tests.
import { createHash } from "node:crypto";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createAssistantMessageEventStream, isRuntimeContextMessage, type AssistantMessageEvent } from "openclaw/plugin-sdk/llm";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { isNonSecretApiKeyMarker } from "openclaw/plugin-sdk/provider-auth";
import { buildAssistantMessage, createEmptyTransportUsage } from "openclaw/plugin-sdk/provider-transport-runtime";
import { resolveGithubToken } from "./auth-store.ts";
import { createCatalogCache, fetchCatalog, resolveAccountApi, CopilotHttpError, type HttpJson } from "./copilot-api.ts";
import { createFusionRouter, FUSION_API_VERSION, FusionRouteError, type FusionRouter } from "./fusion.ts";
import { costFromBilling, FUSION_PRICE_FACTOR, PRICES_API_VERSION, scaleCost, ZERO_COST, type Cost } from "./pricing.ts";
import { identityHeaders, turnHeaders } from "./identity.ts";
import { createWebSocketStream, type OpenSocket } from "./responses-stream.ts";
import { routingPrompt } from "./routing-prompt.ts";
import { CHAT_COMPLETIONS_COMPAT, FUSION_MODEL_ID, fusionDefinition, modelDefinition, routeOf, type CatalogRow } from "./routes.ts";

export const PROVIDER_ID = "github-copilot-compat";
type ProviderPlugin = Parameters<OpenClawPluginApi["registerProvider"]>[0];
type Model = Parameters<StreamFn>[0];
type Context = Parameters<StreamFn>[1];
type Options = NonNullable<Parameters<StreamFn>[2]>;

export type ProviderDeps = {
  integrationId: string;
  http: HttpJson;
  openSocket: OpenSocket;
  // OpenClaw's standard transport, used for Chat Completions picks inside a Fusion session.
  delegate: StreamFn;
  userUrl?: string;
  // Fusion routing log: the selected model and Copilot's reason, always at debug level; with
  // debugPrompts, also the length and first 200 characters of the prompt sent to /auto.
  log?: { debug(message: string): void; info(message: string): void };
  debugPrompts?: boolean;
  // Test seam; production reads the aliased github-copilot sign-in.
  resolveToken?: typeof resolveGithubToken;
  // Test seam for promotion end dates.
  now?: () => number;
  // Shared with the after_compaction hook (index.ts), which marks compacted sessions.
  fusionRouter?: FusionRouter;
};

function stringHeaders(headers: Options["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) if (typeof value === "string") out[name] = value;
  return out;
}

// OpenClaw appends its runtime-context block (exec sessions, time, ...) as the last user
// message of an agent turn. Fusion must route on what the person wrote, so skip that block:
// by the SDK's marker, or by the label OpenClaw puts on it when it is serialized as text.
const RUNTIME_CONTEXT_LABEL = "OpenClaw runtime context:\n";
function isRuntimeContext(message: Context["messages"][number]): boolean {
  if (message.role !== "user") return false;
  if (isRuntimeContextMessage(message as Parameters<typeof isRuntimeContextMessage>[0])) return true;
  const text = typeof message.content === "string" ? message.content : message.content.find(p => p.type === "text")?.text ?? "";
  return text.startsWith(RUNTIME_CONTEXT_LABEL);
}
// /auto gets only what the person wrote: see routing-prompt.ts.
export function lastUserTurn(messages: Context["messages"]) {
  const last = messages.findLast(m => m.role === "user" && !isRuntimeContext(m));
  if (!last || last.role !== "user") return { prompt: "", hasImage: false };
  const parts = typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content;
  const text = parts.map(p => p.type === "text" ? p.text : "").filter(Boolean).join("\n");
  return { prompt: routingPrompt(text), hasImage: parts.some(p => p.type === "image") };
}

// A profile stored by secret reference reaches hooks as a marker such as "secretref-managed".
// A marker is never a token: never send it to GitHub or Copilot.
export function secretValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && !isNonSecretApiKeyMarker(trimmed) ? trimmed : undefined;
}

// OpenClaw's prompt-cache retention (agents.*.params.cacheRetention, or a turn's option). OpenClaw
// hands it to the stream only for providers whose cache it knows, so the hook context carries it here.
type Retention = "none" | "short" | "long";
const retentionOf = (value: unknown): Retention | undefined =>
  value === "none" || value === "short" || value === "long" ? value : undefined;

// Copilot caches a Claude prompt for five minutes by itself. With long retention, mark the system
// prompt and the last message so Copilot keeps the prefix up to each mark for one hour, at the higher
// one-hour write price (as pi-github-copilot-compat does with PI_CACHE_RETENTION=long).
function markOneHourCache(payload: unknown) {
  const messages = (payload as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return;
  const system = messages.find(m => m?.role === "system" || m?.role === "developer");
  for (const message of new Set([system, messages.at(-1)])) {
    if (message && typeof message === "object") message.copilot_cache_control = { type: "ephemeral", ttl: "1h" };
  }
}

function failedStream(model: Model, message: string, aborted = false) {
  const events = createAssistantMessageEventStream();
  const error = buildAssistantMessage({ model, content: [], stopReason: aborted ? "aborted" : "error", usage: createEmptyTransportUsage() });
  error.errorMessage = message;
  events.push({ type: "start", partial: error });
  events.push({ type: "error", reason: error.stopReason as "error" | "aborted", error });
  events.end();
  return events;
}

export function createCopilotProvider(deps: ProviderDeps): ProviderPlugin {
  const identity = identityHeaders(deps.integrationId);
  // Debug mode writes to the logger and to stderr, so a local CLI run shows it too.
  const debug = (message: string) => {
    deps.log?.info(message);
    process.stderr.write("[github-copilot-compat] " + message + "\n");
  };
  const cache = createCatalogCache();
  const priceCache = createCatalogCache();
  const router = deps.fusionRouter ?? createFusionRouter();
  const ws = createWebSocketStream({ openSocket: deps.openSocket });
  const now = deps.now ?? Date.now;
  const accountKey = (baseUrl: string, token: string) => baseUrl + "#" + createHash("sha256").update(token).digest("hex");
  const rows = (baseUrl: string, token: string, signal?: AbortSignal) =>
    cache(accountKey(baseUrl, token), () => fetchCatalog(deps.http, baseUrl, token, identity, signal));
  // Prices come from a second, versioned catalog request: only that one lists billing. Its rows
  // also advertise the long-context windows, which this provider does not adopt; routes and limits
  // stay those of the unversioned catalog. Unreadable prices leave every cost at 0.
  const prices = (baseUrl: string, token: string, signal?: AbortSignal): Promise<Map<string, Cost>> =>
    priceCache(accountKey(baseUrl, token), () => fetchCatalog(deps.http, baseUrl, token, { ...identity, "X-GitHub-Api-Version": PRICES_API_VERSION }, signal))
      .then(list => new Map(list.flatMap(row => {
        const cost = typeof row.id === "string" ? costFromBilling(row.billing, now()) : undefined;
        return cost ? [[row.id!, cost] as const] : [];
      })), error => {
        deps.log?.debug("Copilot prices unavailable: " + (error instanceof Error ? error.message : String(error)));
        return new Map<string, Cost>();
      });
  const rowFor = async (model: Model, token: string, id: string, signal?: AbortSignal): Promise<CatalogRow | undefined> =>
    (await rows(model.baseUrl, token, signal)).find(row => row.id === id);

  const webSocketModel: StreamFn = (model, context, options) => {
    // Admission per turn from the account catalog: a configured model that the account does
    // not advertise on ws:/responses never opens a socket.
    const events = createAssistantMessageEventStream();
    void (async () => {
      const token = secretValue(options?.apiKey);
      if (!token) {
        for await (const event of failedStream(model, "No usable GitHub Copilot credential for this turn")) events.push(event);
        return events.end();
      }
      const row = await rowFor(model, token, model.id, options?.signal).catch(() => undefined);
      const inner = row && routeOf(row).kind === "ws-responses"
        ? ws(model, context, { ...options, apiKey: token }, { wireModel: model.id, headers: { ...identity, ...turnHeaders(context.messages), ...stringHeaders(options?.headers) } })
        : failedStream(model, `${model.id} is not advertised on ws:/responses for this Copilot account`);
      for await (const event of inner) events.push(event);
      events.end();
    })();
    return events;
  };

  const fusionModel: StreamFn = (model, context, options) => {
    if (!options?.sessionId) return failedStream(model, "Copilot Fusion requires a session");
    const token = secretValue(options.apiKey);
    if (!token) return failedStream(model, "No usable GitHub Copilot credential for this turn");
    const signal = options.signal ?? new AbortController().signal;
    const events = createAssistantMessageEventStream();
    void (async () => {
      let inner;
      try {
        const [catalog, priced] = await Promise.all([rows(model.baseUrl, token, signal), prices(model.baseUrl, token, signal)]);
        const { prompt, hasImage } = lastUserTurn(context.messages);
        const route = await router.route({
          sessionId: options.sessionId!, prompt, hasImage, signal,
          reachable: async id => { const row = catalog.find(r => r.id === id); return !!row && routeOf(row).kind !== "unsupported"; },
          auto: async (body, s) => {
            if (deps.debugPrompts) debug(`fusion /auto prompt (${body.prompt.length} chars): ${JSON.stringify(body.prompt.slice(0, 200))}`);
            const res = await deps.http(model.baseUrl + "/auto", { method: "POST", headers: { ...identity, Authorization: "Bearer " + token, "Content-Type": "application/json", "X-GitHub-Api-Version": FUSION_API_VERSION }, body: JSON.stringify(body) }, s);
            if (res.status !== 200) throw new FusionRouteError(`Fusion routing failed with HTTP ${res.status}`);
            return JSON.parse(res.text);
          },
        });
        const routedNote = `fusion routed to ${route.modelId}: ${route.reason ?? "(no reason)"}`;
        if (deps.debugPrompts) debug(routedNote); else deps.log?.debug(routedNote);
        const row = catalog.find(r => r.id === route.modelId)!;
        const routeKind = routeOf(row);
        if (routeKind.kind === "unsupported") throw new FusionRouteError(`Copilot Fusion picked ${route.modelId}, which this provider cannot reach`);
        // Every request of the session carries the token, so every one is priced at the Fusion rate.
        const definition = modelDefinition(row as CatalogRow & { id: string }, routeKind, scaleCost(priced.get(route.modelId) ?? ZERO_COST, FUSION_PRICE_FACTOR));
        const session = { "Copilot-Session-Token": route.sessionToken, "X-GitHub-Api-Version": FUSION_API_VERSION };
        const headers = { ...identity, ...turnHeaders(context.messages), ...stringHeaders(options.headers), ...session };
        if (routeKind.kind === "ws-responses") {
          inner = ws({ ...model, compat: definition.compat, reasoning: definition.reasoning, cost: definition.cost }, context, { ...options, apiKey: token }, { wireModel: route.modelId, headers });
        } else {
          // Claude and Gemini picks: OpenClaw's own Chat Completions transport, with the token.
          const routed = { ...model, id: route.modelId, name: definition.name, api: "openai-completions", compat: { ...CHAT_COMPLETIONS_COMPAT, ...definition.compat }, reasoning: definition.reasoning, maxTokens: definition.maxTokens, contextWindow: definition.contextWindow, cost: definition.cost } as Model;
          inner = await deps.delegate(routed, context, { ...options, apiKey: token, headers });
        }
        for await (const event of inner) {
          if (event.type === "done" || event.type === "error") {
            const m = event.type === "done" ? event.message : event.error;
            m.model = model.id;
            m.responseModel = route.modelId;
          }
          events.push(event as AssistantMessageEvent);
        }
      } catch (error) {
        const failed = failedStream(model, error instanceof Error ? error.message : String(error), signal.aborted);
        for await (const event of failed) events.push(event);
      }
      events.end();
    })();
    return events;
  };

  const offersMessages = async (model: Model, token: string | undefined) => {
    const row = token ? await rowFor(model, token, model.id).catch(() => undefined) : undefined;
    return Array.isArray(row?.supported_endpoints) && row.supported_endpoints.includes("/v1/messages");
  };

  const resolveToken = deps.resolveToken ?? resolveGithubToken;
  // Account catalog projected to OpenClaw model definitions, plus the Fusion virtual model.
  const definitionsFor = async (token: string, signal?: AbortSignal) => {
    const baseUrl = await resolveAccountApi(deps.http, token, signal, deps.userUrl);
    const [catalog, priced] = await Promise.all([rows(baseUrl, token, signal), prices(baseUrl, token, signal)]);
    const definitions = [];
    for (const row of catalog) {
      const route = routeOf(row);
      if (route.kind !== "unsupported") definitions.push(modelDefinition(row as CatalogRow & { id: string }, route, priced.get(row.id!)));
    }
    return { baseUrl, models: [...definitions, fusionDefinition(definitions.filter(d => d.api === "openai-responses"))] };
  };
  const prepared = new WeakMap<object, Map<string, any>>();

  return {
    id: PROVIDER_ID,
    label: "GitHub Copilot (compat)",
    // Sign in once with the native provider: the manifest aliases this provider's auth to github-copilot.
    auth: [],
    catalog: {
      order: "late",
      run: async ctx => {
        // Prefer the discovery credential the host resolved; otherwise resolve the aliased
        // github-copilot profile (tokenRef included), as runtime does. Never the raw apiKey marker.
        const resolved = ctx.resolveProviderApiKey(PROVIDER_ID);
        const token = secretValue(resolved.discoveryApiKey)
          ?? await resolveToken({ agentDir: ctx.agentDir, config: ctx.config, env: ctx.env, profileId: resolved.profileId })
          ?? secretValue(resolved.apiKey);
        if (!token) return null;
        const { baseUrl, models } = await definitionsFor(token);
        return { provider: { baseUrl, api: "openai-responses", models } };
      },
    },
    // Runtime resolution of github-copilot-compat/<id>, from the live account catalog.
    prepareDynamicModel: async ctx => {
      const token = await resolveToken({ agentDir: ctx.agentDir, config: ctx.config, profileId: ctx.authProfileId });
      const byId = new Map<string, any>();
      if (token) {
        const { baseUrl, models } = await definitionsFor(token).catch(() => ({ baseUrl: "", models: [] }));
        for (const model of models) byId.set(model.id, { ...model, provider: PROVIDER_ID, baseUrl });
      }
      prepared.set(ctx.modelRegistry, byId);
    },
    resolveDynamicModel: ctx => prepared.get(ctx.modelRegistry)?.get(ctx.modelId),
    preferRuntimeResolvedModel: () => true,
    prepareRuntimeAuthV2: async ctx => {
      const c = ctx as typeof ctx & { agentDir?: string; config?: any; env?: NodeJS.ProcessEnv; profileId?: string };
      const githubToken = secretValue(ctx.apiKey) ?? await resolveToken({ agentDir: c.agentDir, config: c.config, env: c.env, profileId: c.profileId });
      if (!githubToken) throw new Error("No usable GitHub Copilot sign-in: run openclaw models auth login-github-copilot");
      return { apiKey: githubToken, baseUrl: await resolveAccountApi(deps.http, githubToken, ctx.signal, deps.userUrl) };
    },
    createStreamFn: ctx => {
      if (ctx.modelId === FUSION_MODEL_ID) return fusionModel;
      if (ctx.model?.api === "openai-responses") return webSocketModel;
      return undefined; // Chat Completions: OpenClaw's standard transport.
    },
    wrapStreamFn: ctx => {
      const inner = ctx.streamFn;
      if (!inner) return undefined;
      const configured = retentionOf(ctx.extraParams?.cacheRetention);
      // The catalog lookup needs the GitHub sign-in itself: on Chat Completions the host keeps the
      // request credential to its own fetch, and options.apiKey is not usable against /models.
      let signIn: Promise<string | undefined> | undefined;
      const githubToken = () => signIn ??= resolveToken({ agentDir: ctx.agentDir, config: ctx.config }).catch(() => undefined);
      return (model, context, options) => {
        const longCache = (retentionOf(options?.cacheRetention) ?? configured) === "long";
        const next = options?.onPayload;
        return inner(model, context, {
          ...options,
          headers: { ...identity, ...turnHeaders(context.messages), ...options?.headers },
          // The request's own model decides: a Fusion session learns it only after routing. Only
          // Chat Completions models that also offer Anthropic Messages (Claude) take the mark.
          ...(longCache ? { onPayload: async (payload: unknown, payloadModel: Model) => {
            if (payloadModel.api === "openai-completions" && await offersMessages(payloadModel, await githubToken())) markOneHourCache(payload);
            const replaced = await next?.(payload, payloadModel);
            return replaced === undefined ? payload : replaced;
          } } : {}),
        });
      };
    },
  } as ProviderPlugin;
}

export { CopilotHttpError };
