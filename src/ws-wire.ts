// One Responses request on one WebSocket: send a single response.create frame and hand
// every server event to the reducer until a terminal event. No retry, no HTTP fallback.
import type { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";

export type ServerEvent = { type: string; [key: string]: unknown };

export class WireError extends Error {
  // false: nothing reached Copilot. true: the request was sent; its outcome is unknown or failed.
  readonly submitted: boolean;
  readonly status?: number;
  constructor(message: string, submitted: boolean, status?: number) {
    super(message);
    this.submitted = submitted;
    this.status = status;
  }
}

const TERMINAL_FAILURES = new Set(["error", "response.failed"]);

function describe(event: ServerEvent): { message: string; status?: number } {
  const err = (event.error && typeof event.error === "object" ? event.error : event.type === "error" ? event : (event.response as any)?.error) as Record<string, unknown> | undefined;
  const code = typeof err?.code === "string" ? err.code : undefined;
  const text = typeof err?.message === "string" ? err.message.slice(0, 500) : "request failed";
  const raw = (err?.status ?? err?.status_code ?? (event as any).status) as unknown;
  const status = typeof raw === "number" && raw >= 400 && raw <= 599 ? raw : undefined;
  return { message: "Copilot: " + (code ? code + ": " : "") + text, status };
}

export async function runSocketTurn(opts: {
  frame: Record<string, unknown>;
  signal: AbortSignal;
  open: (signal: AbortSignal) => Promise<WebSocket>;
  onEvent: (event: ServerEvent) => void;
}): Promise<ServerEvent> {
  const { signal } = opts;
  if (signal.aborted) throw new WireError("Request aborted", false);
  let socket: WebSocket;
  try {
    socket = await opts.open(signal);
  } catch (error) {
    if (signal.aborted) throw new WireError("Request aborted", false);
    throw new WireError("Copilot WebSocket unavailable: " + (error instanceof Error ? error.message : String(error)), false);
  }
  const text = JSON.stringify({ ...opts.frame, type: "response.create" });
  return await new Promise<ServerEvent>((resolve, reject) => {
    let submitted = false;
    let settled = false;
    const finish = (result: ServerEvent | WireError) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      if (result instanceof WireError) {
        socket.terminate();
        reject(result);
      } else {
        socket.close();
        resolve(result);
      }
    };
    const abort = () => finish(new WireError("Request aborted", submitted));
    socket.on("unexpected-response", (_req, res) =>
      finish(new WireError("Copilot refused the WebSocket handshake with HTTP " + res.statusCode, false, res.statusCode)));
    socket.on("error", error => finish(new WireError("Copilot WebSocket failed: " + error.message, submitted)));
    socket.once("close", () => finish(new WireError(submitted ? "Copilot closed the WebSocket before the response completed" : "Copilot WebSocket closed before the request was sent", submitted)));
    socket.on("message", (data, binary) => {
      if (settled) return;
      let event: ServerEvent;
      try {
        if (!submitted || binary) throw new Error("unexpected frame");
        event = JSON.parse(data.toString());
        if (typeof event?.type !== "string") throw new Error("event without type");
      } catch (error) {
        return finish(new WireError("Invalid Copilot WebSocket frame: " + (error as Error).message, submitted));
      }
      if (TERMINAL_FAILURES.has(event.type)) {
        const { message, status } = describe(event);
        return finish(new WireError(message, true, status));
      }
      try {
        opts.onEvent(event);
      } catch (error) {
        return finish(new WireError((error as Error).message, true));
      }
      if (event.type === "response.completed" || event.type === "response.incomplete") finish(event);
    });
    const send = () => {
      if (settled) return;
      submitted = true;
      socket.send(text, error => { if (error) finish(new WireError("Copilot WebSocket send failed", true)); });
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else if (socket.readyState === socket.OPEN) send();
    else if (socket.readyState === socket.CONNECTING) socket.once("open", send);
    else finish(new WireError("Copilot WebSocket unavailable", false));
  });
}
