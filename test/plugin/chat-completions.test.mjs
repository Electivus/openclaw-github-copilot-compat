import test from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './harness.mjs';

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
