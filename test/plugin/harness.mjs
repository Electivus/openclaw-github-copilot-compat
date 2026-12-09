// Loopback harness: the real provider object with synthetic credentials, a recording HTTP
// stub for Copilot's JSON endpoints, and a real WebSocket server for ws:/responses.
import http from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { openProviderWebSocket } from 'openclaw/plugin-sdk/provider-http';
import { WebSocketServer } from 'openclaw/plugin-sdk/websocket-runtime';
import { createCopilotProvider } from './subject.mjs';

export const fixture = async name => JSON.parse(await readFile(new URL('../fixtures/' + name + '.json', import.meta.url)));
export const TOKEN = 'synthetic-github-token';
export const BASE = 'https://api.example-account.githubcopilot.com';
// The day the fixtures were recorded: the MAI Code 2 promotion in the price fixture is running.
export const NOW = Date.parse('2026-12-09T12:00:00Z');

export async function harness(t, { onRequest = () => {}, autoReply, delegate, handshakeStatus, resolveToken = async () => TOKEN, pricesStatus = 200, fusionRouter } = {}) {
  const catalog = (await fixture('live-catalog')).data;
  const priced = (await fixture('live-catalog-prices')).data;
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/responses',
    ...(handshakeStatus ? { verifyClient: (_info, done) => done(false, handshakeStatus) } : {}) });
  await once(server, 'listening');
  t.after(async () => { for (const s of server.clients) s.terminate(); await new Promise(r => server.close(r)); });
  const seen = { http: [], handshakes: [], frames: [], sockets: 0 };
  server.on('connection', (socket, req) => {
    seen.sockets++;
    seen.handshakes.push(req.headers);
    socket.on('message', raw => { const frame = JSON.parse(raw.toString()); seen.frames.push(frame); onRequest(frame, socket); });
  });
  const port = server.address().port;
  const http = async (url, init) => {
    const u = new URL(url);
    seen.http.push({ method: init.method, path: u.pathname, headers: init.headers, body: init.body && JSON.parse(init.body) });
    // As Copilot answers a bearer that is not a GitHub sign-in (seen live from the /models request).
    if ((u.pathname === '/models' || u.pathname === '/copilot_internal/user') && init.headers.Authorization !== 'Bearer ' + TOKEN) return { status: 400, text: 'bad request: Authorization header is badly formatted' };
    if (u.pathname === '/copilot_internal/user') return { status: 200, text: JSON.stringify({ endpoints: { api: BASE } }) };
    // Copilot lists billing only on the versioned catalog request.
    if (u.pathname === '/models' && init.headers['X-GitHub-Api-Version'] === '2026-06-01') return { status: pricesStatus, text: pricesStatus === 200 ? JSON.stringify({ data: priced }) : 'unavailable' };
    if (u.pathname === '/models') return { status: 200, text: JSON.stringify({ data: catalog }) };
    if (u.pathname === '/auto' && autoReply) return autoReply(JSON.parse(init.body));
    return { status: 404, text: 'not found' };
  };
  const provider = createCopilotProvider({
    integrationId: 'vscode-chat', http, delegate: delegate ?? (() => { throw new Error('unexpected delegate'); }),
    resolveToken, now: () => NOW, fusionRouter,
    openSocket: ({ url, headers, signal }) => {
      seen.urls = [...(seen.urls ?? []), url];
      const local = 'http://127.0.0.1:' + port;
      return openProviderWebSocket({ url: local.replace('http:', 'ws:') + new URL(url).pathname, baseUrl: local, headers, signal, timeoutMs: 1000, allowPrivateNetwork: true, trustConfiguredBaseUrlOrigin: false });
    },
  });
  const model = (id, api = 'openai-responses') => ({ id, name: id, api, provider: 'github-copilot-compat', baseUrl: BASE, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16000 });
  // modelFields: what OpenClaw's resolved model carries beyond the basics, such as the catalog cost.
  const run = async (id, context, options = {}, modelFields = {}) => {
    const m = { ...model(id, options.api), ...modelFields };
    const stream = provider.createStreamFn({ provider: 'github-copilot-compat', modelId: id, model: m });
    const s = await stream(m, context, { apiKey: TOKEN, signal: AbortSignal.timeout(3000), ...options });
    const events = [];
    for await (const e of s) events.push(e.type);
    return { events, result: await s.result() };
  };
  return { provider, seen, run, model };
}

// Loopback Chat Completions endpoint for OpenClaw's real transport: records each request body and
// answers one streamed chunk with the given usage.
export async function chatCompletionsServer(t, usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }) {
  const bodies = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    bodies.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ id: 'chunk', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage }) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(r => server.close(r)));
  return { baseUrl: 'http://127.0.0.1:' + server.address().port, bodies };
}

export const replay = frames => (_frame, socket) => { for (const f of frames) socket.send(JSON.stringify(f)); };
export const assistant = (content, stopReason = 'toolUse') => ({ role: 'assistant', content, api: 'openai-responses', provider: 'github-copilot-compat', model: 'gpt-6-luna', stopReason,
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 1 });
