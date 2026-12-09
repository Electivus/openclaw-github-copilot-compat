// OpenClaw StreamFn for Copilot models that advertise ws:/responses. The request is the
// full conversation (Responses is stateless here: store false); events are reduced into
// OpenClaw's assistant-message stream. The standard openai-responses transport cannot
// take this wire: its fetch comes only from the host (see docs/design.md).
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { calculateCost, createAssistantMessageEventStream, type Context, type ToolCall } from "openclaw/plugin-sdk/llm";
import { buildAssistantMessage, createEmptyTransportUsage, stripSystemPromptCacheBoundary, transformTransportMessages } from "openclaw/plugin-sdk/provider-transport-runtime";
import type { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import { runSocketTurn, WireError, type ServerEvent } from "./ws-wire.ts";

type StreamArgs = Parameters<StreamFn>;
type Model = StreamArgs[0];
type Options = NonNullable<StreamArgs[2]>;
export type OpenSocket = (params: { url: string; baseUrl: string; headers: Record<string, string>; signal: AbortSignal }) => Promise<WebSocket>;

// Copilot accepts ids of at most 64 safe characters; OpenClaw ids may be "call|item" pairs.
export function callId(id: string): string {
  const base = (id.split("|")[0] || id).replace(/[^A-Za-z0-9_-]/g, "_");
  return base.slice(0, 64) || "call";
}

function toolResultText(content: readonly { type: string; text?: string }[]): string {
  const parts = content.map(part => part.type === "text" ? part.text ?? "" : "[image omitted]");
  return parts.join("\n") || "(no output)";
}

const inputImage = (part: { mimeType: string; data: string }) => ({ type: "input_image", image_url: `data:${part.mimeType};base64,${part.data}`, detail: "auto" });

// A tool result with images becomes a list of input_text and input_image parts, the Responses
// format OpenClaw's own transport sends. A model without image input keeps the text form; OpenClaw's
// transcript transform has already replaced its images with a placeholder.
function toolResultOutput(content: Extract<Context["messages"][number], { role: "toolResult" }>["content"], model: Model): string | unknown[] {
  if (!model.input.includes("image") || !content.some(part => part.type === "image")) return toolResultText(content);
  const parts: unknown[] = [];
  for (const part of content) {
    if (part.type === "image") parts.push(inputImage(part));
    else if (part.text) parts.push({ type: "input_text", text: part.text });
  }
  return parts;
}

// An encrypted reasoning item, as kept in a thinking block's thinkingSignature (OpenClaw's
// convention for Responses reasoning). Summaries are not sent back.
function reasoningItem(signature: string | undefined): { type: "reasoning"; id?: string; summary: []; encrypted_content: string } | undefined {
  if (!signature) return undefined;
  let item: unknown;
  try { item = JSON.parse(signature); } catch { return undefined; }
  const r = item as { type?: unknown; id?: unknown; encrypted_content?: unknown } | null;
  if (r?.type !== "reasoning" || typeof r.encrypted_content !== "string" || !r.encrypted_content) return undefined;
  return { type: "reasoning", ...(typeof r.id === "string" && r.id ? { id: r.id } : {}), summary: [], encrypted_content: r.encrypted_content };
}

export function projectInput(context: Context, model: Model, wireModel = model.id): unknown[] {
  const input: unknown[] = [];
  for (const message of transformTransportMessages(context.messages, model)) {
    if (message.role === "user") {
      const parts = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
      input.push({ role: "user", content: parts.map(part => part.type === "text"
        ? { type: "input_text", text: part.text }
        : inputImage(part)) });
    } else if (message.role === "assistant") {
      // Encrypted reasoning is bound to the model that produced it: send it back only to the same
      // wire model (a Fusion session can change models after a new routing).
      const sameWireModel = message.provider === model.provider && (message.responseModel ?? message.model) === wireModel;
      let text: string[] = [];
      const flush = () => {
        if (text.length) input.push({ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: text.join(""), annotations: [] }] });
        text = [];
      };
      for (const block of message.content) {
        if (block.type === "text") text.push(block.text);
        else if (block.type === "toolCall") {
          flush();
          input.push({ type: "function_call", call_id: callId(block.id), name: block.name, arguments: JSON.stringify(block.arguments ?? {}) });
        }
        else if (block.type === "thinking" && sameWireModel) {
          const reasoning = reasoningItem(block.thinkingSignature);
          if (reasoning) {
            flush();
            input.push(reasoning);
          }
        }
      }
      flush();
    } else if (message.role === "toolResult") {
      input.push({ type: "function_call_output", call_id: callId(message.toolCallId), output: toolResultOutput(message.content, model) });
    }
  }
  return input;
}

