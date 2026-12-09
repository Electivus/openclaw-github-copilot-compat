// Copilot Fusion Standard routing, per session. Contract measured live on 2026-12-09 and
// in Electivus/pi-github-copilot-compat (undocumented by GitHub; may change):
// POST {api}/auto {prompt, tier: "balance", fusion: true} returns selected_model.id,
// session_token and expires_at (seconds). Every request of the session then carries
// Copilot-Session-Token and X-GitHub-Api-Version 2026-09-21 on the routed model.

export const FUSION_API_VERSION = "2026-09-21";
const PROMPT_LIMIT = 2_000;

export type FusionRoute = { modelId: string; sessionToken: string; expiresAt: number; reason?: string };

export type RoutingRequest = {
  sessionId: string;
  prompt: string;
  hasImage: boolean;
  signal: AbortSignal;
  // Owner-scoped POST {api}/auto. Returns the parsed JSON body or throws.
  auto: (body: { prompt: string; tier: "balance"; fusion: true; has_image?: true }, signal: AbortSignal) => Promise<unknown>;
  // Whether this provider can serve the routed model (an admitted ws:/responses route).
  reachable: (modelId: string) => Promise<boolean>;
};

type Session =
  | { state: "routing"; route: Promise<FusionRoute> }
  | { state: "ready"; route: FusionRoute }
  | { state: "compacted"; route: FusionRoute };

export class FusionRouteError extends Error {}

export function createFusionRouter(now = () => Date.now()) {
  const sessions = new Map<string, Session>();
  const track = (sessionId: string, route: Promise<FusionRoute>, onFailure: Session | undefined) => {
    const routing: Session = { state: "routing", route };
    sessions.set(sessionId, routing);
    const settle = (next: Session | undefined) => {
      if (sessions.get(sessionId) !== routing) return;
      if (next) sessions.set(sessionId, next);
      else sessions.delete(sessionId);
    };
    route.then(ready => settle({ state: "ready", route: ready }), () => settle(onFailure));
    return route;
  };
  return {
    route(request: RoutingRequest): Promise<FusionRoute> {
      const session = sessions.get(request.sessionId);
      if (session?.state === "routing") return session.route;
      if (!session || now() >= session.route.expiresAt) return track(request.sessionId, select(request), undefined);
      if (session.state === "ready") return Promise.resolve(session.route);
      // After compaction, route again with the new last user message; keep the old route on failure.
      return track(request.sessionId, select(request).catch(error => {
        if (request.signal.aborted) throw error;
        return session.route;
      }), session);
    },
    compacted(sessionId: string) {
      const session = sessions.get(sessionId);
      if (session?.state === "ready") sessions.set(sessionId, { state: "compacted", route: session.route });
    },
    forget(sessionId: string) {
      sessions.delete(sessionId);
    },
  };
}
export type FusionRouter = ReturnType<typeof createFusionRouter>;

// OpenClaw's after_compaction plugin hook: the compacted session routes again on its next turn.
// A compaction that rotated the session's generation names the replaced id in previousSessionId.
export function fusionAfterCompaction(router: FusionRouter) {
  return (event: { previousSessionId?: string } | undefined, ctx: { sessionId?: string } | undefined) => {
    for (const id of [ctx?.sessionId, event?.previousSessionId]) if (typeof id === "string" && id) router.compacted(id);
  };
}

async function select(request: RoutingRequest): Promise<FusionRoute> {
  let body: unknown;
  try {
    body = await request.auto({
      prompt: Array.from(request.prompt).slice(0, PROMPT_LIMIT).join(""),
      tier: "balance",
      fusion: true,
      ...(request.hasImage ? { has_image: true as const } : {}),
    }, request.signal);
  } catch (error) {
    request.signal.throwIfAborted();
    throw new FusionRouteError(error instanceof FusionRouteError ? error.message : "Fusion routing failed");
  }
  const route = parseRoute(body);
  if (!route) throw new FusionRouteError("Fusion routing returned an invalid response");
  if (!(await request.reachable(route.modelId))) {
    throw new FusionRouteError(`Copilot Fusion picked ${route.modelId}, which this provider cannot reach (its catalog row has no ws:/responses or /chat/completions route). Pick another model for this turn.`);
  }
  return route;
}

function parseRoute(body: unknown): FusionRoute | undefined {
  const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
  if (!record(body) || !record(body.selected_model)) return undefined;
  const modelId = body.selected_model.id;
  const { session_token: sessionToken, expires_at: expiresAt } = body;
  if (typeof modelId !== "string" || !modelId) return undefined;
  if (typeof sessionToken !== "string" || !sessionToken) return undefined;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined;
  const reason = typeof body.selection_reason === "string" ? body.selection_reason : undefined;
  return { modelId, sessionToken, expiresAt: expiresAt * 1000, ...(reason ? { reason } : {}) };
}
