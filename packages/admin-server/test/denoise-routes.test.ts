/**
 * 输入降噪路由（GET /denoise/status、POST /denoise/process）：网关替身验证形状与错误映射——
 * 未接 core → 503；缺 audioBase64 / 过大 → 400；参数透传；网关报错 → 400 原样带原因。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import type { DenoiseGateway, DenoiseProcessRequest, DenoiseStatus } from '@cpmo/protocol';
import { DENOISE_PROCESS_MAX_BASE64_CHARS } from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function listen(delNoise?: DenoiseGateway): Promise<string> {
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use('/api/v1', createApiRouter(delNoise !== undefined ? { denoise: delNoise } : {}));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

const STATUS = {
  namespace: 'denoise',
  enabled: true,
  mode: 'off',
  effectiveMode: 'off',
  settings: { mode: 'off', spectralAlgorithm: 'wiener', spectralStrength: 1.5, spectralFloor: 0.05, combinedOrder: 'neural-first' },
  available: { modes: ['off', 'spectral', 'neural', 'combined'], spectralAlgorithms: ['spectral_subtraction', 'wiener'], combinedOrders: ['spectral-first', 'neural-first'] },
  model: { id: 'gtcrn', label: 'GTCRN', path: '/tmp/gtcrn_simple.onnx', bundled: true, state: 'installed', sizeBytes: 1 },
  engine: { state: 'idle' },
} as unknown as DenoiseStatus;

function fakeGateway(calls: DenoiseProcessRequest[]): DenoiseGateway {
  return {
    status: () => STATUS,
    process: async (request) => {
      if (request.audioBase64 === 'bad') throw new Error('不是 WAV 文件');
      calls.push(request);
      return {
        wavBase64: 'UklGRg==',
        sampleRate: 16000,
        durationMs: 1000,
        processingMs: 5,
        rmsInDb: -20,
        rmsOutDb: -25,
        mode: request.mode ?? 'off',
        spectralAlgorithm: request.spectralAlgorithm ?? 'wiener',
        spectralStrength: request.spectralStrength ?? 1.5,
        spectralFloor: request.spectralFloor ?? 0.05,
        combinedOrder: request.combinedOrder ?? 'neural-first',
      };
    },
  };
}

describe('/denoise 路由', () => {
  it('status 与 process（参数透传）', async () => {
    const calls: DenoiseProcessRequest[] = [];
    const base = await listen(fakeGateway(calls));
    const status = await fetch(`${base}/denoise/status`).then((res) => res.json() as Promise<{ code: number; data: DenoiseStatus }>);
    expect(status.code).toBe(0);
    expect(status.data.namespace).toBe('denoise');
    const response = await fetch(`${base}/denoise/process`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: 'UklGRg==', mode: 'combined', spectralAlgorithm: 'wiener', spectralStrength: 2, spectralFloor: 0.1, combinedOrder: 'spectral-first' }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { code: number; data: { rmsOutDb: number } };
    expect(body.code).toBe(0);
    expect(body.data.rmsOutDb).toBe(-25);
    expect(calls[0]).toMatchObject({ audioBase64: 'UklGRg==', mode: 'combined', spectralStrength: 2, combinedOrder: 'spectral-first' });
  });

  it('缺少音频 / 过大 / 网关报错 → 400；未接 core → 503', async () => {
    const base = await listen(fakeGateway([]));
    const missing = await fetch(`${base}/denoise/process`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { msg: string }).msg).toContain('缺少音频数据');
    const huge = await fetch(`${base}/denoise/process`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: 'A'.repeat(DENOISE_PROCESS_MAX_BASE64_CHARS + 4) }),
    });
    expect(huge.status).toBe(400);
    expect(((await huge.json()) as { msg: string }).msg).toContain('过大');
    const bad = await fetch(`${base}/denoise/process`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ audioBase64: 'bad' }) });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { msg: string }).msg).toContain('不是 WAV 文件');

    const bare = await listen();
    expect((await fetch(`${bare}/denoise/status`)).status).toBe(503);
    expect((await fetch(`${bare}/denoise/process`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ audioBase64: 'UklGRg==' }) })).status).toBe(503);
  });
});
