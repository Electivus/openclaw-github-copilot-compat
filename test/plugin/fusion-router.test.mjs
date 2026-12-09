// Fusion router state machine with synthetic /auto replies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createFusionRouter, FusionRouteError } from './subject.mjs';

const liveAuto = JSON.parse(await readFile(new URL('../fixtures/live-auto-response.json', import.meta.url)));
const later = () => Date.now() / 1000 + 86400;
const reply = (id, token = 'synthetic-session-token', expires = later()) => ({ ...liveAuto, selected_model: { ...liveAuto.selected_model, id }, session_token: token, expires_at: expires });

function request(over = {}) {
  const calls = [];
  return { calls, req: { sessionId: 's1', prompt: 'hello', hasImage: false, signal: AbortSignal.timeout(2000),
    auto: async body => { calls.push(body); return reply('gpt-6-luna'); }, reachable: async () => true, ...over } };
}

test('router: concurrent requests share one /auto call; ready route is reused', async () => {
  const router = createFusionRouter();
  const { calls, req } = request();
  const [a, b] = await Promise.all([router.route(req), router.route(req)]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { prompt: 'hello', tier: 'balance', fusion: true });
  assert.equal(a, b);
  assert.equal((await router.route(req)).modelId, 'gpt-6-luna');
  assert.equal(calls.length, 1);
});

test('router: prompt is cut at 2000 characters; image flag is forwarded', async () => {
  const { calls, req } = request({ prompt: 'x'.repeat(2500), hasImage: true });
  await createFusionRouter().route(req);
  assert.equal(calls[0].prompt.length, 2000);
  assert.equal(calls[0].has_image, true);
});

test('router: an expired token routes again', async () => {
  let clock = 0;
  const router = createFusionRouter(() => clock);
  const { calls, req } = request({ auto: async body => { calls.push(body); return reply('m' + calls.length, 't', 10); } });
  assert.equal((await router.route(req)).modelId, 'm1');
  clock = 10_000;
  assert.equal((await router.route(req)).modelId, 'm2');
});

test('router: after compaction it routes again and keeps the old route if that fails', async () => {
  const router = createFusionRouter();
  let fail = false;
  const { calls, req } = request({ auto: async body => { calls.push(body); if (fail) throw new Error('503'); return reply('m' + calls.length); } });
  assert.equal((await router.route(req)).modelId, 'm1');
  router.compacted('s1');
  assert.equal((await router.route(req)).modelId, 'm2');
  router.compacted('s1');
  fail = true;
  assert.equal((await router.route(req)).modelId, 'm2');
});

test('router: unreachable pick, invalid body and HTTP failure are explicit errors and leave no route', async () => {
  for (const [auto, reachable, message] of [
    [async () => reply('claude-haiku-4.5'), async () => false, /picked claude-haiku-4.5, which this provider cannot reach/],
    [async () => ({ selected_model: {} }), async () => true, /invalid response/],
    [async () => { throw new FusionRouteError('Fusion routing failed with HTTP 503'); }, async () => true, /HTTP 503/],
  ]) {
    const router = createFusionRouter();
    let n = 0;
    const { req } = request({ auto: async (...a) => { n++; return auto(...a); }, reachable });
    await assert.rejects(router.route(req), message);
    await assert.rejects(router.route(req), message);
    assert.equal(n, 2, 'a failed route is not stored');
  }
});
