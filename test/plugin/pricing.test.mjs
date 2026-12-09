// Prices come from the account's /models billing: whole credits per batch_size tokens, and a
// credit is USD 0.01. OpenClaw prices in USD per million tokens. Expected values below are the
// fixture's listed credits converted by hand (10 credits per 1M tokens = USD 0.10 per 1M).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssistantMessageEventStream, streamSimple } from 'openclaw/plugin-sdk/llm';
import { costFromBilling } from './subject.mjs';
import { harness, fixture, replay, chatCompletionsServer, NOW, TOKEN } from './harness.mjs';

const round = value => JSON.parse(JSON.stringify(value, (_k, v) => typeof v === 'number' ? Math.round(v * 1e12) / 1e12 : v));
const sameCost = (actual, expected, label) => assert.deepEqual(round(actual), round(expected), label);
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const discovery = { resolveProviderApiKey: () => ({ discoveryApiKey: TOKEN }), config: {}, env: {} };

test('catalog: each model costs its listed price, the long-context tier above the default prompt limit', async t => {
  const h = await harness(t);
  const { provider } = await h.provider.catalog.run(discovery);
  const cost = id => provider.models.find(m => m.id === id).cost;
  // gpt-6-luna lists input 10, output 50, cache 1, cache write 12 credits per 1M tokens up to
  // 272,000 prompt tokens, and 20 / 75 / 2 / 25 above.
  sameCost(cost('gpt-6-luna'), { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.12, tieredPricing: [
    { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.12, range: [0, 272001] },
    { input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25, range: [272001] },
  ] });
  // Both tiers list the same prices: one price.
  sameCost(cost('claude-opus-5.5'), { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  sameCost(cost('claude-haiku-4.5'), { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 });
  // MAI Code 2 Flash lists 10 / 50 / 1 / 0 with a running 50% promotion.
  sameCost(cost('mai-code-2-flash'), { input: 0.05, output: 0.25, cacheRead: 0.005, cacheWrite: 0 });
  // A free model: batch_size 0 and every price 0.
  sameCost(cost('gpt-5.4-nano'), zero);
  // Fusion has no price of its own until a turn is routed.
  sameCost(cost('fusion'), zero);
  const versions = h.seen.http.filter(r => r.path === '/models').map(r => r.headers['X-GitHub-Api-Version'] ?? 'none');
  assert.deepEqual(versions.sort(), ['2026-06-01', 'none']);
});

test('catalog: prices change only cost; unreadable prices leave every model listed at cost 0', async t => {
  const unpriced = (await (await harness(t, { pricesStatus: 500 })).provider.catalog.run(discovery)).provider.models;
  const priced = (await (await harness(t)).provider.catalog.run(discovery)).provider.models;
  assert.ok(unpriced.some(m => m.id === 'gpt-6-luna'));
  for (const m of unpriced) sameCost(m.cost, zero, m.id);
  const withoutCost = models => models.map(({ cost, ...rest }) => rest);
  assert.deepEqual(withoutCost(priced), withoutCost(unpriced));
});

test('promotions apply only while running; unknown price shapes give no price', () => {
  const billing = { promo: { discount_percent: 50, ends_at: '2027-05-18T00:00:00Z' }, token_prices: { batch_size: 1000000, default: { cache_price: 1, cache_write_price: 0, input_price: 10, output_price: 50 } } };
  sameCost(costFromBilling(billing, NOW), { input: 0.05, output: 0.25, cacheRead: 0.005, cacheWrite: 0 });
  sameCost(costFromBilling(billing, Date.parse('2027-05-18T00:00:01Z')), { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 });
  // /auto's selected_model spells the cache read price cache_read_price.
  sameCost(costFromBilling({ token_prices: { batch_size: 2000000, default: { cache_read_price: 2, cache_write_price: 0, input_price: 20, output_price: 100 } } }, NOW), { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 });
  for (const broken of [undefined, {}, { token_prices: { batch_size: 1000000, default: { input_price: 10 } } }, { token_prices: { batch_size: 0, default: { cache_price: 0, cache_write_price: 0, input_price: 5, output_price: 5 } } }]) {
    assert.equal(costFromBilling(broken, NOW), undefined, JSON.stringify(broken));
  }
});

test('Chat Completions turn: OpenClaw\'s transport prices the reply with the catalog cost', async t => {
  const h = await harness(t);
  const claude = (await h.provider.catalog.run(discovery)).provider.models.find(m => m.id === 'claude-haiku-4.5');
  const chat = await chatCompletionsServer(t, { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020, prompt_tokens_details: { cached_tokens: 400 } });
  const model = { ...claude, provider: 'github-copilot-compat', baseUrl: chat.baseUrl };
  const stream = await h.provider.wrapStreamFn({ streamFn: streamSimple })(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }, { apiKey: TOKEN });
  const result = await stream.result();
  // claude-haiku-4.5 lists input 100, output 500, cache 10 credits per 1M tokens.
  sameCost(result.usage.cost.total, (600 * 1 + 400 * 0.1 + 20 * 5) / 1e6);
});

const gpt6Luna = { cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.12 } };

