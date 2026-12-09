import test from 'node:test';
import assert from 'node:assert/strict';
import { streamSimple } from 'openclaw/plugin-sdk/llm';
import { harness, fixture, chatCompletionsServer, TOKEN } from './harness.mjs';

test('Chat Completions models use OpenClaw\'s standard transport with Copilot identity and initiator headers', async t => {
  const h = await harness(t);
  const claude = h.model('claude-haiku-4.5', 'openai-completions');
  assert.equal(h.provider.createStreamFn({ provider: 'github-copilot-compat', modelId: claude.id, model: claude }), undefined);
  const calls = [];
  const wrapped = h.provider.wrapStreamFn({ streamFn: (model, context, options) => { calls.push(options.headers); return 'standard-stream'; } });
  const messages = [{ role: 'user', content: 'hi', timestamp: 0 }];
  assert.equal(wrapped(claude, { messages }, { headers: { 'X-Extra': '1' } }), 'standard-stream');
  assert.deepEqual(calls[0], {
    'Accept-Encoding': 'identity', 'Editor-Version': 'vscode/1.107.0', 'Editor-Plugin-Version': 'copilot-chat/0.35.0',
    'User-Agent': 'GitHubCopilotChat/0.35.0', 'Openai-Organization': 'github-copilot', 'Copilot-Integration-Id': 'vscode-chat',
    'X-Initiator': 'user', 'X-Extra': '1',
  });
  assert.equal(h.seen.sockets, 0);
});

// One-hour Claude cache, as pi-github-copilot-compat sends it with long retention: Copilot keeps the
// prefix up to each copilot_cache_control mark for an hour. Driven through OpenClaw's real Chat
// Completions transport; the loopback server records what Copilot would receive.
const hour = { type: 'ephemeral', ttl: '1h' };
const conversation = { systemPrompt: 'Be brief.', messages: [
  { role: 'user', content: 'first', timestamp: 0 },
  { role: 'assistant', content: [{ type: 'text', text: 'ok' }], api: 'openai-completions', provider: 'github-copilot-compat', model: 'claude-haiku-4.5', stopReason: 'stop',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 1 },
  { role: 'user', content: 'second', timestamp: 2 },
] };
const marks = body => body.messages.map(m => [m.role, m.copilot_cache_control]);

async function send(t, id, { extraParams, options = {} } = {}) {
  const h = await harness(t);
  const chat = await chatCompletionsServer(t);
  const model = { ...h.model(id, 'openai-completions'), baseUrl: chat.baseUrl, compat: { supportsStore: false, supportsDeveloperRole: false, supportsUsageInStreaming: false, maxTokensField: 'max_tokens' } };
  // On Chat Completions the host keeps the request credential to its own fetch: options.apiKey is
  // not the GitHub sign-in. The plugin reads the sign-in itself (harness resolveToken).
  const stream = await h.provider.wrapStreamFn({ streamFn: streamSimple, extraParams })(model, conversation, { apiKey: 'host-request-credential', ...options });
  await stream.result();
  return chat.bodies[0];
}

test('long cache retention marks the system prompt and the last message of a model that offers Anthropic Messages', async t => {
  let seenByCaller;
  const body = await send(t, 'claude-haiku-4.5', { extraParams: { cacheRetention: 'long' }, options: { onPayload: p => { seenByCaller = marks(p); } } });
  assert.deepEqual(marks(body), [['system', hour], ['user', undefined], ['assistant', undefined], ['user', hour]]);
  assert.deepEqual(seenByCaller, marks(body), 'the caller\'s onPayload sees the marked request');
});

test('no one-hour mark without long retention, when a turn overrides it, or on a model without Anthropic Messages', async t => {
  const none = [['system', undefined], ['user', undefined], ['assistant', undefined], ['user', undefined]];
  assert.deepEqual(marks(await send(t, 'claude-haiku-4.5')), none);
  assert.deepEqual(marks(await send(t, 'claude-haiku-4.5', { extraParams: { cacheRetention: 'short' } })), none);
  assert.deepEqual(marks(await send(t, 'claude-haiku-4.5', { extraParams: { cacheRetention: 'long' }, options: { cacheRetention: 'none' } })), none);
  // gemini-3.8-flash lists only /chat/completions.
  assert.deepEqual(marks(await send(t, 'gemini-3.8-flash', { extraParams: { cacheRetention: 'long' } })), none);
});

test('a Fusion session routed to Claude gets the one-hour marks too', async t => {
  const liveAuto = await fixture('live-auto-response');
  const autoReply = () => ({ status: 200, text: JSON.stringify({ ...liveAuto, selected_model: { ...liveAuto.selected_model, id: 'claude-sonnet-5.5' }, session_token: 'synthetic-session-token', expires_at: Date.now() / 1000 + 86400 }) });
  const h = await harness(t, { autoReply, delegate: streamSimple });
  const chat = await chatCompletionsServer(t);
  const fusion = { ...h.model('fusion'), baseUrl: chat.baseUrl };
  const streamFn = h.provider.createStreamFn({ provider: 'github-copilot-compat', modelId: 'fusion', model: fusion });
  const stream = await h.provider.wrapStreamFn({ streamFn, extraParams: { cacheRetention: 'long' } })(fusion, conversation, { apiKey: TOKEN, sessionId: 'cache' });
  const result = await stream.result();
  assert.equal(result.responseModel, 'claude-sonnet-5.5');
  assert.equal(chat.bodies[0].model, 'claude-sonnet-5.5');
  assert.deepEqual(marks(chat.bodies[0]), [['system', hour], ['user', undefined], ['assistant', undefined], ['user', hour]]);
});
