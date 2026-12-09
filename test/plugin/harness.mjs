// Loopback harness: the real provider object with synthetic credentials, a recording HTTP
// stub for Copilot's JSON endpoints, and a real WebSocket server for ws:/responses.
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { openProviderWebSocket } from 'openclaw/plugin-sdk/provider-http';
import { WebSocketServer } from 'openclaw/plugin-sdk/websocket-runtime';
import { createCopilotProvider } from './subject.mjs';

export const fixture = async name => JSON.parse(await readFile(new URL('../fixtures/' + name + '.json', import.meta.url)));
export const TOKEN = 'synthetic-github-token';
export const BASE = 'https://api.example-account.githubcopilot.com';

export async function harness(t, { onRequest = () => {}, autoReply, delegate, handshakeStatus, resolveToken = async () => TOKEN } = {}) {
  const catalog = (await fixture('live-catalog')).data;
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
    if (u.pathname === '/copilot_internal/user') return { status: 200, text: JSON.stringify({ endpoints: { api: BASE } }) };
    if (u.pathname === '/models') return { status: 200, text: JSON.stringify({ data: catalog }) };
    if (u.pathname === '/auto' && autoReply) return autoReply(JSON.parse(init.body));
    return { status: 404, text: 'not found' };
  };
  const provider = createCopilotProvider({
    integrationId: 'vscode-chat', http, delegate: delegate ?? (() => { throw new Error('unexpected delegate'); }),
    resolveToken,
    openSocket: ({ url, headers, signal }) => {
      seen.urls = [...(seen.urls ?? []), url];
      const local = 'http://127.0.0.1:' + port;
      return openProviderWebSocket({ url: local.replace('http:', 'ws:') + new URL(url).pathname, baseUrl: local, headers, signal, timeoutMs: 1000, allowPrivateNetwork: true, trustConfiguredBaseUrlOrigin: false });
    },
  });
  const model = (id, api = 'openai-responses') => ({ id, name: id, api, provider: 'github-copilot-compat', baseUrl: BASE, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16000 });
  const run = async (id, context, options = {}) => {
    const m = model(id, options.api);
    const stream = provider.createStreamFn({ provider: 'github-copilot-compat', modelId: id, model: m });
    const s = await stream(m, context, { apiKey: TOKEN, signal: AbortSignal.timeout(3000), ...options });
    const events = [];
    for await (const e of s) events.push(e.type);
    return { events, result: await s.result() };
  };
  return { provider, seen, run, model };
}

export const replay = frames => (_frame, socket) => { for (const f of frames) socket.send(JSON.stringify(f)); };
export const assistant = (content, stopReason = 'toolUse') => ({ role: 'assistant', content, api: 'openai-responses', provider: 'github-copilot-compat', model: 'gpt-6-luna', stopReason,
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 1 });
