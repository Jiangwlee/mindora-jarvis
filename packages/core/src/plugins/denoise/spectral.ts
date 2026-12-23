/**
 * 频谱类降噪（纯 TS，零外部依赖，16 kHz 单声道 PCM16 流 / 离线共用）。
 *
 * 两种算法（同一 STFT 框架，帧长 512 / 步长 128（75% 重叠）/ 周期 Hann 窗 + 窗平方归一化重叠相加）：
 * - spectral_subtraction：谱减法（功率域过减 strength、增益下限 floor）；
 * - wiener：维纳滤波（决策导向先验 SNR 估计，Ephraim–Malah 风格，比硬谱减音乐噪声少）。
 *
 * 噪声估计：逐频点最小值跟踪（minP 单调跟踪下包络、每帧只允许缓慢抬升），乘偏置因子得到噪声功率估计；
 * 静音/起声瞬间不会像「前 N 帧当噪声」那样一上来就把人声切掉。
 *
 * 流式契约：process(chunk) 返回与输入**等长**的样本（内部补 PAD=384 样本初始延迟的零），
 * 跨块状态连续；flush() 返回尾段（离线一-shot 时按 `stream.slice(PAD) + flush` 对齐回原长度）。
 * 音频时钟红线：等长输出保证 unit 分帧器 128ms 块 / 1s unit 的节拍不被破坏。
 */

export const SPECTRAL_FRAME_SIZE = 512;
export const SPECTRAL_HOP = 128;
/** 初始算法延迟（= 帧长 − 步长，24ms）：流式输出前面补等长零，尾部 flush 补回。 */
export const SPECTRAL_PAD = SPECTRAL_FRAME_SIZE - SPECTRAL_HOP;

const HALF = SPECTRAL_FRAME_SIZE / 2;
/** 噪声估计：滑窗最小值统计（窗长 ~0.5s = 64 帧）乘偏置（功率域；Rayleigh 噪声最小值约为均值的 0.3 倍）。 */
const NOISE_WINDOW = 64;
const NOISE_BIAS = 2.8;
const POWER_SMOOTH = 0.7;
const EPS = 1e-12;

export type SpectralAlgorithm = 'spectral_subtraction' | 'wiener';

export interface SpectralOptions {
  algorithm: SpectralAlgorithm;
  /** 过减强度（谱减：1..2 常用；维纳：>0 的强度系数，内部钳到 ≥0.1）。 */
  strength: number;
  /** 增益下限（0..0.5）：越大保留越多底噪、越少音乐噪声。 */
  floor: number;
}

/** 可增长字节 / 浮点队列（避免每帧 slice 分配）。 */
class FloatQueue {
  private buf = new Float32Array(0);
  private head = 0;
  private tail = 0;

  get length(): number {
    return this.tail - this.head;
  }

  append(samples: Float32Array): void {
    const need = this.length + samples.length;
    if (this.tail + samples.length > this.buf.length) {
      if (this.head > 0) {
        this.buf.copyWithin(0, this.head, this.tail);
        this.tail -= this.head;
        this.head = 0;
      }
      if (this.tail + samples.length > this.buf.length) {
        const next = new Float32Array(Math.max(16384, this.buf.length * 2, this.tail + samples.length));
        next.set(this.buf.subarray(0, this.tail));
        this.buf = next;
      }
    }
    this.buf.set(samples, this.tail);
    this.tail += samples.length;
  }

  appendZeros(count: number): void {
    if (count <= 0) return;
    const zero = new Float32Array(count);
    this.append(zero);
  }

  /** 返回当前队首的 n 个样本的拷贝（n 由调用方保证 ≤ length）。 */
  peek(n: number): Float32Array {
    return this.buf.slice(this.head, this.head + n);
  }

  advance(n: number): void {
    this.head += n;
    if (this.head === this.tail) {
      this.head = 0;
      this.tail = 0;
    } else if (this.head > 65536 && this.head * 2 > this.buf.length) {
      this.buf.copyWithin(0, this.head, this.tail);
      this.tail -= this.head;
      this.head = 0;
    }
  }

  take(n: number): Float32Array {
    const out = this.buf.slice(this.head, this.head + n);
    this.advance(n);
    return out;
  }

