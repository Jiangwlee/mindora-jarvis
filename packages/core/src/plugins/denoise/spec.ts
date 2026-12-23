/**
 * 输入降噪配置面（namespace 'denoise'）。
 *
 * 取值同时支持：设置页（配置中心 DB）、对话页语音栏快捷设置（同一 PUT /api/v1/config/denoise）、
 * 配置文件 ~/.cpm-harness/config.json 的 `denoise` 节（file-first：文件写了就以文件为准，设置页只读）。
 *
 * 模式可单独用频谱（谱减法 / 维纳）或神经网络（GTCRN），也可组合（combined + combinedOrder）；
 * 音频在进入语音模型前（interaction-bridge feedCerebellum）处理，对麦克风上行与手动注入音频同样生效。
 * 另有响度归一化（normalize / targetRmsDb / peakLimitDb）：降噪输出补回被压低的响度、注入音频对齐
 * 麦克风语音响度、峰值保护——注入路径与降噪模式无关（mode=off 也生效）。
 */
import { z } from 'zod';
import {
  DENOISE_COMBINED_ORDERS,
  DENOISE_MODES,
  DENOISE_NAMESPACE,
  DENOISE_NORMALIZE_MODES,
  DENOISE_SPECTRAL_ALGORITHMS,
} from '@cpmo/protocol';
import { defineConfigSpec } from '../../services/configurable';

export const denoiseConfigSpec = defineConfigSpec({
  namespace: DENOISE_NAMESPACE,
  label: '输入降噪',
  description:
    '会话上行音频（麦克风与手动注入）送入语音模型前的降噪：频谱类（谱减法 / 维纳滤波）与神经网络（GTCRN，随包模型）可单独或组合使用。' +
    '支持设置页、对话页快捷设置、PUT /api/v1/config/denoise 与配置文件 ~/.cpm-harness/config.json 的 denoise 节（配置文件优先），变更即时生效。',
  schema: z.object({
    mode: z.enum(DENOISE_MODES),
    spectralAlgorithm: z.enum(DENOISE_SPECTRAL_ALGORITHMS),
    spectralStrength: z.number().min(0.1).max(4),
    spectralFloor: z.number().min(0).max(0.5),
    combinedOrder: z.enum(DENOISE_COMBINED_ORDERS),
    normalize: z.enum(DENOISE_NORMALIZE_MODES),
    targetRmsDb: z.number().min(-40).max(0),
    peakLimitDb: z.number().min(-12).max(0),
  }),
  defaults: {
    mode: 'off' as const,
    spectralAlgorithm: 'wiener' as const,
    spectralStrength: 1.5,
    spectralFloor: 0.05,
    combinedOrder: 'neural-first' as const,
    normalize: 'match' as const,
    targetRmsDb: -20,
    peakLimitDb: -1,
  },
  uiHints: {
    mode: {
      label: '降噪模式',
      help: 'off＝关闭（默认）；spectral＝仅频谱降噪；neural＝仅神经网络（GTCRN）；combined＝组合（顺序见「组合顺序」）。对麦克风输入与手动注入音频都生效，变更即时生效（下一块音频开始）。',
      tier: 'common',
    },
    spectralAlgorithm: {
      label: '频谱算法',
      help: '谱减法：经典功率域过减、计算量极小、力度明显；维纳滤波：决策导向先验 SNR，音乐噪声更少、听感更自然（默认）。',
      tier: 'common',
      visibleWhen: { key: 'mode', equals: ['spectral', 'combined'] },
    },
    spectralStrength: {
      label: '降噪强度',
      help: '过减 / 维纳强度（0.1–4，默认 1.5）。越大压得越狠，过大可能吃掉辅音或带出「水下感」。',
      tier: 'common',
      visibleWhen: { key: 'mode', equals: ['spectral', 'combined'] },
    },
    spectralFloor: {
      label: '残留底噪',
      help: '增益下限（0–0.5，默认 0.05，即 -26 dB）。越大保留越多环境底噪、听感更自然，越小背景越「干净」但可能有音乐噪声。',
      tier: 'common',
      visibleWhen: { key: 'mode', equals: ['spectral', 'combined'] },
    },
    combinedOrder: {
      label: '组合顺序',
      help: 'neural-first＝先神经网络清噪、再频谱收尾（默认）；spectral-first＝先频谱去稳态噪声、再神经网络清残留。',
      tier: 'common',
      visibleWhen: { key: 'mode', equals: ['combined'] },
    },
    normalize: {
      label: '响度归一化',
      help:
        '处理数据时的响度对齐：off＝不做响度处理；match＝向输入对齐（默认）——降噪后补回被压低的响度（流式只按语音段补偿，不抬回噪声）、' +
        '手动注入音频对齐麦克风语音响度（没有麦克风参考时用「目标响度」兜底）、试听输出与原音频等响便于对比；target＝统一对齐到「目标响度」。' +
        '开启时始终带峰值保护（见「峰值上限」），注入音频与降噪是否开启无关、始终生效。',
      tier: 'common',
    },
    targetRmsDb: {
      label: '目标响度',
      help: 'target 模式对齐到的响度（RMS，dBFS；-40–0，默认 -20，接近正常说话听感、留足峰值余量）。match 模式下注入音频没有麦克风响度参考时也用它兜底。',
      tier: 'common',
      visibleWhen: { key: 'normalize', equals: ['match', 'target'] },
    },
    peakLimitDb: {
      label: '峰值上限',
      help: '峰值保护上限（dBFS；-12–0，默认 -1）：归一化 / 补偿后超过上限的样本被压回（离线整段精确缩放、流式软限幅），防止削波爆音；上限以下完全不影响音质。',
      tier: 'common',
      visibleWhen: { key: 'normalize', equals: ['match', 'target'] },
    },
  },
});
