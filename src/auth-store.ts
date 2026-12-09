// Reads the github-copilot sign-in that this provider aliases (manifest providerAuthAliases),
// through OpenClaw's public auth-store API. The token is returned to the caller only.
import { coerceSecretRef, ensureAuthProfileStoreAsync, listProfilesForProvider, normalizeOptionalSecretInput } from "openclaw/plugin-sdk/provider-auth";
import { resolveRequiredConfiguredSecretRefInputString } from "openclaw/plugin-sdk/secret-input-runtime";

export const AUTH_PROVIDER_ID = "github-copilot";

export async function resolveGithubToken(params: { agentDir?: string; config?: any; env?: NodeJS.ProcessEnv; profileId?: string }): Promise<string | undefined> {
  const store = await ensureAuthProfileStoreAsync(params.agentDir, { allowKeychainPrompt: false });
  const ids = listProfilesForProvider(store, AUTH_PROVIDER_ID);
  const id = params.profileId && ids.includes(params.profileId) ? params.profileId : ids[0];
  const profile = id ? (store.profiles[id] as any) : undefined;
  if (!profile) return undefined;
  if (profile.type === "oauth") return normalizeOptionalSecretInput(profile.refresh) ?? undefined;
  if (profile.type !== "token") return undefined;
  if (coerceSecretRef(profile.tokenRef)) {
    const resolved = await resolveRequiredConfiguredSecretRefInputString({
      config: params.config ?? {}, env: params.env ?? process.env, value: profile.tokenRef,
      path: `providers.${AUTH_PROVIDER_ID}.authProfiles.${id}.tokenRef`,
    });
    if (resolved?.trim()) return resolved.trim();
  }
  return normalizeOptionalSecretInput(profile.token) ?? undefined;
}
