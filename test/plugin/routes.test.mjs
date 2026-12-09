import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { routeOf, modelDefinition, fusionDefinition } from './subject.mjs';

const catalog = JSON.parse(await readFile(new URL('../fixtures/live-catalog.json', import.meta.url))).data;
const kind = id => routeOf(catalog.find(r => r.id === id)).kind;

test('real account catalog: routes come from advertised endpoints, never from names', () => {
  for (const id of ['gpt-5.6-luna', 'gpt-6-luna', 'mai-code-1.1-flash']) assert.equal(kind(id), 'ws-responses');
  // Absent policy is unrestricted, as in the native picker.
  assert.equal(kind('gpt-6.1-terra'), 'ws-responses');
  // Lists /chat/completions too, but the WebSocket wins (Copilot answers 400 on Chat Completions).
  assert.equal(kind('mai-code-2-flash'), 'ws-responses');
  for (const id of ['claude-haiku-4.5', 'claude-sonnet-5.5', 'gemini-3.8-flash', 'gemini-4-neon']) assert.equal(kind(id), 'chat-completions');
  assert.deepEqual(routeOf(catalog.find(r => r.id === 'grok-4.6')), { kind: 'unsupported', reason: 'HTTP-only Responses' });
  for (const id of ['gpt-4o', 'gpt-6-luna-decisions', 'text-embedding-3-small']) assert.equal(kind(id), 'unsupported');
});

test('policy, streaming and tool support gate a route', () => {
  const row = { id: 'x', capabilities: { type: 'chat', supports: { streaming: true, tool_calls: true } }, supported_endpoints: ['ws:/responses'] };
  assert.equal(routeOf(row).kind, 'ws-responses');
  for (const change of [{ policy: { state: 'disabled' } }, { policy: { state: 'unconfigured' } }, { capabilities: { type: 'chat', supports: { streaming: false, tool_calls: true } } }, { capabilities: { type: 'chat', supports: { streaming: true } } }]) {
    assert.equal(routeOf({ ...row, ...change }).kind, 'unsupported', JSON.stringify(change));
  }
});

test('definitions: Responses vs Chat Completions api, Copilot Chat Completions dialect, Fusion takes the smallest limits', () => {
  const ws = modelDefinition({ id: 'a', capabilities: { type: 'chat', limits: { max_context_window_tokens: 400000, max_output_tokens: 128000 }, supports: { reasoning_effort: ['low', 'high'] } } }, { kind: 'ws-responses' });
  assert.equal(ws.api, 'openai-responses');
  assert.deepEqual(ws.compat, { supportedReasoningEfforts: ['low', 'high'] });
  const chat = modelDefinition({ id: 'c', capabilities: { type: 'chat', limits: { max_context_window_tokens: 200000, max_output_tokens: 32000 } } }, { kind: 'chat-completions' });
  assert.equal(chat.api, 'openai-completions');
  assert.equal(chat.compat.maxTokensField, 'max_tokens');
  const fusion = fusionDefinition([ws, { ...ws, contextWindow: 128000, maxTokens: 16000 }]);
  assert.deepEqual([fusion.id, fusion.contextWindow, fusion.maxTokens], ['fusion', 128000, 16000]);
});
