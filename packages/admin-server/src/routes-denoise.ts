/**
 * 输入降噪路由（设置页 / 对话页快捷设置 / 降噪试听测试页共用）：
 * - GET  /denoise/status   当前生效配置 / 可用算法 / 随包 GTCRN 模型状态 / worker 状态
 * - POST /denoise/process  试听处理：body { audioBase64: WAV 整体 base64, mode?, spectralAlgorithm?, spectralStrength?, spectralFloor?, combinedOrder?,
 *                          normalize?, targetRmsDb?, peakLimitDb? }
 *                          → { wavBase64, durationMs, processingMs, rmsInDb, rmsOutDb, normalizeGainDb?, ...生效参数 }
 * 配置本身的读写走统一配置接口 PUT/GET /api/v1/config/denoise（配置文件优先于设置页）。
 * denoise 插件未装配时回 503。
 */
import type { Response, Router } from 'express';
import {
  API_CODE,
  DENOISE_PROCESS_MAX_BASE64_CHARS,
  fail,
  ok,
  type DenoiseGateway,
  type DenoiseProcessRequest,
} from '@cpmo/protocol';
import { HTTP_BAD_REQUEST, HTTP_SERVICE_UNAVAILABLE } from './constants';

export const MSG_DENOISE_NOT_WIRED = '输入降噪未接入（denoise 插件未装配）';

export function registerDenoiseRoutes(router: Router, gateway?: DenoiseGateway): void {
  const requireGateway = (res: Response): DenoiseGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_DENOISE_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };
  const badRequest = (res: Response, error: unknown): void => {
    res.status(HTTP_BAD_REQUEST).json(fail(String(error instanceof Error ? error.message : error), API_CODE.BAD_REQUEST));
  };

  router.get('/denoise/status', (_req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    res.json(ok(gw.status()));
  });

  router.post('/denoise/process', (req, res) => {
    const gw = requireGateway(res);
    if (!gw) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64 : '';
    if (audioBase64 === '') {
      badRequest(res, new Error('缺少音频数据：需要 { audioBase64: WAV 文件 base64 }'));
      return;
    }
    if (audioBase64.length > DENOISE_PROCESS_MAX_BASE64_CHARS) {
      badRequest(res, new Error('音频文件过大：单次试听最多 12 MB WAV（约 6 分钟 16k 单声道）'));
      return;
    }
    const request: DenoiseProcessRequest = {
      audioBase64,
      ...(typeof body.mode === 'string' ? { mode: body.mode as DenoiseProcessRequest['mode'] } : {}),
      ...(typeof body.spectralAlgorithm === 'string'
        ? { spectralAlgorithm: body.spectralAlgorithm as DenoiseProcessRequest['spectralAlgorithm'] }
        : {}),
      ...(typeof body.spectralStrength === 'number' ? { spectralStrength: body.spectralStrength } : {}),
      ...(typeof body.spectralFloor === 'number' ? { spectralFloor: body.spectralFloor } : {}),
      ...(typeof body.combinedOrder === 'string'
        ? { combinedOrder: body.combinedOrder as DenoiseProcessRequest['combinedOrder'] }
        : {}),
      ...(typeof body.normalize === 'string' ? { normalize: body.normalize as DenoiseProcessRequest['normalize'] } : {}),
      ...(typeof body.targetRmsDb === 'number' ? { targetRmsDb: body.targetRmsDb } : {}),
      ...(typeof body.peakLimitDb === 'number' ? { peakLimitDb: body.peakLimitDb } : {}),
    };
    gw.process(request)
      .then((result) => res.json(ok(result)))
      .catch((error: unknown) => badRequest(res, error));
  });
}
