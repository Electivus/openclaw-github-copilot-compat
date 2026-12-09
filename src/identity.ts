import type { Message } from "openclaw/plugin-sdk/llm";

export const DEFAULT_INTEGRATION_ID = "vscode-chat";

// The header set OpenClaw 2026.12.5's native github-copilot provider sends by default.
// Only Copilot-Integration-Id is configurable (plugin config "integrationId").
export function identityHeaders(integrationId: string): Record<string, string> {
  return {
    "Accept-Encoding": "identity",
    "Editor-Version": "vscode/1.107.0",
    "Editor-Plugin-Version": "copilot-chat/0.35.0",
    "User-Agent": "GitHubCopilotChat/0.35.0",
    "Openai-Organization": "github-copilot",
    "Copilot-Integration-Id": integrationId,
  };
}

// Copilot bills a turn as user-initiated only when the last message is the user's.
export function turnHeaders(messages: readonly Message[]): Record<string, string> {
  const last = messages.at(-1);
  const hasImages = messages.some(m => (m.role === "user" || m.role === "toolResult") && Array.isArray(m.content) &&
    m.content.some(part => part.type === "image"));
  return {
    "X-Initiator": last && last.role !== "user" ? "agent" : "user",
    ...(hasImages ? { "Copilot-Vision-Request": "true" } : {}),
  };
}
