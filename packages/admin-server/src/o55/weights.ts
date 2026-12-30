import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { O55Source } from '@cpmo/protocol';

/** Only a fully materialized directory reaches the engine. */
export type O55WeightSource =
  | { kind: 'local'; directory: string }
  | {
      kind: Exclude<O55Source, 'local'>;
      directory: string;
      materialize(signal: AbortSignal): Promise<void>;
    };

export const packedName = 'MiniCPM-o-5_5-Q4_K_M.gguf';
const mainNames = [packedName, 'MiniCPM-o-5.5-Q4_K_M.gguf', 'model.gguf'];
const cache = 'token2wav-gguf/prompt_cache.gguf';
const components = [
  ...['audio', 'vision', 'tts'].map(dir => ['5_5', '5.5'].map(version => dir + '/MiniCPM-o-' + version + '-' + dir + '-F16.gguf')),
  ['tts/projector.gguf', 'tts/MiniCPM-o-5_5-projector-F16.gguf', 'tts/MiniCPM-o-5.5-projector-F16.gguf'],
  ...['causal_hift', 'encoder', 'flow_extra', 'flow_matching'].map(name => ['token2wav-gguf/' + name + '.gguf']),
];

function findFile(root: string, names: string[]): string {
  const path = names.map(name => join(root, name)).find(name => existsSync(name));
  if (!path) throw new Error('Missing GGUF: ' + root + '/{' + names.join(', ') + '}');
  return path;
}

export function hasLocalBundle(root: string): boolean {
  return [mainNames, [cache], ...components].every(names => names.some(name => existsSync(join(root, name))));
}

function modelRoot(): string {
  if (process.env.CPM_O55_MODELS) return resolve(process.env.CPM_O55_MODELS);
  const previous = join(homedir(), 'o55-duplex/models');
  const downloads = join(homedir(), 'Downloads/MiniCPM-o-5.5-Q4_K_M');
  return hasLocalBundle(previous) ? previous : downloads;
}

async function header(path: string, length = 1024): Promise<Buffer> {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, 0);
    if (bytesRead < 24 || buffer.toString('ascii', 0, 4) !== 'GGUF') throw new Error('Invalid GGUF: ' + path);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

// The pinned engine defaults to five steps. O5 bundles also ship with 10-step caches.
export function promptSteps(buffer: Buffer): number {
  const name = 'prompt_cache.estimator_cnn_cache';
  const index = buffer.indexOf(name);
  const offset = index + name.length;
  if (index >= 0 && buffer.length >= offset + 36 && buffer.readUInt32LE(offset) === 4) {
    const steps = Number(buffer.readBigUInt64LE(offset + 20)) / 16;
    if (steps === 5 || steps === 10) return steps;
  }
  throw new Error('Unsupported Token2Wav prompt_cache.gguf');
}

export function localWeights(): O55WeightSource {
  return { kind: 'local', directory: modelRoot() };
}

export async function resolveWeights(source: O55WeightSource, signal: AbortSignal) {
  signal.throwIfAborted();
  if (source.kind !== 'local') await source.materialize(signal);
  signal.throwIfAborted();
  const models = source.directory;
  const input = findFile(models, mainNames);
  const metadata = await header(input, 16 * 1024 * 1024);
  if (!metadata.includes('qwen35moe')) throw new Error('Expected MiniCPM-o 5.5 Q4_K_M: ' + input);
  for (const names of components) {
    signal.throwIfAborted();
    await header(findFile(models, names));
  }
  const steps = promptSteps(await header(findFile(models, [cache])));
  return { models, input, steps, packed: metadata.includes('les.moe.layout') };
}
