// The account's /models row decides how a model is reached. Never inferred from its name.
import { ZERO_COST, type Cost } from "./pricing.ts";

export type CatalogRow = {
  id?: string;
  name?: string;
  vendor?: string;
  object?: string;
  model_picker_enabled?: boolean;
  policy?: { state?: string };
  supported_endpoints?: unknown;
  billing?: unknown;
  capabilities?: {
    type?: string;
    limits?: { max_context_window_tokens?: number; max_output_tokens?: number };
    supports?: { streaming?: boolean; tool_calls?: boolean; vision?: boolean; reasoning_effort?: string[] | null };
  };
};

export type Route =
  | { kind: "ws-responses" }
  | { kind: "chat-completions" }
  | { kind: "unsupported"; reason: string };

export function routeOf(row: CatalogRow): Route {
  const endpoints = Array.isArray(row.supported_endpoints) ? row.supported_endpoints.filter(e => typeof e === "string") : [];
  if (!row.id) return { kind: "unsupported", reason: "no id" };
  if (row.capabilities?.type !== "chat") return { kind: "unsupported", reason: "not a chat model" };
  // Same rule as native picker visibility: absent policy is unrestricted; any other explicit state is denied.
  const policy = row.policy?.state;
  if (policy !== undefined && policy !== "enabled") return { kind: "unsupported", reason: "policy " + policy };
  if (row.capabilities.supports?.streaming === false) return { kind: "unsupported", reason: "no streaming" };
  if (row.capabilities.supports?.tool_calls !== true) return { kind: "unsupported", reason: "no tool calls" };
  // A model that advertises the WebSocket runs there only, even when it also lists
  // /chat/completions (mai-code-2-flash answers 400 there, per the Pi reference).
  if (endpoints.includes("ws:/responses")) return { kind: "ws-responses" };
  if (endpoints.includes("/chat/completions")) return { kind: "chat-completions" };
  return { kind: "unsupported", reason: endpoints.includes("/responses") ? "HTTP-only Responses" : "no supported endpoint" };
}

// Copilot's Chat Completions dialect, as the native provider declares it.
export const CHAT_COMPLETIONS_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsUsageInStreaming: false,
  maxTokensField: "max_tokens",
} as const;

export type ModelDefinition = {
  id: string;
  name: string;
  api: "openai-responses" | "openai-completions";
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: Cost;
  contextWindow: number;
  maxTokens: number;
  compat?: Record<string, unknown>;
};

export function modelDefinition(row: CatalogRow & { id: string }, route: Exclude<Route, { kind: "unsupported" }>, cost: Cost = { ...ZERO_COST }): ModelDefinition {
  const supports = row.capabilities?.supports;
  const efforts = (supports?.reasoning_effort ?? []).filter(e => typeof e === "string");
  return {
    id: row.id,
    name: row.name?.trim() || row.id,
    api: route.kind === "ws-responses" ? "openai-responses" : "openai-completions",
    reasoning: efforts.length > 0,
    input: supports?.vision === false ? ["text"] : ["text", "image"],
    // USD per million tokens from the priced catalog (src/pricing.ts); 0 when it is unreadable.
    cost,
    contextWindow: row.capabilities?.limits?.max_context_window_tokens ?? 128_000,
    maxTokens: row.capabilities?.limits?.max_output_tokens ?? 16_384,
    ...(route.kind === "chat-completions"
      ? { compat: { ...CHAT_COMPLETIONS_COMPAT, ...(efforts.length ? { supportedReasoningEfforts: efforts } : {}) } }
      : efforts.length ? { compat: { supportedReasoningEfforts: efforts } } : {}),
  };
}

export const FUSION_MODEL_ID = "fusion";

// Before the first reply the routed model is unknown: use the smallest limits it could get.
export function fusionDefinition(models: readonly ModelDefinition[]): ModelDefinition {
  const min = (pick: (m: ModelDefinition) => number, fallback: number) => models.length ? Math.min(...models.map(pick)) : fallback;
  return {
    id: FUSION_MODEL_ID,
    name: "Copilot Fusion (Standard)",
    api: "openai-responses",
    reasoning: true,
    input: ["text"],
    // Priced per turn from the routed model (src/provider.ts).
    cost: { ...ZERO_COST },
    contextWindow: min(m => m.contextWindow, 128_000),
    maxTokens: min(m => m.maxTokens, 16_384),
  };
}
