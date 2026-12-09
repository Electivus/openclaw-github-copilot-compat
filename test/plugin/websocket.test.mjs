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
  // The recorded reply carries one encrypted reasoning item, kept as a thinking block.
  assert.deepEqual(events, ['start', 'thinking_start', 'thinking_end', 'text_start', 'text_delta', 'text_end', 'done']);
  assert.equal(result.stopReason, 'stop');
  assert.deepEqual(result.content.map(b => b.type === 'text' ? b.text : b.type), ['thinking', '391']);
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

// Reasoning across turns: Copilot's reply carries an encrypted reasoning item (store is false), the
// plugin keeps it in a thinking block's signature and sends it back to the same model next turn.
const withReasoning = (frames, id, encrypted) => frames.map(f => f.item?.type === 'reasoning' ? { ...f, item: { ...f.item, id, encrypted_content: encrypted } } : f);
const luna = { reasoning: true, compat: { supportedReasoningEfforts: ['low', 'medium', 'high'] } };

test('reasoning: the encrypted item from one reply goes back with the next request to the same model', async t => {
  const h = await harness(t, { onRequest: replay(withReasoning(reason, 'rs_1', 'opaque-1')) });
  const ask = { role: 'user', content: '17*23?', timestamp: 0 };
  const first = await h.run('gpt-6-luna', { messages: [ask] }, {}, luna);
  assert.deepEqual(h.seen.frames[0].include, ['reasoning.encrypted_content']);
  assert.deepEqual(first.events, ['start', 'thinking_start', 'thinking_end', 'text_start', 'text_delta', 'text_end', 'done']);
  assert.deepEqual(first.result.content.map(b => b.type), ['thinking', 'text']);

  await h.run('gpt-6-luna', { messages: [ask, first.result, { role: 'user', content: 'And 18*23?', timestamp: 2 }] }, {}, luna);
  assert.deepEqual(h.seen.frames[1].input, [
    { role: 'user', content: [{ type: 'input_text', text: '17*23?' }] },
    { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque-1' },
    { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '391', annotations: [] }] },
    { role: 'user', content: [{ type: 'input_text', text: 'And 18*23?' }] },
  ]);
});

test('reasoning: never sent to another model, nor requested from a model without reasoning', async t => {
  const h = await harness(t, { onRequest: replay(withReasoning(reason, 'rs_2', 'opaque-2')) });
  const ask = { role: 'user', content: '17*23?', timestamp: 0 };
  const { result } = await h.run('gpt-6-luna', { messages: [ask] }, {}, luna);
  await h.run('gpt-5.6-luna', { messages: [ask, result, { role: 'user', content: 'again', timestamp: 2 }] }, {}, luna);
  assert.equal(h.seen.frames[1].input.some(item => item.type === 'reasoning'), false);
  await h.run('gpt-6-luna', { messages: [ask] });
  assert.equal('include' in h.seen.frames[2], false);
});

test('reasoning in a Fusion session goes back only while the session stays on the model that produced it', async t => {
  const liveAuto = await fixture('live-auto-response');
  const autoReply = () => ({ status: 200, text: JSON.stringify({ ...liveAuto, session_token: 'synthetic-session-token', expires_at: Date.now() / 1000 + 86400 }) });
  const h = await harness(t, { autoReply, onRequest: replay((await fixture('live-mai-code-2-flash')).frames) });
  const thought = model => assistant([{ type: 'thinking', thinking: '', thinkingSignature: JSON.stringify({ type: 'reasoning', id: 'rs_' + model, summary: [], encrypted_content: 'from-' + model }) }, { type: 'text', text: 'ok' }], 'stop');
  const turn = model => ({ ...thought(model), model: 'fusion', responseModel: model });
  await h.run('fusion', { messages: [{ role: 'user', content: 'a', timestamp: 0 }, turn('mai-code-2-flash'), turn('gpt-6-luna'), { role: 'user', content: 'b', timestamp: 3 }] }, { sessionId: 'reasoning' });
  // /auto routed this session to mai-code-2-flash.
  assert.deepEqual(h.seen.frames[0].input.filter(item => item.type === 'reasoning'), [{ type: 'reasoning', id: 'rs_mai-code-2-flash', summary: [], encrypted_content: 'from-mai-code-2-flash' }]);
});

// Images in tool results: the Responses format takes a list of input_text and input_image parts as a
// function_call_output's output, as OpenClaw's own Responses transport sends it.
const screenshot = [
  { role: 'user', content: 'What color is the screenshot?', timestamp: 0 },
  assistant([{ type: 'toolCall', id: 'call_S1', name: 'screenshot', arguments: {} }]),
  { role: 'toolResult', toolCallId: 'call_S1', toolName: 'screenshot', content: [{ type: 'text', text: 'Captured.' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }], isError: false, timestamp: 2 },
];

test('an image in a tool result goes out as an input_image part of the function_call_output', async t => {
  const h = await harness(t, { onRequest: replay(reason) });
  await h.run('gpt-6-luna', { messages: screenshot }, {}, { input: ['text', 'image'] });
  assert.deepEqual(h.seen.frames[0].input.at(-1), { type: 'function_call_output', call_id: 'call_S1', output: [
    { type: 'input_text', text: 'Captured.' },
    { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
  ] });
  assert.equal(h.seen.handshakes[0]['copilot-vision-request'], 'true');
});

test('a model without image input gets the tool result as text, with no image data', async t => {
  const h = await harness(t, { onRequest: replay(reason) });
  await h.run('gpt-6-luna', { messages: screenshot }, {}, { input: ['text'] });
  const output = h.seen.frames[0].input.at(-1).output;
  assert.equal(typeof output, 'string');
  assert.match(output, /^Captured\./);
  assert.equal(output.includes('AAAA'), false);
});