test('WebSocket turn: cost from the model price and the reply usage, cache reads and writes apart', async t => {
  const reason = (await fixture('live-gpt-6-luna-reason')).frames;
  const h = await harness(t, { onRequest: replay(reason) });
  const { result } = await h.run('gpt-6-luna', { messages: [{ role: 'user', content: '17*23?', timestamp: 0 }] }, {}, gpt6Luna);
  // Recorded usage: 22 input and 26 output tokens, nothing cached.
  sameCost(result.usage.cost, { input: 22 * 0.1 / 1e6, output: 26 * 0.5 / 1e6, cacheRead: 0, cacheWrite: 0, total: (22 * 0.1 + 26 * 0.5) / 1e6 });

  const cached = await harness(t, { onRequest: (_f, s) => s.send(JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [],
    usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 200, cache_write_tokens: 300 }, output_tokens: 10, total_tokens: 1010 } } })) });
  const { result: r2 } = await cached.run('gpt-6-luna', { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }, {}, gpt6Luna);
  assert.deepEqual([r2.usage.input, r2.usage.cacheRead, r2.usage.cacheWrite, r2.usage.output, r2.usage.totalTokens], [500, 200, 300, 10, 1010]);
  sameCost(r2.usage.cost.total, (500 * 0.1 + 200 * 0.01 + 300 * 0.12 + 10 * 0.5) / 1e6);
});

test('WebSocket turn: Copilot\'s billed total (copilot_usage) is the recorded cost, and the catalog estimate matches it', async t => {
  const billed = (await fixture('live-gpt-5.6-luna-copilot-usage')).frames;
  const h = await harness(t, { onRequest: replay(billed) });
  const { cost } = (await h.provider.catalog.run(discovery)).provider.models.find(m => m.id === 'gpt-5.6-luna');
  const { result } = await h.run('gpt-5.6-luna', { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }, {}, { cost });
  // total_nano_aiu 446,550,000: 0.44655 credits at USD 0.01 each.
  assert.equal(result.usage.cost.totalOrigin, 'provider-billed');
  sameCost(result.usage.cost.total, 0.0044655);
  const { input, output, cacheRead, cacheWrite } = result.usage.cost;
  sameCost(input + output + cacheRead + cacheWrite, 0.0044655);

  const unbilled = await harness(t, { onRequest: replay([{ ...billed[0], copilot_usage: undefined }]) });
  const { result: estimate } = await unbilled.run('gpt-5.6-luna', { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }, {}, { cost });
  assert.equal(estimate.usage.cost.totalOrigin, undefined);
});

const liveAuto = await fixture('live-auto-response');
const pick = id => () => ({ status: 200, text: JSON.stringify({ ...liveAuto, selected_model: { ...liveAuto.selected_model, id }, session_token: 'synthetic-session-token', expires_at: Date.now() / 1000 + 86400 }) });
const ask = { messages: [{ role: 'user', content: 'Explain why the sky looks blue.', timestamp: 0 }] };

test('fusion over WebSocket: the session token turn costs 0.70 of the routed model price', async t => {
  const frames = (await fixture('live-mai-code-2-flash')).frames;
  const h = await harness(t, { autoReply: pick('mai-code-2-flash'), onRequest: replay(frames) });
  const { result } = await h.run('fusion', ask, { sessionId: 'priced' });
  // docs/fusion.md, measured with the token: input 3.5 and output 17.5 credits per 1M tokens.
  // Recorded usage: 17 input and 28 output tokens.
  sameCost(result.usage.cost, { input: 17 * 0.035 / 1e6, output: 28 * 0.175 / 1e6, cacheRead: 0, cacheWrite: 0, total: (17 * 0.035 + 28 * 0.175) / 1e6 });
});

test('fusion over Chat Completions: the routed model that OpenClaw prices carries 0.70 of the list price', async t => {
  const delegated = [];
  const delegate = model => {
    delegated.push(model);
    const s = createAssistantMessageEventStream();
    const message = { role: 'assistant', content: [{ type: 'text', text: 'blue' }], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 1 };
    s.push({ type: 'start', partial: message }); s.push({ type: 'done', reason: 'stop', message }); s.end();
    return s;
  };
  const h = await harness(t, { autoReply: pick('claude-opus-5.5'), delegate });
  await h.run('fusion', ask, { sessionId: 'priced-claude' });
  // docs/fusion.md, measured with the token: input 280 and output 1400 credits per 1M tokens.
  sameCost(delegated[0].cost, { input: 2.8, output: 14, cacheRead: 0.14, cacheWrite: 3.5 });
});
