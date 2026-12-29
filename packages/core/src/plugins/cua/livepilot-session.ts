import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { OUTPUT_SAMPLE_RATE, type CuaAnswerMessage, type CuaEvent, type CuaOverlayEvent, type ExecRequestInput, type ToolDefinition } from '@cpmo/protocol';
import type { ExecHandle } from '../../services/executor';
import type { CuaLiveCallOutcome, CuaLiveSession, CuaLiveToolCall } from './runner';
import { CuaPlanStream, type CuaPlannerConfig } from './planner';
import { cuaTrace } from './trace';
import { LivePilotOverlay, shortcutCaps } from './livepilot-overlay';
import delegate from './livepilot/delegate.json';
export { default as livePilotSilenceNote } from './livepilot/silence_note.json';

export const livePilotTools: ToolDefinition[] = [{ ...delegate, type: 'function' }];
export function livePilotPrompt(): string {
  return readFileSync(path.join(__dirname, 'livepilot/o5_task_livepilot.md'), 'utf8').trim();
}

type Params = Record<string, unknown>;
type Interrupt = 'user' | 'cancel';
interface Options {
  readAloud?(text: string, signal: AbortSignal): Promise<Buffer | undefined>;
  playReadout?(pcm: Buffer): void;
  stopReadout?(): void;
  config: CuaPlannerConfig;
  historyPath?: string;
  settings: {
    speculative?: boolean; dryRun: boolean; screenshot: string; screenshotMaxWidth: number; historyTurns: number;
    maxSteps: number; maxRounds: number; confirmRisky: boolean; prewarmEnabled: boolean; prewarmIntervalSec: number;
  };
  emit(event: CuaEvent): void;
  overlay(event: CuaOverlayEvent): void;
  feedback?(text: string): void;
  signal?: AbortSignal;
  helper(method: string, params: Params, dry: boolean): Promise<Params>;
  shell(request: ExecRequestInput): ExecHandle | undefined;
  dispose(): void;
  fetchImpl?: typeof fetch;
}
type RequestPacket = { kind: 'request'; seq: number; method: string; params: Params };
type Packet = { entry?: number } & (
  | RequestPacket
  | { kind: 'ready' | 'end' | 'cancel_hands' }
  | { kind: 'ack'; id: string; result: Params }
  | { kind: 'abort'; seq: number }
  | { kind: 'event'; event: CuaEvent }
  | { kind: 'hint'; message: string }
  | { kind: 'first_reminder'; message: string; speechId: number; audioMs: number; paused: boolean }
  | { kind: 'open_receipt'; speechId: number; app: string }
  | { kind: 'queue_state'; pending: boolean }
  | { kind: 'speech_state'; mode: string; message: string }
  | { kind: 'trace'; timing: Params; name: string }
  | { kind: 'target'; rect: number[] }
  | { kind: 'finish'; spoken?: string; prompt?: string; questionId?: string; options?: string[]; status: string; message: string; pending: boolean }
);

function outcome(result: Params): CuaLiveCallOutcome {
  return { ok: result.ok === true, text: JSON.stringify({ ...result, silent: true, say: '' }), label: 'delegate_task' };
}

/** Exactly one worker per interaction. Model credentials stay in Node, the worker never owns TCC. */
export class LivePilotSession implements CuaLiveSession {
  readonly commandId = `livepilot-${randomUUID()}`;
  private readonly worker: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, (outcome: CuaLiveCallOutcome) => void>();
  private readonly abort = new Map<number, () => void>();
  private closed = false;
  private active = false;
  private queued = false;
  get busy(): boolean { return this.active || this.queued || this.pending.size > 0; }
  chatMuted = false;
  private reader?: AbortController;
  private readoutUntil = 0;
  private queuedReadout = '';
  private speechUpdate = '';
  private speaking = false;
  private speechId = 0;
  private readonly visuals: LivePilotOverlay;
  private readonly dry: boolean;
  private readonly onAbort = () => this.close();

