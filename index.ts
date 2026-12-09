import { streamSimple } from "openclaw/plugin-sdk/llm";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { openProviderWebSocket } from "openclaw/plugin-sdk/provider-http";
import { guardedHttpJson } from "./src/copilot-api.ts";
import { DEFAULT_INTEGRATION_ID } from "./src/identity.ts";
import { createFusionRouter, fusionAfterCompaction } from "./src/fusion.ts";
import { createCopilotProvider } from "./src/provider.ts";

export default definePluginEntry({
  id: "github-copilot-compat",
  name: "GitHub Copilot (compat)",
  description: "GitHub Copilot over Responses WebSocket and Chat Completions, plus Copilot Fusion Standard.",
  register(api) {
    const configured = api.pluginConfig?.integrationId;
    const debugPrompts = process.env.OPENCLAW_COPILOT_COMPAT_DEBUG === "1";
    if (debugPrompts) process.stderr.write("[github-copilot-compat] debug logging on (Fusion /auto prompt preview)\n");
    const fusionRouter = createFusionRouter();
    // After OpenClaw compacts a session, its next Fusion turn asks /auto again.
    api.on("after_compaction", fusionAfterCompaction(fusionRouter));
    api.registerProvider(createCopilotProvider({
      fusionRouter,
      log: api.logger,
      debugPrompts,
      integrationId: typeof configured === "string" && configured.trim() ? configured.trim() : DEFAULT_INTEGRATION_ID,
      http: guardedHttpJson,
      delegate: streamSimple,
      // Host proxy, TLS and SSRF policy; one socket per request, no private networks.
      openSocket: ({ url, baseUrl, headers, signal }) => openProviderWebSocket({
        url, baseUrl, headers, signal, timeoutMs: 15_000, allowPrivateNetwork: false, trustConfiguredBaseUrlOrigin: false,
      }),
    }));
  },
});

// Test seam: the same suite runs against this source entry and against dist/index.js.
export { createCopilotProvider } from "./src/provider.ts";
export { routeOf, modelDefinition, fusionDefinition } from "./src/routes.ts";
export { createFusionRouter, FusionRouteError, fusionAfterCompaction } from "./src/fusion.ts";
export { costFromBilling } from "./src/pricing.ts";
export { routingPrompt } from "./src/routing-prompt.ts";