  takeAll(): Float32Array {
    return this.take(this.length);
  }
}

function makeHann(): Float32Array {
  const w = new Float32Array(SPECTRAL_FRAME_SIZE);
  for (let i = 0; i < SPECTRAL_FRAME_SIZE; i += 1) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / SPECTRAL_FRAME_SIZE);
  return w;
}

/** 就地 radix-2 FFT（inverse=true 时用正号角频率并除以 N）。 */
export function fft(re: Float32Array, im: Float32Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; (j & bit) !== 0; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j += 1) {
        const a = i + j;
        const b = a + half;
        const vRe = re[b]! * wRe - im[b]! * wIm;
        const vIm = re[b]! * wIm + im[b]! * wRe;
        const uRe = re[a]!;
        const uIm = im[a]!;
        re[a] = uRe + vRe;
        im[a] = uIm + vIm;
        re[b] = uRe - vRe;
        im[b] = uIm - vIm;
        const nextWRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextWRe;
      }
    }
  }
  if (inverse) {
    const inv = 1 / n;
    for (let i = 0; i < n; i += 1) {
      re[i] = re[i]! * inv;
      im[i] = im[i]! * inv;
    }
  }
}

function clampGain(value: number, floor: number): number {
  if (!Number.isFinite(value)) return 1;
  if (value < floor) return floor;
  if (value > 1) return 1;
  return value;
}

export class SpectralDenoiser {
  private readonly algorithm: SpectralAlgorithm;
  private readonly strength: number;
  private readonly floor: number;
  private readonly hann = makeHann();

  private readonly queue = new FloatQueue();
  private readonly ready = new FloatQueue();
  private readonly acc = new Float32Array(SPECTRAL_FRAME_SIZE);
  private readonly wacc = new Float32Array(SPECTRAL_FRAME_SIZE);
  private readonly re = new Float32Array(SPECTRAL_FRAME_SIZE);
  private readonly im = new Float32Array(SPECTRAL_FRAME_SIZE);
  private readonly power = new Float32Array(HALF + 1);
  private readonly smoothPower = new Float32Array(HALF + 1);
  private smoothInit = false;
  private readonly noiseHist = new Float32Array((HALF + 1) * NOISE_WINDOW);
  private readonly noiseEst = new Float32Array(HALF + 1);
  private noiseHistPos = 0;
  private noiseHistFill = 0;
  private readonly gain = new Float32Array(HALF + 1);
  private readonly prevGain = new Float32Array(HALF + 1);
  private readonly prevGamma = new Float32Array(HALF + 1);

  private paddedPos = 0;
  private totalInput = 0;
  private zerosLeft = SPECTRAL_PAD;
  private closed = false;

  constructor(options: SpectralOptions) {
    this.algorithm = options.algorithm === 'spectral_subtraction' ? 'spectral_subtraction' : 'wiener';
    this.strength = Number.isFinite(options.strength) ? Math.max(0.1, options.strength) : 1.5;
    this.floor = Number.isFinite(options.floor) ? Math.min(0.5, Math.max(0, options.floor)) : 0.05;
    // 初始 384 个零（左填充）：保证第一帧出来时重叠相加权重从输入 0 起就完整
    this.queue.appendZeros(SPECTRAL_PAD);
  }

  /** 已处理（接收）的输入样本总数。 */
  get samplesProcessed(): number {
    return this.totalInput;
  }

  /** 流式处理一块 float32 样本（[-1,1]），返回与输入等长的去噪样本。 */
  process(samples: Float32Array): Float32Array {
    if (this.closed) throw new Error('spectral denoiser closed');
    if (samples.length === 0) return new Float32Array(0);
    this.totalInput += samples.length;
    this.queue.append(samples);
    this.drainFrames();
    return this.collect(samples.length);
  }

  /** 冲刷尾部（返回还没吐出的处理后样本；离线按 PAD 对齐后拼回原长度）。 */
  flush(): Float32Array {
    if (this.closed) return new Float32Array(0);
    this.closed = true;
    const target = SPECTRAL_PAD + this.totalInput;
    while (this.paddedPos < target) {
      if (this.queue.length < SPECTRAL_FRAME_SIZE) this.queue.appendZeros(SPECTRAL_FRAME_SIZE);
      if (!this.processFrame()) break;
    }
    return this.ready.takeAll();
  }

