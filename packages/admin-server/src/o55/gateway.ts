import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { createHostGuard } from '../host-guard';
import { LOCAL_O55_ENDPOINT } from '@cpmo/protocol';

export const host = '127.0.0.1';
export const enginePort = 19095;
const endpoint = new URL(LOCAL_O55_ENDPOINT);
const port = Number(endpoint.port);

export function prepareInit(raw: string, mode: string, reference: string): string {
  const message = JSON.parse(raw);
  const p = message.payload;
  if (message.type !== 'session.init' || !p || typeof p !== 'object' || Array.isArray(p)) throw new Error('Expected session.init');
  p.mode = 'full_duplex';
  p.input_mode ??= mode;
  if (p.fc_duplex) {
    p.config ??= {};
    p.config.unit_policy ??= p.unit_policy;
    p.system ??= {};
    p.system.segments ??= [];
    const audio = p.system.segments.find((segment: { kind: string }) => segment.kind === 'audio');
    p.tts_prompt_audio ??= audio?.audio ?? { source: 'base64', format: 'wav', data: reference };
    if (!audio) {
      p.system.segments.push({ kind: 'text', text: '请模仿以下音色回答：' }, { kind: 'audio', audio: p.tts_prompt_audio });
    }
  }
  return JSON.stringify(message);
}

// The native handler accepts tool_result[.delta/.done] and standalone_event without "input.".
export function upstream(raw: string): string | null {
  const message = JSON.parse(raw);
  if (message.type === 'session.close') return null;
  if (/^input\.(tool_result(\.(delta|done))?|standalone_event)$/.test(message.type)) {
    message.type = message.type.slice(6);
    return JSON.stringify(message);
  }
  return raw;
}

export async function gateway() {
  let reference: string | undefined;
  let backend: WebSocket | undefined;
  const model = {
    id: 'MiniCPM-o-5.5', object: 'model', llm_context_limit: 16384,
    capabilities: { request_types: ['audio_duplex', 'omni_duplex', 'omni_fc'], modes: ['audio', 'omni'] },
  };
  const guard = createHostGuard({}, () => port);
  const server = createServer((req, res) => {
    if (!guard.checkRequest(req).ok) return res.writeHead(403).end();
    if (!reference) return res.writeHead(503).end();
    const path = req.url?.split('?')[0];
    if (path !== '/v1/info' && path !== '/v1/models') return res.writeHead(404).end();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(path === '/v1/info' ? { models: [model] } : { object: 'list', data: [model] }));
  });
  const ws = new WebSocketServer({ noServer: true, path: endpoint.pathname, maxPayload: 16 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (!guard.checkUpgrade(req).ok || !reference) return socket.destroy();
    const voice = reference;
    const mode = new URLSearchParams(req.url?.split('?')[1]).get('mode') ?? 'audio';
    ws.handleUpgrade(req, socket, head, client => {
      client.on('error', () => client.terminate());
      if (backend) {
        client.send(JSON.stringify({ type: 'session.closed', reason: 'local_model_busy' }));
        return client.close(1013, 'local_model_busy');
      }
      const engine = new WebSocket('ws://' + host + ':' + enginePort + '/backend', { handshakeTimeout: 5000 });
      backend = engine;
      let initialized = false;
      const timer = setTimeout(() => client.close(1008, 'session.init timeout'), 15000);
      client.once('close', () => {
        clearTimeout(timer);
        // The native handler releases the session when its socket ends. Never race an HTTP close with it.
        engine.terminate();
      });
      engine.once('close', () => {
        backend = undefined;
        client.close();
      });
      engine.on('error', () => client.close(1011, 'engine offline'));
      engine.on('open', () => client.send(JSON.stringify({ type: 'session.queue_done' })));
      engine.on('message', data => client.send(data, { binary: false }));
      client.on('message', data => {
        if (engine.readyState !== WebSocket.OPEN) return client.close(1008, 'wait for session.queue_done');
        try {
          if (initialized) {
            const frame = upstream(data.toString());
            if (frame !== null) return engine.send(frame);
            client.send(JSON.stringify({ type: 'session.closed', reason: 'client_disconnected' }));
            return client.close();
          }
          engine.send(prepareInit(data.toString(), mode, voice));
          initialized = true;
          clearTimeout(timer);
        } catch {
          client.close(1008, 'invalid message');
        }
      });
    });
  });
  server.listen(port, host);
  await once(server, 'listening');
  return {
    ready: (wav: string) => { reference = wav; },
    close: () => {
      reference = undefined;
      for (const client of ws.clients) client.terminate();
      backend?.terminate();
      ws.close();
      server.close();
      server.closeAllConnections();
    },
  };
}
