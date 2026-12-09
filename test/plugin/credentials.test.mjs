// Gateway-hosted sign-in stores the GitHub token by secret reference. Hooks then see the
// marker "secretref-managed" in apiKey; it must never be sent as a token (Gateway 401, 12:4x).
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveNonEnvSecretRefApiKeyMarker } from 'openclaw/plugin-sdk/provider-auth';
import { harness, TOKEN } from './harness.mjs';

const MARKER = resolveNonEnvSecretRefApiKeyMarker('store');
const bearers = h => h.seen.http.map(r => r.headers.Authorization);

test('catalog with a secret-reference profile: resolves the aliased profile, never sends the marker', async t => {
  const asked = [];
  const h = await harness(t, { resolveToken: async params => { asked.push(params.profileId); return TOKEN; } });
  const result = await h.provider.catalog.run({ resolveProviderApiKey: () => ({ apiKey: MARKER, profileId: 'github-copilot:github', mode: 'token' }), config: {}, env: {} });
  assert.ok(result.provider.models.some(m => m.id === 'gpt-6-luna'));
  assert.ok(result.provider.models.some(m => m.id === 'fusion'));
  assert.deepEqual(asked, ['github-copilot:github']);
  assert.ok(bearers(h).length > 0);
  for (const bearer of bearers(h)) assert.equal(bearer, 'Bearer ' + TOKEN);
});

test('catalog prefers the host discovery credential when it supplies one', async t => {
  let asked = 0;
  const h = await harness(t, { resolveToken: async () => { asked++; return 'other'; } });
  await h.provider.catalog.run({ resolveProviderApiKey: () => ({ apiKey: MARKER, discoveryApiKey: TOKEN }), config: {}, env: {} });
  assert.equal(asked, 0);
  for (const bearer of bearers(h)) assert.equal(bearer, 'Bearer ' + TOKEN);
});

test('catalog with only a marker and no readable profile publishes nothing and calls nothing', async t => {
  const h = await harness(t, { resolveToken: async () => undefined });
  assert.equal(await h.provider.catalog.run({ resolveProviderApiKey: () => ({ apiKey: MARKER }), config: {}, env: {} }), null);
  assert.equal(h.seen.http.length, 0);
});

test('runtime auth exchange: a marker in apiKey falls back to the profile; a real token is used as is', async t => {
  const h = await harness(t);
  const viaProfile = await h.provider.prepareRuntimeAuthV2({ apiKey: MARKER, config: {}, env: {}, model: { id: 'x', provider: 'github-copilot-compat' } });
  assert.equal(viaProfile.apiKey, TOKEN);
  assert.equal(viaProfile.baseUrl, 'https://api.example-account.githubcopilot.com');
  const direct = await h.provider.prepareRuntimeAuthV2({ apiKey: TOKEN, model: { id: 'x', provider: 'github-copilot-compat' } });
  assert.equal(direct.apiKey, TOKEN);
  for (const bearer of bearers(h)) assert.equal(bearer, 'Bearer ' + TOKEN);
});

test('a turn whose apiKey is still a marker fails before any request', async t => {
  const h = await harness(t);
  for (const id of ['gpt-6-luna', 'fusion']) {
    const { result } = await h.run(id, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }, { apiKey: MARKER, sessionId: 's' });
    assert.equal(result.errorMessage, 'No usable GitHub Copilot credential for this turn');
  }
  assert.deepEqual([h.seen.http.length, h.seen.sockets], [0, 0]);
});
