import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fail, ok, LOCAL_O55_ENDPOINT, O55_SOURCES, type O55Source, type O55Status } from '@cpmo/protocol';
import { Router } from 'express';
import { createHostGuard } from '../host-guard';
import { enginePort, gateway, host } from './gateway';
import { hubDirectory, selectWeights } from './hubs';
import { prepare } from './prepare';
import { localWeights, type O55WeightSource } from './weights';

type Phase = O55Status['phase'];
const origin = 'http://' + host + ':' + enginePort;

async function checkPort() {
  const probe = createServer();
  probe.listen(enginePort, host);
  await once(probe, 'listening');
  await new Promise<void>(resolve => probe.close(() => resolve()));
}

async function warmup(output: string, signal: AbortSignal) {
  const deadline = Date.now() + 120_000;
  while (true) {
    signal.throwIfAborted();
    if (Date.now() > deadline) throw new Error('llama-omni-server /health timeout');
    const res = await fetch(origin + '/health', { signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) }).catch(() => null);
    await res?.body?.cancel();
    if (res?.ok) break;
    await delay(500, undefined, { signal });
  }
  const res = await fetch(origin + '/v1/stream/omni_init', {
    method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      media_type: 2, duplex_mode: true, use_tts: true, fc_mode: false,
      vision_backend: 'metal', vision_coreml_model_path: '', output_dir: output,
    }),
  });
  const result = await res.json() as { success?: boolean; error?: string };
  if (!res.ok || !result.success) throw new Error('omni_init: ' + (result.error ?? res.status));
}

async function serve(weights: O55WeightSource, controller: AbortController, stage: (phase: Phase) => void) {
  const { signal } = controller;
  const proxy = await gateway();
  try {
    await checkPort();
    const { source, binary, model, root, reference } = await prepare(weights, signal, stage);
    stage('loading');
    const output = join(root, 'output');
    await mkdir(output, { recursive: true });
    await checkPort();
    signal.throwIfAborted();
    const engine = spawn(binary, [
      '-m', model, '--moe-slot-bank', '256', '--moe-decode-window', '48', '-ngl', '99',
      '-c', '16384', '-b', '2048', '-ub', '512', '-t', '4', '--seed', '123', '--host', host, '--port', String(enginePort),
    ], {
      cwd: source, stdio: 'ignore',
      env: {
        ...process.env, OMNI_TTS_RETRY_FIRST: '1', LLAMA_MOE_KEEP_DECODE: '1', LLAMA_MOE_LOOKAHEAD_PREFETCH: '1',
        LLAMA_MOE_LOOKAHEAD_PREFETCH_DEPTH: '8', LLAMA_MOE_IO_THREADS: '8', LLAMA_MOE_F_NOCACHE: '0',
        OMNI_O5_WINDOW_MODE: 'capacity', OMNI_O5_EAGER_PCM: '1', OMNI_O5_AUDIO_GRACE_MS: '120', OMNI_O5_REQUIRE_PROMPT_CACHE: '1',
      },
    });
    const kill = () => { engine.kill('SIGKILL'); };
    process.once('exit', kill);
    const exited = new Promise<void>(resolve => {
      engine.once('error', error => controller.abort(error));
      engine.once('close', (code, reason) => {
        controller.abort(new Error('llama-omni-server exited: ' + (reason ?? code)));
        resolve();
      });
    });
    try {
      await warmup(output, signal);
      signal.throwIfAborted();
      proxy.ready(reference);
      stage('ready');
      await once(signal, 'abort');
    } finally {
      process.off('exit', kill);
      engine.kill('SIGTERM');
      const timer = setTimeout(kill, 2500);
      await exited;
      clearTimeout(timer);
    }
    throw signal.reason;
  } finally {
    proxy.close();
  }
}

export function createO55Deployment(
  getPort: () => number,
  select: typeof selectWeights = selectWeights,
): { router: Router; stop: () => Promise<void> } {
  let phase: Phase = 'idle';
  let error: string | undefined;
  let job: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let selected: O55WeightSource | undefined;
  let download: O55Status['download'];
  const supported = process.platform === 'darwin' && process.arch === 'arm64';
  const status = (): O55Status => {
    const weights = selected ?? select('auto');
    return {
      supported, phase, error, endpoint: LOCAL_O55_ENDPOINT, models: weights.directory, source: weights.kind,
      localDirectory: localWeights().directory, hubDirectory: hubDirectory(), download,
    };
  };
  const start = (source: O55Source) => {
    if (job) return;
    error = undefined;
    phase = 'checking';
    controller = new AbortController();
    selected = select(source, progress => {
      if (phase === 'stopping') return;
      phase = progress.phase;
      download = progress;
    });
    job = serve(selected, controller, next => {
      download = undefined;
      if (phase !== 'stopping') phase = next;
    }).catch((cause: unknown) => {
      if (phase === 'stopping') phase = 'idle';
      else {
        phase = 'error';
        error = cause instanceof Error ? cause.message : String(cause);
      }
    }).finally(() => {
      download = undefined;
      selected = undefined;
      job = undefined;
      controller = undefined;
    });
  };
  const stop = async () => {
    if (!job) return;
    phase = 'stopping';
    controller?.abort();
    await job;
  };
  const router = Router();
  // The default Vite dev server and scripts/dev-isolated.sh proxy requests to this API.
  const guard = createHostGuard({ extraHosts: ['localhost:46173', '127.0.0.1:46173', '127.0.0.1:46350'] }, getPort);
  router.use(guard.middleware, (req, res, next) => {
    const address = req.socket.remoteAddress;
    if (address !== host && address !== '::1' && address !== '::ffff:127.0.0.1') {
      res.status(403).json(fail('Local access only', 403));
    } else next();
  });
  router.get('/', (_req, res) => res.json(ok(status())));
  router.post('/start', (req, res) => {
    const source = req.body?.source ?? 'auto';
    if (!O55_SOURCES.includes(source)) return res.status(400).json(fail('Invalid O5.5 weight source', 400));
    if (!supported) return res.status(400).json(fail('Apple Silicon required', 400));
    start(source);
    return res.json(ok(status()));
  });
  router.post('/stop', (_req, res) => {
    void stop();
    res.json(ok(status()));
  });
  return { router, stop };
}
