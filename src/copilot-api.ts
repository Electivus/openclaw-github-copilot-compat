// Account resolution, catalog and Fusion routing calls against the Copilot API.
import { fetchWithSsrFGuard, ssrfPolicyFromHttpBaseUrlAllowedOrigin } from "openclaw/plugin-sdk/ssrf-runtime";
import type { CatalogRow } from "./routes.ts";

export type HttpJson = (url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string }, signal?: AbortSignal) =>
  Promise<{ status: number; text: string }>;

// Production: guarded fetch pinned to the request's own origin, no redirects followed blindly.
export const guardedHttpJson: HttpJson = async (url, init, signal) => {
  const guarded = await fetchWithSsrFGuard({ url, init, signal, maxRedirects: 0,
    policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(new URL(url).origin) });
  try {
    return { status: guarded.response.status, text: await guarded.response.text() };
  } finally {
    await guarded.release();
  }
};

export class CopilotHttpError extends Error {
  readonly status: number;
  constructor(what: string, status: number, body: string) {
    super(`${what} failed with HTTP ${status}${body ? ": " + body.slice(0, 300) : ""}`);
    this.status = status;
  }
}

const DEFAULT_API = "https://api.individual.githubcopilot.com";

function trustedApi(value: unknown): string {
  if (value === undefined || value === null || value === "") return DEFAULT_API;
  const url = typeof value === "string" ? URL.parse(value) : null;
  const host = url?.hostname.toLowerCase() ?? "";
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
    !(host.endsWith(".githubcopilot.com") || host === "copilot-proxy.githubusercontent.com")) {
    throw new Error("GitHub Copilot user response has an untrusted endpoints.api URL");
  }
  return url.href.replace(/\/+$/, "");
}

// Same exchange the native provider performs: the GitHub token stays the bearer and the
// account's API host comes from /copilot_internal/user. github.com accounts only.
export async function resolveAccountApi(http: HttpJson, githubToken: string, signal?: AbortSignal, userUrl = "https://api.github.com/copilot_internal/user") {
  const res = await http(userUrl, { method: "GET", headers: { Accept: "application/json", Authorization: "Bearer " + githubToken } }, signal);
  if (res.status !== 200) throw new CopilotHttpError("GitHub Copilot user lookup", res.status, "");
  return trustedApi((JSON.parse(res.text) as { endpoints?: { api?: unknown } })?.endpoints?.api);
}

export async function fetchCatalog(http: HttpJson, baseUrl: string, token: string, headers: Record<string, string>, signal?: AbortSignal): Promise<CatalogRow[]> {
  const res = await http(baseUrl + "/models", { method: "GET", headers: { Accept: "application/json", ...headers, Authorization: "Bearer " + token } }, signal);
  if (res.status !== 200) throw new CopilotHttpError("Copilot /models", res.status, res.text);
  const data = (JSON.parse(res.text) as { data?: unknown })?.data;
  if (!Array.isArray(data)) throw new Error("Copilot /models: malformed response");
  return data.filter((row): row is CatalogRow => !!row && typeof row === "object");
}

// Catalog rows per account, kept briefly so a turn can check reachability without a refetch.
export function createCatalogCache(ttlMs = 5 * 60_000, now = () => Date.now()) {
  const entries = new Map<string, { at: number; rows: Promise<CatalogRow[]> }>();
  return async (key: string, load: () => Promise<CatalogRow[]>) => {
    const hit = entries.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.rows;
    const rows = load();
    entries.set(key, { at: now(), rows });
    rows.catch(() => entries.delete(key));
    return rows;
  };
}