export function buildRequest(context: Context, model: Model, wireModel: string, options?: Options): Record<string, unknown> {
  const system = context.systemPrompt ? stripSystemPromptCacheBoundary(context.systemPrompt) : undefined;
  const efforts = (model.compat as { supportedReasoningEfforts?: string[] } | undefined)?.supportedReasoningEfforts;
  const level = options?.reasoning === "minimal" ? "low" : options?.reasoning;
  return {
    model: wireModel,
    store: false,
    stream: true,
    ...(system ? { instructions: system } : {}),
    input: projectInput(context, model, wireModel),
    // store is false, so reasoning continues across turns only if its encrypted form comes back.
    ...(model.reasoning ? { include: ["reasoning.encrypted_content"] } : {}),
    ...(context.tools?.length ? { tools: context.tools.map(tool => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.parameters, strict: false })), tool_choice: "auto" } : {}),
    ...(level && efforts?.includes(level) ? { reasoning: { effort: level } } : {}),
    ...(options?.maxTokens ? { max_output_tokens: options.maxTokens } : {}),
  };
}

function headersOf(options: Options | undefined, extra: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(options?.headers ?? {})) if (typeof value === "string") headers[name] = value;
  return { ...headers, ...extra };
}

export function createWebSocketStream(deps: { openSocket: OpenSocket }) {
  return (model: Model, context: Context, options: Options | undefined, call: { wireModel: string; headers?: Record<string, string> }) => {
    const events = createAssistantMessageEventStream();
    const message = buildAssistantMessage({ model, content: [], stopReason: "stop", usage: createEmptyTransportUsage() });
    if (call.wireModel !== model.id) message.responseModel = call.wireModel;
    const signal = options?.signal ?? new AbortController().signal;
    void (async () => {
      let started = false;
      try {
        if (!options?.apiKey) throw new WireError("No GitHub Copilot credential for this turn", false);
        if (!model.baseUrl) throw new WireError("No Copilot API base URL for this account", false);
        let body = buildRequest(context, model, call.wireModel, options);
        const patched = await options?.onPayload?.(body, model);
        if (patched !== undefined) body = patched as Record<string, unknown>;
        delete body.stream;
        const base = new URL(model.baseUrl);
        const url = "wss://" + base.host + base.pathname.replace(/\/+$/, "") + "/responses";
        const headers = { ...headersOf(options, call.headers ?? {}), Authorization: "Bearer " + options.apiKey };

        // Reducer state: one text block per message item, one tool call per function_call item.
        const texts = new Map<string, number>();
        const thinking = new Map<string, number>();
        const tools = new Map<string, { index: number; call: ToolCall; json: string; done: boolean }>();
        const start = () => { if (!started) { started = true; events.push({ type: "start", partial: message }); } };
        const textIndex = (item: string) => {
          let index = texts.get(item);
          if (index === undefined) {
            index = message.content.push({ type: "text", text: "" }) - 1;
            texts.set(item, index);
            events.push({ type: "text_start", contentIndex: index, partial: message });
          }
          return index;
        };
        start();
        const terminal = await runSocketTurn({
          frame: body, signal,
          open: s => deps.openSocket({ url, baseUrl: model.baseUrl, headers, signal: s }),
          onEvent(event: ServerEvent) {
            const item = event.item as Record<string, any> | undefined;
            switch (event.type) {
              case "response.output_text.delta": {
                const index = textIndex(String(event.item_id ?? "text"));
                const block = message.content[index];
                if (block.type !== "text" || typeof event.delta !== "string") throw new Error("Invalid text delta");
                block.text += event.delta;
                events.push({ type: "text_delta", contentIndex: index, delta: event.delta });
                break;
              }
              case "response.output_text.done": {
                const index = texts.get(String(event.item_id ?? "text"));
                const block = index === undefined ? undefined : message.content[index];
                if (block?.type === "text") events.push({ type: "text_end", contentIndex: index!, content: block.text, partial: message });
                break;
              }
              case "response.reasoning_summary_text.delta": {
                const key = String(event.item_id);
                let index = thinking.get(key);
                if (index === undefined) {
                  index = message.content.push({ type: "thinking", thinking: "" }) - 1;
                  thinking.set(key, index);
                  events.push({ type: "thinking_start", contentIndex: index, partial: message });
                }
                const block = message.content[index];
                if (block.type === "thinking" && typeof event.delta === "string") {
                  block.thinking += event.delta;
                  events.push({ type: "thinking_delta", contentIndex: index, delta: event.delta, partial: message });
                }
                break;
              }
              case "response.output_item.added":
                if (item?.type === "function_call") {
                  if (typeof item.id !== "string" || typeof item.call_id !== "string" || typeof item.name !== "string") throw new Error("Invalid function_call item");
                  const call: ToolCall = { type: "toolCall", id: item.call_id, name: item.name, arguments: {} };
                  const index = message.content.push(call) - 1;
                  tools.set(item.id, { index, call, json: "", done: false });
                  events.push({ type: "toolcall_start", contentIndex: index, partial: message });
                }
                break;
              case "response.function_call_arguments.delta": {
                const tool = tools.get(String(event.item_id));
                if (!tool || typeof event.delta !== "string") throw new Error("Unmatched tool-call delta");
                tool.json += event.delta;
                events.push({ type: "toolcall_delta", contentIndex: tool.index, delta: event.delta, partial: message });
                break;
              }
              case "response.output_item.done":
                if (item?.type === "function_call") {
                  const tool = tools.get(String(item.id));
                  if (!tool || item.status !== "completed") throw new Error("Incomplete tool call");
                  const parsed = JSON.parse(typeof item.arguments === "string" && item.arguments ? item.arguments : tool.json || "{}");
                  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Tool-call arguments are not an object");
                  tool.call.arguments = parsed;
                  tool.done = true;
                  events.push({ type: "toolcall_end", contentIndex: tool.index, toolCall: tool.call, partial: message });
                } else if (item?.type === "reasoning") {
                  const encrypted = typeof item.encrypted_content === "string" && item.encrypted_content ? item.encrypted_content : undefined;
                  let index = thinking.get(String(item.id));
                  // Most replies carry no summary: keep the encrypted item in a thinking block of its own.
                  if (index === undefined && encrypted) {
                    index = message.content.push({ type: "thinking", thinking: "" }) - 1;
                    thinking.set(String(item.id), index);
                    events.push({ type: "thinking_start", contentIndex: index, partial: message });
                  }
                  const block = index === undefined ? undefined : message.content[index];
                  if (block?.type === "thinking") {
                    if (encrypted) block.thinkingSignature = JSON.stringify({ type: "reasoning", ...(typeof item.id === "string" ? { id: item.id } : {}), summary: [], encrypted_content: encrypted });
                    events.push({ type: "thinking_end", contentIndex: index!, content: block.thinking, partial: message });
                  }
                }
                break;
              default:
                // Lifecycle, content-part and reasoning-part events carry nothing OpenClaw keeps.
                break;
            }
          },
        });
        const response = (terminal.response ?? {}) as Record<string, any>;
        if (typeof response.id === "string") message.responseId = response.id;
        if (typeof response.model === "string" && response.model !== model.id) message.responseModel = response.model;
        const usage = response.usage as Record<string, any> | undefined;
        if (usage) {
          // input_tokens counts cache reads and writes; each has its own price.
          const cached = usage.input_tokens_details?.cached_tokens ?? 0;
          const written = usage.input_tokens_details?.cache_write_tokens ?? 0;
          message.usage.input = Math.max(0, (usage.input_tokens ?? 0) - cached - written);
          message.usage.cacheRead = cached;
          message.usage.cacheWrite = written;
          message.usage.output = usage.output_tokens ?? 0;
          message.usage.totalTokens = usage.total_tokens ?? message.usage.input + cached + written + message.usage.output;
          calculateCost(model, message.usage);
        }
        // Copilot bills the reply in nano-AIU next to the response; an AIU is a catalog credit,
        // USD 0.01. That billed amount replaces the estimate's total, as OpenClaw does for a
        // provider-reported cost.
        const billed = (terminal.copilot_usage as { total_nano_aiu?: unknown } | undefined)?.total_nano_aiu;
        if (typeof billed === "number" && Number.isFinite(billed) && billed >= 0) {
          message.usage.cost.total = billed / 1e11;
          message.usage.cost.totalOrigin = "provider-billed";
        }
        if (terminal.type === "response.completed" && [...tools.values()].some(tool => !tool.done)) throw new WireError("Copilot completed with an unfinished tool call", true);
        if (terminal.type === "response.incomplete") {
          message.content = message.content.filter(block => block.type !== "toolCall");
          message.stopReason = "length";
          events.push({ type: "done", reason: "length", message });
        } else {
          const reason = tools.size > 0 ? "toolUse" : "stop";
          message.stopReason = reason;
          events.push({ type: "done", reason, message });
        }
      } catch (error) {
        if (!started) events.push({ type: "start", partial: message });
        // A failed or interrupted turn never exposes executable tool calls.
        message.content = message.content.filter(block => block.type !== "toolCall");
        message.stopReason = signal.aborted ? "aborted" : "error";
        message.errorMessage = error instanceof Error ? error.message : String(error);
        events.push({ type: "error", reason: message.stopReason, error: message });
      } finally {
        events.end();
      }
    })();
    return events;
  };
}