  /** 尾部尚未吐出的样本（flush 后调用无效；调试用）。 */
  get pendingOutput(): number {
    return this.ready.length;
  }

  private drainFrames(): void {
    while (this.queue.length >= SPECTRAL_FRAME_SIZE) {
      if (!this.processFrame()) break;
    }
  }

  private collect(count: number): Float32Array {
    const out = new Float32Array(count);
    let written = 0;
    if (this.zerosLeft > 0) {
      const z = Math.min(this.zerosLeft, count);
      this.zerosLeft -= z;
      written = z;
    }
    const remaining = count - written;
    if (remaining > 0) {
      const available = Math.min(remaining, this.ready.length);
      if (available > 0) {
        const part = this.ready.take(available);
        out.set(part, written);
        written += available;
      }
      // 稳态下不会短缺（延迟恒为 PAD）；异常时补零保持等长契约
    }
    return out;
  }

  /** 处理一帧（队首 FRAME_SIZE 样本），产出 HOP 个重叠相加结果，队首前进 HOP。 */
  private processFrame(): boolean {
    if (this.queue.length < SPECTRAL_FRAME_SIZE) return false;
    const frame = this.queue.peek(SPECTRAL_FRAME_SIZE);
    const { re, im, power, hann } = this;
    for (let i = 0; i < SPECTRAL_FRAME_SIZE; i += 1) {
      re[i] = frame[i]! * hann[i]!;
      im[i] = 0;
    }
    fft(re, im, false);
    const histPos = this.noiseHistPos;
    const histCount = this.noiseHistFill < NOISE_WINDOW ? this.noiseHistFill + 1 : NOISE_WINDOW;
    const smoothInit = this.smoothInit;
    for (let k = 0; k <= HALF; k += 1) {
      const raw = re[k]! * re[k]! + im[k]! * im[k]!;
      // 周期图功率方差大，先做时间平滑再进最小值统计（实测平滑后 64 帧最小值偏置约 2.8 倍）
      const p = smoothInit ? POWER_SMOOTH * this.smoothPower[k]! + (1 - POWER_SMOOTH) * raw : raw;
      this.smoothPower[k] = p;
      power[k] = p;
      this.noiseHist[k * NOISE_WINDOW + histPos] = p;
    }
    this.smoothInit = true;
    this.noiseHistPos = (histPos + 1) % NOISE_WINDOW;
    this.noiseHistFill = histCount;
    // 逐 bin 滑窗最小值 → 噪声功率估计（前 0.5s 窗内样本少，估计偏小、滤波温和，不会一上来切人声）
    for (let k = 0; k <= HALF; k += 1) {
      const base = k * NOISE_WINDOW;
      let minP = Infinity;
      for (let i = 0; i < histCount; i += 1) {
        const v = this.noiseHist[base + i]!;
        if (v < minP) minP = v;
      }
      this.noiseEst[k] = (Number.isFinite(minP) ? minP : 0) * NOISE_BIAS;
    }

    if (this.algorithm === 'spectral_subtraction') {
      const alpha = this.strength;
      for (let k = 0; k <= HALF; k += 1) {
        const p = power[k]!;
        const n = this.noiseEst[k]! + EPS;
        const ratio = (alpha * n) / (p + EPS);
        const raw = ratio >= 1 ? 0 : Math.sqrt(1 - ratio);
        // 时域平滑，少一点「音乐噪声」
        const smoothed = 0.5 * this.prevGain[k]! + 0.5 * raw;
        this.gain[k] = smoothed;
      }
    } else {
      const alpha = Math.max(0.1, this.strength);
      for (let k = 0; k <= HALF; k += 1) {
        const p = power[k]!;
        const n = this.noiseEst[k]! + EPS;
        const gamma = p / n;
        const prior = 0.98 * this.prevGain[k]! * this.prevGain[k]! * this.prevGamma[k]! + 0.02 * Math.max(gamma - 1, 0) * alpha;
        const g = prior / (1 + prior);
        this.gain[k] = g;
        this.prevGamma[k] = gamma;
      }
    }

    // 频域三抽头平滑 + 下限 / 上限
    const rawGain = this.gain.slice();
    for (let k = 0; k <= HALF; k += 1) {
      const left = rawGain[k - 1 > 0 ? k - 1 : 0]!;
      const right = rawGain[k + 1 <= HALF ? k + 1 : HALF]!;
      const g = clampGain((left + 2 * rawGain[k]! + right) / 4, this.floor);
      this.gain[k] = g;
      this.prevGain[k] = g;
    }

    // 应用对称增益（实数信号频谱共轭对称）
    for (let k = 0; k <= HALF; k += 1) {
      const g = this.gain[k]!;
      re[k] = re[k]! * g;
      im[k] = im[k]! * g;
      if (k > 0 && k < HALF) {
        const mirror = SPECTRAL_FRAME_SIZE - k;
        re[mirror] = re[mirror]! * g;
        im[mirror] = im[mirror]! * g;
      }
    }
    fft(re, im, true);

    const { acc, wacc } = this;
    for (let i = 0; i < SPECTRAL_FRAME_SIZE; i += 1) {
      const w = hann[i]!;
      acc[i] = acc[i]! + re[i]! * w;
      wacc[i] = wacc[i]! + w * w;
    }
    // 吐出一块 HOP（加窗归一化）
    const block = new Float32Array(SPECTRAL_HOP);
    for (let i = 0; i < SPECTRAL_HOP; i += 1) {
      const w = wacc[i]!;
      block[i] = w > 1e-6 ? acc[i]! / w : 0;
    }
    const realStart = this.paddedPos;
    const realEnd = this.paddedPos + SPECTRAL_HOP;
    const inputEnd = SPECTRAL_PAD + this.totalInput;
    if (realEnd > SPECTRAL_PAD && realStart < inputEnd && this.totalInput > 0) {
      const from = Math.max(0, SPECTRAL_PAD - realStart);
      const to = Math.min(SPECTRAL_HOP, inputEnd - realStart);
      if (to > from) this.ready.append(block.subarray(from, to));
    }
    // 移位 HOP
    acc.copyWithin(0, SPECTRAL_HOP);
    wacc.copyWithin(0, SPECTRAL_HOP);
    acc.fill(0, SPECTRAL_FRAME_SIZE - SPECTRAL_HOP);
    wacc.fill(0, SPECTRAL_FRAME_SIZE - SPECTRAL_HOP);
    this.queue.advance(SPECTRAL_HOP);
    this.paddedPos += SPECTRAL_HOP;
    return true;
  }
}