  constructor(private readonly options: Options) {
    this.visuals = new LivePilotOverlay(event => options.overlay(event));
    const { dryRun, screenshot, screenshotMaxWidth, historyTurns, maxRounds, maxSteps, confirmRisky, prewarmEnabled, prewarmIntervalSec } = options.settings;
    this.dry = dryRun || process.env.CUA_DRY_RUN === '1';
    const uvPython = path.join(homedir(), '.local/bin/python3.12');
    const python = process.env.CPM_LIVEPILOT_PYTHON || process.env.CPM_CALCULATE_PYTHON || (existsSync(uvPython) ? uvPython : 'python3');
    this.worker = spawn(python, ['-E', '-s', '-B', '-u', '-m', 'livepilot.worker'], {
      cwd: __dirname, env: { PATH: process.env.PATH, LANG: 'en_US.UTF-8' }, stdio: 'pipe',
    });
    const fail = () => {
      if (this.closed) return;
      options.emit({ type: 'cua.event', kind: 'error', route: 'livepilot', message: 'LivePilot 执行进程中断，请检查 Python 3.11+ 和随包资源。', ts: Date.now() });
      this.close();
    };
    this.worker.on('error', fail).on('exit', fail);
    this.worker.stdin.on('error', fail);
    this.worker.stderr.resume();
    createInterface({ input: this.worker.stdout }).on('line', (line) => {
      if (this.closed) return;
      try { this.receive(JSON.parse(line) as Packet); } catch { fail(); }
    });
    // Never serialize the complete settings object. It contains the planner API key.
    this.send({ kind: 'init', settings: { dryRun: this.dry, historyPath: this.dry ? undefined : options.historyPath, screenshot, screenshotMaxWidth, historyTurns,
      maxRounds, maxSteps, confirmRisky, speculative: options.settings.speculative === true, prewarmInterval: prewarmEnabled ? prewarmIntervalSec : 0 } });
    options.signal?.addEventListener('abort', this.onAbort, { once: true });
    if (options.signal?.aborted) queueMicrotask(this.onAbort);
  }

  private send(msg: Params): void {
    if (!this.closed && this.worker.stdin.writable) this.worker.stdin.write(`${JSON.stringify(msg)}\n`);
  }
  private stopReader(): void {
    this.queuedReadout = '';
    if (this.reader) {
      this.reader.abort();
      delete this.reader;
      if (Date.now() < this.readoutUntil) this.options.stopReadout?.();
      this.readoutUntil = 0;
    }
  }
  private async read(text: string): Promise<void> {
    this.stopReader();
    if (!text || this.closed || this.dry || !this.options.readAloud) return;
    if (this.speaking) { this.queuedReadout = text; return; }
    const controller = this.reader = new AbortController();
    const current = async () => !controller.signal.aborted &&
      (await this.options.helper('sys.status', {}, this.dry)).locked === false &&
      !controller.signal.aborted && !this.closed && !this.speaking;
    try {
      if (!await current()) return;
      const audio = await this.options.readAloud(text, controller.signal);
      if (audio && await current()) {
        this.readoutUntil = Date.now() + audio.length * 1000 / (2 * OUTPUT_SAMPLE_RATE) + 350;
        this.options.playReadout?.(audio);
      }
    } catch { cuaTrace('livepilot_reader_unavailable'); }
  }
  answer({ questionId, reply }: CuaAnswerMessage): void {
    this.stopReader();
    this.send({ kind: 'answer', questionId, reply });
  }
  speechStart(): void {
    this.stopReader();
    this.speaking = true;
    this.speechId++;
    cuaTrace('livepilot_speech_start');
    this.send({ kind: 'speech', speechId: this.speechId });
  }
  firstReminder(audioMs: number, paused: boolean): void {
    if (this.options.settings.speculative && this.speaking && !this.busy) {
      this.send({ kind: 'first_reminder', audioMs, paused, speechId: this.speechId });
    }
  }
  speechEnd(): void {
    this.speaking = false;
    cuaTrace('livepilot_speech_end');
    this.send({ kind: 'speech_end' });
    if (this.speechUpdate) this.options.feedback?.(this.speechUpdate);
    this.speechUpdate = '';
    if (this.queuedReadout) void this.read(this.queuedReadout);
  }
  clauseBreak(): void { if (this.options.settings.speculative) this.send({ kind: 'clause_break' }); }
  typedInput(text: string): void { this.stopReader(); this.send({ kind: 'typed', text }); }
  interrupt(reason: Interrupt): void {
    this.stopReader();
    if (this.closed || (!this.active && reason !== 'cancel')) return;
    this.visuals.clear();
    this.cancelHands();
    this.send({ kind: 'interrupt', reason });
    if (reason === 'user') this.options.emit({ type: 'cua.event', kind: 'ask', route: 'livepilot', message: '已暂停，准备好后说「继续」。', ts: Date.now() });
  }

