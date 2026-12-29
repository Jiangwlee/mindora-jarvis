import { expect, it } from 'vitest';
import { LivePilotSpeech } from '../src/plugins/interaction-bridge/livepilot-speech';
import { UserSpeechGate } from '../src/plugins/interaction-bridge/user-speech';

it('measures soft breaks across and inside audio packets without repeating a reminder', () => {
  const gate = new UserSpeechGate();
  const voice = Buffer.alloc(640, 32);
  gate.observe(Buffer.concat([voice, Buffer.alloc(640 * 6)]), -45);
  expect(gate.resumedAfterMs).toBe(0);
  gate.observe(Buffer.concat([Buffer.alloc(640 * 4), voice, voice]), -45);
  expect(gate.resumedAfterMs).toBe(200);
  gate.observe(voice, -45);
  expect(gate.resumedAfterMs).toBe(0);
});

it('marks speech, a short pause and the tail across chunk boundaries without transcribing', () => {
  const speech = new LivePilotSpeech();
  const phases: string[] = [];
  const voice = Buffer.alloc(3200, 32);
  const samples = Buffer.concat([voice, Buffer.alloc(6400), voice, Buffer.alloc(22400)]);
  for (let i = 0; i < samples.length; i += 4096) speech.observe(samples.subarray(i, i + 4096), phase => phases.push(phase));
  expect(phases).toEqual(['start', 'resume', 'end']);
});

it('allows fresh O5 chat and suppresses stale speech and action acknowledgements', () => {
  const speech = new LivePilotSpeech();
  const started = (id: string) => speech.accept({ type: 'response.unit.started', unit_index: 0, input_id: id, tool_events: [] }, false);
  const talk = (text: string) => speech.accept({ type: 'response.spoken.delta', text }, false);
  speech.begin();
  speech.sent('old');
  speech.begin();
  speech.sent('current');
  started('old');
  expect(speech.stale).toBe(true);
  expect(talk('旧回复')).toBe(false);
  started('current');
  expect(speech.stale).toBe(false);
  expect(talk('你好')).toBe(true);
  expect(speech.accept({ type: 'response.tool_call.delta', tool_call_id: 'tool', args_delta: '{' }, false)).toBe(true);
  expect(talk('我来处理')).toBe(false);
});

function ongoingSpeech() {
  const speech = new LivePilotSpeech();
  const feed = (frames: number, quiet = false) => speech.observe(Buffer.alloc(1600 * frames, quiet ? 0 : 32), () => {});
  let index = 0;
  const noAction = () => {
    const id = `input-${++index}`;
    speech.sent(id);
    speech.accept({ type: 'response.unit.started', unit_index: index, input_id: id, tool_events: [] }, false);
    speech.accept({ type: 'response.non_spoken.end', unit_index: index, reason: 'no_action' }, false);
  };
  return { feed, noAction, speech };
}

it('prompts O5 at a soft break before the first tool and never while the user is quiet', () => {
  const { speech, feed, noAction } = ongoingSpeech();
  feed(36);
  noAction();
  noAction();
  expect(speech.firstReminder()).toBeUndefined();
  feed(5, true);
  expect(speech.firstReminder()).toBeUndefined();
  feed(1);
  expect(speech.firstReminder()).toEqual({ audioMs: 2100, paused: true });
  feed(14, true);
  expect(speech.firstReminder()).toBeUndefined();
});

it('limits first-step prompts even for uninterrupted speech with repeated no_action', () => {
  const { speech, feed, noAction } = ongoingSpeech();
  feed(59);
  expect(speech.firstReminder()).toBeUndefined();
  feed(1);
  // No downlink yet. A cold O5 must not delay the first prompt until speech ends.
  expect(speech.firstReminder()).toEqual({ audioMs: 3000, paused: false });
  noAction();
  noAction();
  feed(40);
  expect(speech.firstReminder()).toBeUndefined();
  feed(60);
  expect(speech.firstReminder()).toBeDefined();
  noAction();
  noAction();
  feed(100);
  expect(speech.firstReminder()).toBeUndefined();
});

it('suppresses initial reminders once O5 has begun a tool call or chat reply', () => {
  for (const chat of [false, true]) {
    const { speech, feed, noAction } = ongoingSpeech();
    feed(60);
    noAction();
    noAction();
    if (chat) speech.accept({ type: 'response.spoken.delta', text: '你好' }, false);
    else speech.accept({ type: 'response.tool_call.delta', tool_call_id: 'a', args_delta: '{' }, false);
    expect(speech.firstReminder()).toBeUndefined();
  }
});
