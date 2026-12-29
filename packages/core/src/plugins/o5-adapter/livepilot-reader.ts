import { INPUT_SAMPLE_RATE, OUTPUT_SAMPLE_RATE, type SessionInitEvent } from '@cpmo/protocol';
import { float32LEToPcm16 } from './pcm';
import type { O5WsClient } from './ws-client';

function normalized(text: string): string {
  return text.replace(/[〇零一二三四五六七八九]/gu, c => String(Math.max(0, '零一二三四五六七八九'.indexOf(c))))
    .replace(/(?<![\d十百千万])([1-9]?)十([1-9]?)(?![\d十百千万])/gu, (_, a, b) => `${a || 1}${b || 0}`)
    .replace(/(?<=\d)[.点](?=\d)/gu, '<decimal>').replace(/[\s，,。.!！?？、;；:：“”‘’]+/gu, '').toLowerCase();
}

/** A separate, bounded O5 reader. No microphone, desktop tools or shared live-session state. */
export function readLivePilotText(ws: O5WsClient, init: SessionInitEvent, text: string, signal: AbortSignal): Promise<Buffer | undefined> {
  return new Promise(resolve => {
    let units = 0;
    let caption = '';
    let size = 0;
    let finished = false;
    const audio: Buffer[] = [];
    const silence = Buffer.alloc(INPUT_SAMPLE_RATE * 4).toString('base64');
    const done = (pcm?: Buffer) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      ws.close();
      resolve(pcm);
    };
    const cancel = () => done();
    const timer = setTimeout(cancel, 16_000);
    if (signal.aborted || !normalized(text)) return cancel();
    signal.addEventListener('abort', cancel, { once: true });
    const tick = () => {
      if (++units > 20) return cancel();
      const id = `read_${units}`;
      ws.send({ type: 'input.append', input_id: id, input: { input_id: id, audio: silence } });
    };
    ws.onClose(cancel);
    ws.onLifecycle(event => {
      if (event.type === 'session.closed') return cancel();
      if (event.type !== 'session.created' || finished || units) return;
      ws.send({ type: 'input.standalone', text: `[朗读] ${text}` });
      tick();
    });
    ws.onEvent(event => {
      if (finished) return;
      if (event.type === 'response.unit.committed') tick();
      if (event.type === 'response.spoken.delta') {
        caption += event.text;
        const bytes = Buffer.from(event.audio ?? '', 'base64');
        size += bytes.length;
        if (size > 20 * OUTPUT_SAMPLE_RATE * 4 || caption.length > 512) return cancel();
        audio.push(bytes);
      }
      if (event.type === 'response.spoken.end' && event.reason === 'turn_eos') {
        const minimum = Math.max(0.2, 0.12 * (text.match(/[\u4e00-\u9fff]/gu)?.length ?? 0));
        if (normalized(caption) !== normalized(text) || size % 4 || size < minimum * OUTPUT_SAMPLE_RATE * 4) return cancel();
        const pcm = Buffer.from(float32LEToPcm16(Buffer.concat(audio)));
        done(pcm.some(value => value !== 0) ? pcm : undefined);
      }
    });
    ws.send(init);
    void ws.connect().then(() => { if (finished) ws.close(); }).catch(cancel);
  });
}