  async callTool(call: CuaLiveToolCall): Promise<CuaLiveCallOutcome> {
    if (this.closed || call.invalid || call.name !== 'delegate_task' || !call.id || this.pending.has(call.id)) {
      return outcome({ ok: false, error: this.closed ? 'session_closed' : 'invalid_delegate' });
    }
    this.stopReader();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.options.emit({ type: 'cua.event', kind: 'error', route: 'livepilot', message: 'LivePilot 委派超时，已停止执行。', ts: Date.now() });
        this.close();
      }, 10_000);
      this.pending.set(call.id, result => { clearTimeout(timer); resolve(result); });
      this.send({ kind: 'delegate', id: call.id, args: call.args });
    });
  }

  private receive(p: Packet): void {
    const commandId = `${this.commandId}-${p.entry}`;
    const emit = (event: Pick<CuaEvent, 'kind'> & Partial<CuaEvent>) => this.options.emit({ ...event, type: 'cua.event', route: 'livepilot', commandId, ts: Date.now() });
    switch (p.kind) {
      case 'ack':
        if (Array.isArray(p.result.queue)) this.queued = p.result.queue.length > 0;
        cuaTrace('livepilot_ack', `status=${p.result.status}`);
        this.pending.get(p.id)?.(outcome(p.result));
        this.pending.delete(p.id);
        break;
      case 'request': {
        const seq = p.seq;
        void this.request(p).then(result => this.send({ kind: 'reply', seq, result }), (error: unknown) => {
          const reason = error instanceof Error ? error.message.split(':')[0] : 'failed';
          // No raw HTTP errors, AX data or model content in errors returned to the front.
          const code = p.method === 'plan' ? (reason === 'fetch failed' ? 'connection_failed' : 'planner_failed') : reason;
          this.send({ kind: 'reply', seq, error: /^[a-z_]+$/.test(code ?? '') ? code : 'request_failed' });
        }).finally(() => this.abort.delete(seq));
        break;
      }
      case 'abort': this.abort.get(p.seq)?.(); break;
      case 'trace': cuaTrace(`livepilot_${p.name}`, `${p.entry === undefined ? '' : `entry=${p.entry} `}${JSON.stringify(p.timing)}`); break;
      case 'event':
        emit(p.event);
        break;
      case 'queue_state': this.queued = p.pending; break;
      case 'speech_state': {
        this.chatMuted = p.mode === 'quiet' || p.mode === 'ask_only';
        if (this.chatMuted) this.stopReader();
        const update = `[情境] ${JSON.stringify({ event: 'speech_state', silent: true, rule: p.message })}`;
        if (this.speaking) this.speechUpdate = update;
        else this.options.feedback?.(update);
        break;
      }
      case 'open_receipt':
        if (this.speaking && p.speechId === this.speechId && !this.pending.size) {
          this.options.feedback?.(`[情境] 已核实打开 ${p.app}。不要重复打开。用户还在说话，听全下一步就立即委派。算式和输入内容必须听全，不口播。`);
        }
        break;
      case 'first_reminder':
        if (this.speaking && p.speechId === this.speechId && !this.busy) {
          cuaTrace('livepilot_first_reminder', `audio_ms=${p.audioMs} pause=${p.paused}`);
          this.options.feedback?.(`[情境] ${p.message}`);
        }
        break;
      case 'hint': cuaTrace('livepilot_hint'); this.options.feedback?.(`[情境] ${p.message}`); break;
      case 'target': this.visuals.target(p.rect); break;
      case 'cancel_hands': this.cancelHands(); break;
      case 'end': this.end(); break;
      case 'finish': {
        this.queued = p.pending || p.status === 'need_input';
        const message = p.message || (p.status === 'cancelled' ? '已取消' : '');
        if (p.status === 'need_input') {
          emit({ kind: 'ask', message, questionId: p.questionId, options: p.options });
        } else {
          if (message && p.status === 'done') emit({ kind: 'say', text: this.dry ? `演练 · ${message}` : message });
          emit({ kind: 'done', ok: p.status === 'done', message: this.dry ? `演练 · ${message}` : message });
        }
        if (p.spoken) void this.read(p.spoken);
        // The UI already has the full receipt. Never feed screen text, poems or repeated queue snapshots to O5.
        if (p.status === 'need_input' || p.status === 'failed' || (p.status === 'done' && !p.pending && !this.speaking)) {
          const question = p.status === 'need_input' ? { question: p.prompt, options: p.options } : {};
          this.options.feedback?.(`[情境] ${JSON.stringify({ id: p.entry, status: p.status, ...question })}`);
        }
        break;
      }
    }
  }

  private async request({ method, params, seq }: RequestPacket): Promise<Params> {
    const { config, helper } = this.options;
    if (method.startsWith('act.')) cuaTrace('livepilot_dispatch', method);
    if (method === 'plan') {
      if (!config.apiKey) throw new Error('missing_key');
      const planner = params.max_tokens === 1 ? { ...config, hedgeMs: 0 } : config;
      const stream = new CuaPlanStream(planner, { command: '' }, this.options.fetchImpl, {
        temperature: 0, ...config.extraBody, ...params, model: config.model, stream: true, tool_choice: 'auto',
      });
      this.abort.set(seq, () => stream.abort());
      for await (const call of stream) {
        this.send({ kind: 'reply', seq, block: { name: call.name, input: call.args, id: call.id, error: call.invalid } });
      }
      if (stream.error) throw stream.error;
      return { text: stream.text };
    }
    if (method === 'hands.begin') {
      this.active = true;
      this.visuals.begin();
    }
    if (method === 'shell') {
      if (this.dry || !this.active) throw new Error('disabled');
      const [cmd, ...args] = params.argv as string[];
      if (!cmd || !/^(ls|pwd|head|tail|cat|wc|grep|du|df|mdls|mdfind|sw_vers|uname)$/.test(cmd)) throw new Error('refused');
      const handle = this.options.shell({ driver: 'local', taskId: this.commandId, cmd, args,
        ...(typeof params.cwd === 'string' && params.cwd ? { cwd: params.cwd } : {}),
        timeoutMs: Math.min(120, Math.max(1, Number(params.timeout) || 20)) * 1000 });
      if (!handle) throw new Error('executor_unavailable');
      this.abort.set(seq, () => handle.cancel());
      const result = await handle.done;
      if (!result.ok) throw new Error('executor_failed');
      return { output: `exit 0\n${result.stdout.slice(0, 13000)}` };
    }
    if (method.startsWith('show.')) {
      const target = params.target ? await helper('see.target', { target: params.target }, this.dry) : {};
      if (!this.closed) this.effect(method.slice(5), params, Array.isArray(params.at) ? params.at.map(Number) : undefined, target.frame as number[]);
      return { ok: true };
    }
    if (method.startsWith('act.') || method.startsWith('ui.')) {
      if (!this.active) throw new Error('cancelled');
      this.abort.set(seq, () => this.cancelHands());
      this.visuals.action(method, params);
    }
    const result = await helper(method, params, this.dry);
    if (!this.closed) this.visuals.observe(method, result);
    if (method === 'see.screenshot' && typeof result.jpeg_b64 === 'string') {
      const { default: sharp } = await import('sharp');
      const [w, h] = result.pixels as [number, number];
      const graySize = [Math.max(1, Math.floor(w / 3)), Math.max(1, Math.floor(h / 3))] as const;
      const gray = await sharp(Buffer.from(result.jpeg_b64, 'base64')).resize(...graySize).greyscale().raw().toBuffer();
      return { ...result, graySize, gray: gray.toString('base64') };
    }
    return result;
  }

  private effect(op: string, params: Params, point?: number[], rect?: number[]): void {
    const { overlay } = this.options;
    const ts = Date.now();
    const id = String(params.key || 'livepilot').slice(0, 64);
    const ttlMs = Math.max(0, Math.min(30_000, (Number(params.ttl) || 1.5) * 1000));
    if (op === 'clear') return overlay({ type: 'cua.overlay', kind: 'clear', ts });
    if (op === 'keycap') return this.visuals.keycap(shortcutCaps(params.combo), point);
    const [x, y, w, h] = rect ?? point ?? [];
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
      if (w && h) return overlay({ type: 'cua.overlay', kind: 'ring', id, x, y, w, h, label: String(params.label ?? '').slice(0, 120), ttlMs, ts });
      overlay({ type: 'cua.overlay', kind: 'cursor', mode: op.includes('click') || op === 'ripple' ? 'click' : 'move', x, y, ts });
    }
    const text = String(params.text || params.combo || params.name || '');
    if (text) overlay({ type: 'cua.overlay', kind: 'hint', id, x: Number.isFinite(x) ? x! : 60, y: Number.isFinite(y) ? y! : 90, text: text.slice(0, 240), ttlMs, ts });
  }

  private cancelHands(): void {
    if (this.active) void this.options.helper('hands.cancel', {}, this.dry).catch(() => {});
  }
  private end(): void {
    if (!this.active) return;
    this.active = false;
    void this.options.helper('hands.end', {}, this.dry).catch(() => {});
    this.visuals.end();
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopReader();
    this.options.signal?.removeEventListener('abort', this.onAbort);
    for (const cancel of this.abort.values()) cancel();
    this.cancelHands();
    this.end();
    this.visuals.clear();
    this.worker.stdin.end();
    this.worker.kill();
    for (const resolve of this.pending.values()) resolve(outcome({ ok: false, error: 'session_closed' }));
    this.pending.clear();
    this.options.dispose();
  }
}
