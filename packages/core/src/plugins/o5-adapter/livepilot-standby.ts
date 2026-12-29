import type { SessionInitEvent } from '@cpmo/protocol';
import { cuaTrace } from '../cua/trace';
import { PreparedSession } from './prepared-session';
import type { O5WsClient } from './ws-client';
import type { WireLifecycleEvent } from './wire-dialect';

/** A single unused O5 connection. Never attach a mic, a command handler or a conversation to it. */
export class LivePilotStandby {
  readonly prepared: PreparedSession;
  readonly started = Date.now();
  readonly connecting: Promise<void>;
  created?: Extract<WireLifecycleEvent, { type: 'session.created' }>;
  private readonly timer: NodeJS.Timeout;

  constructor(ws: O5WsClient, readonly signature: string, readonly init: SessionInitEvent, readonly traceparent: string, retire: () => void) {
    const prepared = this.prepared = new PreparedSession(ws, undefined);
    this.timer = setTimeout(retire, 60_000);
    this.timer.unref();
    prepared.hold(ws.onLifecycle(event => {
      if (event.type === 'session.created') {
        this.created = event;
        cuaTrace('livepilot_standby_ready', `ms=${Date.now() - this.started}`);
      }
      // Do not occupy a queue position ahead of real sessions.
      if (event.type === 'session.queue' && event.phase !== 'done') retire();
    }));
    prepared.signal.addEventListener('abort', retire, { once: true });
    prepared.hold(() => prepared.signal.removeEventListener('abort', retire));
    cuaTrace('livepilot_standby_start');
    ws.send(init);
    this.connecting = ws.connect();
    void this.connecting.catch(retire);
  }

  take(): PreparedSession {
    clearTimeout(this.timer);
    this.prepared.detach();
    return this.prepared;
  }

  close(): void {
    clearTimeout(this.timer);
    this.prepared.close();
  }
}