/** float32 [-1,1] → PCM16 s16le（与 pcm.ts 同口径）。 */
export function float32ToPcm16(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    let v = samples[i]!;
    if (!Number.isFinite(v)) v = 0;
    let s: number;
    if (v >= 1) s = 32767;
    else if (v <= -1) s = -32768;
    else s = Math.round(v * 32768);
    view.setInt16(i * 2, s, true);
  }
  return out;
}

/** PCM16 s16le → float32 [-1,1]（样本数 = 字节数 / 2；奇数字节尾丢弃）。 */
export function pcm16ToFloat32(pcm16: Uint8Array): Float32Array {
  const count = Math.floor(pcm16.length / 2);
  const out = new Float32Array(count);
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, count * 2);
  for (let i = 0; i < count; i += 1) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

/**
 * 离线一-shot 频谱降噪（输入/输出均为 PCM16，等长；按流式同一算法跑完后 flush 对齐）。
 */
export function spectralDenoisePcm16(pcm16: Uint8Array, options: SpectralOptions): Uint8Array {
  const samples = pcm16ToFloat32(pcm16);
  if (samples.length === 0) return new Uint8Array(0);
  const denoiser = new SpectralDenoiser(options);
  const streamed = denoiser.process(samples);
  const tail = denoiser.flush();
  const out = new Float32Array(samples.length);
  const withoutPad = streamed.subarray(Math.min(SPECTRAL_PAD, streamed.length));
  out.set(withoutPad, 0);
  out.set(tail.subarray(0, Math.max(0, samples.length - withoutPad.length)), withoutPad.length);
  return float32ToPcm16(out);
}
