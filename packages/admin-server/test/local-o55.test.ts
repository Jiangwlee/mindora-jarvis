import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createAdminServer } from '../src';
import { prepareInit, upstream } from '../src/o55/gateway';
import { hubFiles, selectWeights } from '../src/o55/hubs';
import * as weights from '../src/o55/weights';
import { promptSteps, resolveWeights } from '../src/o55/weights';

describe('local MiniCPM-o 5.5', () => {
  it('honours the explicit local directory without falling back to another installation or a hub', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'o55-local-'));
    try {
      vi.stubEnv('CPM_O55_MODELS', directory);
      const source = selectWeights('auto');
      expect(source).toEqual({ kind: 'local', directory });
      expect(selectWeights('huggingface').directory).not.toBe(directory);
      await expect(resolveWeights(source, new AbortController().signal)).rejects.toThrow('Missing GGUF: ' + directory);
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('defaults to both mirrors on a fresh install and recognises the complete public five-step bundle locally', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'o55-public-'));
    const local = vi.spyOn(weights, 'localWeights').mockReturnValue({ kind: 'local', directory });
    try {
      vi.stubEnv('CPM_O55_MODELS', undefined);
      expect(selectWeights('auto').kind).toBe('auto');
      expect(selectWeights('local').kind).toBe('local');
      expect(selectWeights('modelscope').directory).toBe(selectWeights('huggingface').directory);
      for (const file of hubFiles('auto')) {
        expect(file.sources.map(url => new URL(url).hostname)).toEqual(['modelscope.cn', 'huggingface.co']);
        const path = join(directory, file.rel);
        await mkdir(dirname(path), { recursive: true });
        const header = Buffer.alloc(128);
        header.write('GGUF');
        if (file.rel === weights.packedName) header.write('qwen35moe', 24);
        if (file.rel.endsWith('/prompt_cache.gguf')) {
          const offset = 24 + header.write('prompt_cache.estimator_cnn_cache', 24);
          header.writeUInt32LE(4, offset);
          header.writeBigUInt64LE(80n, offset + 20);
        }
        await writeFile(path, header);
      }
      const source = selectWeights('auto');
      expect(source.kind).toBe('local');
      await expect(resolveWeights(source, new AbortController().signal)).resolves.toMatchObject({ steps: 5, packed: false });
    } finally {
      local.mockRestore();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('stops before inspecting a cancelled snapshot, even if the provider resolves', async () => {
    const controller = new AbortController();
    const materialize = vi.fn(async () => controller.abort(new Error('deployment cancelled')));
    await expect(resolveWeights({
      kind: 'modelscope', directory: tmpdir(), materialize,
    }, controller.signal)).rejects.toThrow('deployment cancelled');
    expect(materialize).toHaveBeenCalledWith(controller.signal);
  });

  it('keeps FC tools, unit policy and a caller supplied voice', () => {
    const audio = { source: 'base64', format: 'wav', data: 'custom' };
    const system = { segments: [{ kind: 'audio', audio }], tools: [{ name: 'weather' }] };
    const payload = { fc_duplex: true, system, unit_policy: { mode: 'strict' } };
    const result = JSON.parse(prepareInit(JSON.stringify({ type: 'session.init', payload }), 'omni', 'default'));
    expect(result.payload).toMatchObject({ input_mode: 'omni', system, tts_prompt_audio: audio, config: { unit_policy: payload.unit_policy } });
    expect(result.payload.system.segments).toHaveLength(1);
  });

  it('provides a reference only when missing and preserves the text prompt', () => {
    const text = { kind: 'text', text: 'assistant' };
    const payload = { fc_duplex: true, system: { segments: [text] } };
    const result = JSON.parse(prepareInit(JSON.stringify({ type: 'session.init', payload }), 'audio', 'default'));
    expect(result.payload.system.segments[0]).toEqual(text);
    expect(result.payload.system.segments.at(-1).audio).toEqual(result.payload.tts_prompt_audio);
    expect(result.payload.tts_prompt_audio.data).toBe('default');
  });

  it.each(['tool_result', 'tool_result.delta', 'tool_result.done', 'standalone_event'])('forwards %s using native event names', type => {
    const frame = { type: 'input.' + type, tool_call_id: 'call', content: 'input.tool_result' };
    expect(JSON.parse(upstream(JSON.stringify(frame))!)).toEqual({ ...frame, type });
  });

  it('does not send session.close as an unsupported engine input', () => {
    expect(upstream('{"type":"session.close"}')).toBeNull();
    const raw = '{"type":"input.append","input":{"input_id":"id","audio_base64":"AAA="}}';
    expect(upstream(raw)).toBe(raw);
  });

  it('selects the correct Token2Wav build and rejects incompatible caches', () => {
    const name = 'prompt_cache.estimator_cnn_cache';
    const tensor = Buffer.alloc(name.length + 36);
    tensor.write(name);
    tensor.writeUInt32LE(4, name.length);
    for (const steps of [5, 10]) {
      tensor.writeBigUInt64LE(BigInt(16 * steps), name.length + 20);
      expect(promptSteps(tensor)).toBe(steps);
    }
    expect(() => promptSteps(tensor.subarray(0, -1))).toThrow();
  });

  it('rejects cross-site starts and unknown sources without launching a deployment', async () => {
    const admin = await createAdminServer(0, { host: '127.0.0.1' });
    try {
      const url = 'http://127.0.0.1:' + admin.port + '/api/v1/local/o55';
      const result = await fetch(url + '/start', { method: 'POST', headers: { Origin: 'https://example.org' } });
      expect(result.status).toBe(403);
      const invalid = await fetch(url + '/start', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: 'https://example.org' }),
      });
      expect(invalid.status).toBe(400);
      expect(await (await fetch(url)).json()).toMatchObject({ data: { phase: 'idle' } });
    } finally {
      await admin.close();
    }
  });
});
