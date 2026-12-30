import { downloadModelFiles, type ModelDownloadProgress } from '@cpmo/core';
import type { O55Source } from '@cpmo/protocol';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { hasLocalBundle, localWeights, type O55WeightSource } from './weights';

const repo = 'openbmb/MiniCPM-o-5_5-gguf';
const revisions = {
  modelscope: 'c60323f8aedbf105ccee85a596b975ecf7e0cba0',
  huggingface: '409762fc4236f3ed9b1e32bbcd68522a6ca4817f',
};
const hubs = {
  modelscope: `https://modelscope.cn/models/${repo}/resolve/${revisions.modelscope}`,
  huggingface: `https://huggingface.co/${repo}/resolve/${revisions.huggingface}`,
};

// Same bytes on both hubs. Pin the entire bundle, including the five-step voice cache.
const manifest = [
  { rel: 'tts/MiniCPM-o-5_5-projector-F16.gguf', size: 4331808, sha256: '3e60e7ecb957016c24c502f23358af95127116e6010445439ef063176f7353fd' },
  { rel: 'token2wav-gguf/flow_extra.gguf', size: 13663232, sha256: 'df73ff4e43f7b1f96b8ffcf546c5d0fc49fa177c3d9f6d5c4b9acfe9e61c4905' },
  { rel: 'token2wav-gguf/causal_hift.gguf', size: 83079104, sha256: '9bbba4ea8d102c6c31d20d889c054c3845eb99c5180959acd8b5f234a8415a73' },
  { rel: 'token2wav-gguf/encoder.gguf', size: 151338848, sha256: 'b8184d7a78d5bc40ae88aee946fdec898f4dd07f10fc966258dc951dc5db93b8' },
  { rel: 'token2wav-gguf/prompt_cache.gguf', size: 211612928, sha256: '419aeed1da6d65e37453b93e3f71637176ac3fc04900f59151b8dd0aa6ed3486' },
  { rel: 'token2wav-gguf/flow_matching.gguf', size: 458250144, sha256: 'f8d710a1bd986f2a4e8e826df42580f10b7f700150a653c4f6534d0bb8b00ad7' },
  { rel: 'audio/MiniCPM-o-5_5-audio-F16.gguf', size: 630791392, sha256: 'b7e0f0c105a0acfd4da33c858c50e69a2bb57f68f81d8fdf89f26cd386f45cef' },
  { rel: 'tts/MiniCPM-o-5_5-tts-F16.gguf', size: 837197888, sha256: '124ecc2d496e5cd44a694bb47db9fbc2247d73be987e77ce979591f9be03f521' },
  { rel: 'vision/MiniCPM-o-5_5-vision-F16.gguf', size: 1106898496, sha256: 'f7db92342114362372ad502159ff1ed2f457c04d2de0145a48ad57bfed8c7d6b' },
  { rel: 'MiniCPM-o-5_5-Q4_K_M.gguf', size: 21166323776, sha256: '20988ab7be8e2236c7d6fd3eed3647bb2ff240d09a8c02a3c0e94f63d194389b' },
];

export function hubDirectory(): string {
  return join(homedir(), 'Library/Caches/cpm-harness/o55/weights', revisions.huggingface);
}

export function hubFiles(kind: Exclude<O55Source, 'local'>) {
  const bases = kind === 'auto' ? [hubs.modelscope, hubs.huggingface] : [hubs[kind]];
  return manifest.map(file => ({ ...file, sources: bases.map(base => base + '/' + file.rel) }));
}

export function selectWeights(kind: O55Source, onProgress?: (p: ModelDownloadProgress) => void): O55WeightSource {
  const local = localWeights();
  if (kind === 'local' || (kind === 'auto' && (process.env.CPM_O55_MODELS || hasLocalBundle(local.directory)))) return local;
  const directory = hubDirectory();
  return {
    kind, directory,
    materialize: signal => downloadModelFiles({
      dir: directory, files: hubFiles(kind), signal, onProgress,
      reserveBytes: 25 * 1024 ** 3, // LES conversion keeps the raw GGUF alongside the packed model.
    }),
  };
}
