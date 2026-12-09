import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, fixture, replay, assistant, TOKEN } from './harness.mjs';

const reason = (await fixture('live-gpt-6-luna-reason')).frames;
const toolFrames = (await fixture('live-gpt-6-luna-tool')).frames;
const tools = [{ name: 'get_time', description: 'Returns the time', parameters: { type: 'object', properties: {} } }];

test('second turn after a tool call: full history goes out on one socket, real frames come back', async t => {
  const h = await harness(t, { onRequest: replay(reason) });
  const context = { systemPrompt: 'Be brief.', tools, messages: [
    { role: 'user', content: 'What time is it?', timestamp: 0 },
    assistant([{ type: 'text', text: 'Checking.' }, { type: 'toolCall', id: 'call_A1|fc_1', name: 'get_time', arguments: {} }]),
    { role: 'toolResult', toolCallId: 'call_A1|fc_1', toolName: 'get_time', content: [{ type: 'text', text: '12:00' }], isError: false, timestamp: 2 },
    { role: 'user', content: [{ type: 'text', text: 'And 17*23?' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }], timestamp: 3 },
  ] };
  const { events, result } = await h.run('gpt-6-luna', context);
  assert.equal(h.seen.sockets, 1);
  assert.deepEqual(h.seen.urls, ['wss://api.example-account.githubcopilot.com/responses']);
  const frame = h.seen.frames[0];
  assert.equal(frame.type, 'response.create');
  assert.equal(frame.model, 'gpt-6-luna');
  assert.equal(frame.store, false);
  assert.equal('stream' in frame, false);
  assert.equal(frame.instructions, 'Be brief.');
  assert.deepEqual(frame.tools.map(x => [x.type, x.name]), [['function', 'get_time']]);
  assert.deepEqual(frame.input, [
    { role: 'user', content: [{ type: 'input_text', text: 'What time is it?' }] },
    { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Checking.', annotations: [] }] },
    { type: 'function_call', call_id: 'call_A1', name: 'get_time', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_A1', output: '12:00' },
    { role: 'user', content: [{ type: 'input_text', text: 'And 17*23?' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' }] },
  ]);
  const headers = h.seen.handshakes[0];
  assert.equal(headers.authorization, 'Bearer ' + TOKEN);
  assert.equal(headers['copilot-integration-id'], 'vscode-chat');
  assert.equal(headers['x-initiator'], 'user');
  assert.equal(headers['copilot-vision-request'], 'true');
  assert.deepEqual(events, ['start', 'text_start', 'text_delta', 'text_end', 'done']);
  assert.equal(result.stopReason, 'stop');
  assert.deepEqual(result.content, [{ type: 'text', text: '391' }]);
  assert.ok(result.usage.totalTokens > 0, 'usage from response.completed');
  assert.equal(h.seen.http.filter(r => r.method === 'POST').length, 0, 'no HTTP inference');
});

test('real tool-call transcript: toolUse with parsed arguments; X-Initiator agent after a tool result', async t => {
  const h = await harness(t, { onRequest: replay(toolFrames) });
  const { events, result } = await h.run('gpt-6-luna', { tools, messages: [
    { role: 'user', content: 'time?', timestamp: 0 },
    assistant([{ type: 'toolCall', id: 'c1', name: 'get_time', arguments: {} }]),
    { role: 'toolResult', toolCallId: 'c1', toolName: 'get_time', content: [{ type: 'text', text: 'x' }], isError: false, timestamp: 2 },
  ] });
  assert.equal(h.seen.handshakes[0]['x-initiator'], 'agent');
  assert.deepEqual(events, ['start', 'toolcall_start', 'toolcall_delta', 'toolcall_end', 'done']);
  assert.equal(result.stopReason, 'toolUse');
  assert.deepEqual(result.content.map(b => [b.type, b.name, b.arguments]), [['toolCall', 'get_time', {}]]);
});

test('a model the account does not advertise on ws:/responses never opens a socket', async t => {
  const h = await harness(t);
  for (const id of ['grok-4.6', 'claude-haiku-4.5', 'not-in-catalog']) {
    const { result } = await h.run(id, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] });
    assert.equal(result.stopReason, 'error');
    assert.match(result.errorMessage, /not advertised on ws:\/responses/);
  }
  assert.equal(h.seen.sockets, 0);
});

test('refused handshake is an error with its status; nothing falls back to HTTP', async t => {
  const h = await harness(t, { handshakeStatus: 403 });
  const { result } = await h.run('gpt-6-luna', { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] });
  assert.equal(result.stopReason, 'error');
  assert.match(result.errorMessage, /HTTP 403/);
  assert.deepEqual(h.seen.http.map(r => r.method + ' ' + r.path), ['GET /models']);
});

test('error frame after submission ends the turn with Copilot\'s code and message, no retry', async t => {
  const h = await harness(t, { onRequest: (_f, s) => s.send(JSON.stringify({ type: 'error', error: { code: 'rate_limited', message: 'slow down', status: 429 } })) });
  const { result } = await h.run('gpt-6-luna', { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] });
  assert.equal(result.errorMessage, 'Copilot: rate_limited: slow down');
  assert.equal(h.seen.frames.length, 1);
});

test('abort after submission: aborted, socket closed, no partial tool call exposed', async t => {
  const controller = new AbortController();
  const h = await harness(t, { onRequest: (_f, s) => { s.send(JSON.stringify(toolFrames[2])); setTimeout(() => controller.abort(), 20); } });
  const { result } = await h.run('gpt-6-luna', { tools, messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }, { signal: controller.signal });
  assert.equal(result.stopReason, 'aborted');
  assert.equal(result.content.some(b => b.type === 'toolCall'), false);
});

test('incomplete response ends with length and drops unfinished tool calls; onPayload can patch the request', async t => {
  const h = await harness(t, { onRequest: (_f, s) => {
    s.send(JSON.stringify({ type: 'response.output_text.delta', item_id: 'm', delta: 'partial' }));
    s.send(JSON.stringify({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } }));
  } });
  const { result } = await h.run('gpt-6-luna', { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] },
    { maxTokens: 5, onPayload: payload => ({ ...payload, metadata: { patched: 'yes' } }) });
  assert.equal(result.stopReason, 'length');
  assert.equal(h.seen.frames[0].max_output_tokens, 5);
  assert.deepEqual(h.seen.frames[0].metadata, { patched: 'yes' });
});
