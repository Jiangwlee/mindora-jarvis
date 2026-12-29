import { INPUT_SAMPLE_RATE, PCM16_BYTES_PER_SAMPLE, type O5ServerEvent } from '@cpmo/protocol';
import { pcm16RmsDb } from '../o5-adapter/pcm';

const FRAME_BYTES = INPUT_SAMPLE_RATE * PCM16_BYTES_PER_SAMPLE / 20;
const ACK = /^(?:好(?:的)?[，。！!]?我(?:这就|来|帮你)|我这就|我来|稍等|已完成|操作完成|(?:好[的啊]?|行|收到|没问题)[，。！!]*$)/;

/** Local energy and response ownership only. O5 alone determines the user's words. */
export class LivePilotSpeech {
  private remainder = Buffer.alloc(0);
  private voiced = 0;
  private pause = 0;
  private epoch = 0;
  private responseEpoch: number | undefined;
  private readonly epochs = new Map<string, number>();
  private delegated = false;
  private chat = false;
  private speaking = false;
  private frames = 0;
  private noAction = 0;
  private firstHints = 0;
  private nextHint = 0;
  private lastBreak = 0;
  private replied = false;

  observe(pcm: Buffer, notify: (phase: 'start' | 'resume' | 'end') => void): void {
    const data = this.remainder.length ? Buffer.concat([this.remainder, pcm]) : pcm;
    let offset = 0;
    for (; offset + FRAME_BYTES <= data.length; offset += FRAME_BYTES) {
      if (this.speaking) this.frames++;
      if (pcm16RmsDb(data.subarray(offset, offset + FRAME_BYTES)) > -38) {
        if (this.speaking && this.pause >= 4) {
          this.lastBreak = this.frames;
          notify('resume');
        }
        this.pause = 0;
        if (!this.speaking && ++this.voiced >= 2) {
          this.speaking = true;
          this.begin();
          notify('start');
        }
      } else if (!this.speaking) {
        this.voiced = 0;
      } else if (++this.pause >= 14) {
        this.speaking = false;
        this.pause = this.voiced = 0;
        notify('end');
      }
    }
    this.remainder = Buffer.from(data.subarray(offset));
  }

  begin(): void {
    this.epoch++;
    this.frames = 2;
    this.noAction = this.firstHints = this.lastBreak = 0;
    this.nextHint = 36;
    this.replied = false;
    this.chat = this.delegated = false;
  }

  /** A pause is only a scheduling signal. Ask O5 to decide whether there is a
   * complete first step. Never infer words, inject silence or close the turn. */
  firstReminder(): { audioMs: number; paused: boolean } | undefined {
    if (!this.speaking || this.pause || this.delegated || this.replied || this.firstHints >= 2 ||
        (this.firstHints > 0 && this.noAction < 2) || this.frames < this.nextHint) return;
    const paused = this.lastBreak >= this.nextHint && this.frames - this.lastBreak < 10;
    // First hint follows captured audio, even while O5 is preparing. Retry once only after
    // another pair of no_action decisions, at least 3.5 s of captured audio later.
    if (!paused && this.frames < this.nextHint + 24) return;
    this.firstHints++;
    this.nextHint = this.frames + 70;
    this.noAction = 0;
    return { audioMs: this.frames * 50, paused };
  }

  sent(id: string): void {
    this.epochs.set(id, this.epoch);
    if (this.epochs.size > 128) this.epochs.delete(this.epochs.keys().next().value!);
  }

  // Unlike a silent pause, a new utterance supersedes an old model response. Never
  // bind delayed answers, replacements or repeated actions to the next request.
  get stale(): boolean { return this.responseEpoch !== undefined && this.responseEpoch < this.epoch; }

  resetTransport(): void {
    this.epochs.clear();
    this.responseEpoch = undefined;
    this.noAction = 0;
    this.chat = false;
  }

  accept(event: O5ServerEvent, busy: boolean): boolean {
    switch (event.type) {
      case 'response.unit.started':
        this.responseEpoch = event.input_id ? this.epochs.get(event.input_id) ?? 0 : this.epoch;
        if (event.input_id) this.epochs.delete(event.input_id);
        break;
      case 'response.non_spoken.end':
        if (this.speaking && this.responseEpoch === this.epoch) {
          this.noAction = event.reason === 'no_action' ? this.noAction + 1 : 0;
        }
        break;
      case 'response.tool_call.begin':
      case 'response.tool_call.delta':
      case 'response.tool_call.done':
        if (!this.stale) this.delegated = true;
        break;
      case 'response.spoken.delta': {
        if (!this.epoch || this.stale || this.delegated || busy) return false;
        if (!this.chat) {
          const text = event.text.trim();
          if (!text) return false;
          if (ACK.test(text)) {
            this.delegated = true;
            return false;
          }
          this.replied = true;
          this.chat = true;
        }
        break;
      }
      case 'response.spoken.end':
        if (this.stale) return false;
        if (event.reason === 'turn_eos' || event.reason === 'listen') this.chat = false;
        break;
    }
    return true;
  }
}
