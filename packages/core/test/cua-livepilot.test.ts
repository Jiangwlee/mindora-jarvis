import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CuaEvent, CuaOverlayEvent } from '@cpmo/protocol';
import { LivePilotSession } from '../src/plugins/cua/livepilot-session';

const sessions: LivePilotSession[] = [];
afterEach(() => { for (const session of sessions.splice(0)) session.close(); });

type Step = Record<string, unknown>;
function harness(script: Step[], overrides: Partial<ConstructorParameters<typeof LivePilotSession>[0]> = {}) {
  const events: CuaEvent[] = [];
  const calls: string[] = [];
  const plans: string[] = [];
  const feedback: string[] = [];
  let next = 1;
  const session = new LivePilotSession({
    config: { endpoint: 'http://invalid.local', apiKey: 'stub', model: 'test', extraBody: {}, timeoutMs: 2000, systemPrompt: '' },
    settings: { dryRun: true, screenshot: 'off', screenshotMaxWidth: 800, historyTurns: 4, maxRounds: 5,
      maxSteps: 12, confirmRisky: true, prewarmEnabled: false, prewarmIntervalSec: 0 },
    emit: event => events.push(event), feedback: text => feedback.push(text), overlay() {}, dispose() {},
    shell: () => { throw Error('must not run shell'); },
    helper: async (method, _, dry) => {
      if (!dry) throw Error('unexpected desktop effect');
      calls.push(method);
      if (method === 'sys.status') return { ax: true, screen: true, locked: false, hands: true };
      if (method === 'see.frontmost') return { app: 'Finder', pid: 123, window: { win: 1, frame: [0, 0, 1440, 900] } };
      if (method === 'see.ax_elements') return { windows: [{ nodes: [{ el: 'el_123', role: 'AXButton', title: '测试按钮', frame: [10, 10, 70, 30] }] }] };
      return { ok: true };
    },
    fetchImpl: async (_url, init) => {
      plans.push(String(init?.body));
      const input = script.shift() ?? { op: 'ask', say: 'unexpected plan' };
      const chunk = (fn: Step) => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: fn }] } }] })}\n\n`;
      // A separate name delta must not turn into an empty act before its arguments arrive.
      return new Response(chunk({ name: 'act', arguments: '' }) + chunk({ arguments: JSON.stringify(input) }) + 'data: [DONE]\n\n');
    },
    ...overrides,
  });
  sessions.push(session);
  async function command(cmd: string, task = '', id?: number, callId = String(next++)) {
    const args = { cmd, task, id };
    return JSON.parse((await session.callTool({ name: 'delegate_task', id: callId, args, rawArgs: JSON.stringify(args) })).text);
  }
  return { session, calls, events, plans, feedback, command };
}

describe('LivePilot worker with fake desktop and streaming model', () => {
  it('uses an in-turn hint to request a decision without submitting any desktop work', async () => {
    const h = harness([], {
      settings: { dryRun: true, speculative: true, screenshot: 'off', screenshotMaxWidth: 800,
        historyTurns: 0, maxRounds: 3, maxSteps: 5, confirmRisky: true, prewarmEnabled: false, prewarmIntervalSec: 0 },
    });
    h.session.speechStart();
    h.session.firstReminder(3000, false);
    await vi.waitFor(() => expect(h.feedback).toHaveLength(1));
    expect(h.feedback[0]).toContain('delegate_task');
    expect(h.feedback[0]).not.toContain('计算器');
    expect(h.plans).toEqual([]);
    expect(h.calls).toEqual([]);
    h.session.speechEnd();
    h.session.firstReminder(7000, true);
    await h.command('pause');
    expect(h.feedback).toHaveLength(1);
  });
  it('keeps warming through an exact launch, without hedging or blocking a second delegate', async () => {
    const requests: number[] = [];
    let warm: AbortSignal | null | undefined;
    const h = harness([], {
      config: { endpoint: 'http://invalid.local', apiKey: 'stub', model: 'test', extraBody: {}, timeoutMs: 3000, hedgeMs: 20, systemPrompt: '' },
      settings: { dryRun: false, screenshot: 'off', screenshotMaxWidth: 800, historyTurns: 0, maxRounds: 2,
        maxSteps: 4, confirmRisky: true, prewarmEnabled: true, prewarmIntervalSec: 60 },
      helper: async method => {
        if (method === 'act.open') return { ok: true, pid: 42, bundle: 'test.app' };
        if (method === 'see.frontmost') return { pid: 42, bundle: 'test.app', window: { win: 1 } };
        return { ok: true };
      },
      fetchImpl: async (_url, init) => {
        const { max_tokens } = JSON.parse(String(init?.body));
        requests.push(max_tokens);
        if (max_tokens === 1) return new Promise<Response>((_, reject) => {
          warm = init?.signal;
          warm?.addEventListener('abort', () => reject(Error('aborted')));
        });
        const delta = { tool_calls: [{ index: 0, function: { name: 'act', arguments: '{"op":"done"}' } }] };
        return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      },
    });
    h.session.speechStart();
    const ack = await h.command('new', '打开日历');
    expect(ack).toMatchObject({ status: 'queued', silent: true, say: '' });
    expect(Object.keys(ack.queue[0]).sort()).toEqual(['id', 'status', 'text']);
    await vi.waitFor(() => expect(h.events.at(-1)?.kind).toBe('done'));
    expect(h.feedback).toEqual([]);
    expect(warm?.aborted).toBe(false);
    expect(requests).toEqual([1]);
    await h.command('new', '核对当前窗口');
    await vi.waitFor(() => expect(h.events.filter(e => e.kind === 'done')).toHaveLength(2));
    expect(h.feedback).toEqual([]);
    expect(warm?.aborted).toBe(true);
    expect(requests).toEqual([1, 768]);
  });
  it('acknowledges immediately, runs the real planner, re-observes AX and reports a result', async () => {
    const overlays: CuaOverlayEvent[] = [];
    const h = harness([{ op: 'axpress', id: 1 }, { op: 'done', say: '已核对' }], { overlay: e => overlays.push(e) });
    const ack = await h.command('new', '通过测试按钮查看结果');
    expect(ack.status).toBe('queued');
    expect(h.events.some(e => e.kind === 'done')).toBe(false);
    await vi.waitFor(() => expect(h.feedback).toHaveLength(1), { timeout: 3000 });
    expect(h.calls.filter(m => m === 'act.press')).toHaveLength(1);
    expect(h.events.filter(e => e.kind === 'action').map(e => [e.step, e.action, e.status])).toEqual([
      [1, 'axpress', 'running'], [1, 'axpress', 'done'],
    ]);
    expect(overlays).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'ring', tone: 'window', w: 1440, h: 900 }),
      expect.objectContaining({ kind: 'ring', tone: 'control', w: 70, h: 30 }),
      expect.objectContaining({ kind: 'cursor', mode: 'click', x: 45, y: 25 }),
    ]));
    expect(JSON.stringify(overlays)).not.toContain('测试按钮');
    expect(h.calls.filter(m => m === 'see.ax_elements').length).toBeGreaterThanOrEqual(2);
    expect(h.calls).not.toContain('see.screenshot');
    expect(h.plans[0]).toContain('测试按钮');
    expect(JSON.parse(h.plans[0]!).tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(['act', 'ops_group']);
    expect(h.events.at(-1)).toMatchObject({ kind: 'done', ok: true, route: 'livepilot' });
    expect(h.feedback[0]).not.toContain('已核对');
    expect(h.feedback[0]).toContain('done');
  });
  it('edits, reorders, skips, de-duplicates and replaces without unpausing', async () => {
    const h = harness([{ op: 'done' }]);
    expect((await h.command('new', '打开')).ok).toBe(false);
    await h.command('pause');
    await h.command('new', '甲');
    const { queue } = await h.command('new', '乙');
    const id = queue[1].id;
    expect((await h.command('new', '乙')).status).toBe('duplicate');
    await h.command('edit', '丙', id);
    expect((await h.command('front', '', id)).queue[0].text).toBe('丙');
    await h.command('skip');
    expect((await h.command('drop', '', queue[0].id)).queue).toHaveLength(0);
    await h.command('new', '丁');
    expect((await h.command('replace', '戊')).queue).toHaveLength(1);
    expect(h.plans).toHaveLength(0);
    await h.command('resume');
    await vi.waitFor(() => expect(h.plans).toHaveLength(1));
    expect(h.plans[0]).toContain('戊');
    await h.command('stop');
  });
  it('holds later tasks on ask and passes the answer to the same entry', async () => {
    const h = harness([{ op: 'ask', say: '选哪个？', options: ['左边', '右边'] }, { op: 'done', say: '左侧窗口' }, { op: 'done' }]);
    await h.command('new', '核对窗口');
    await h.command('new', '下一步');
    await vi.waitFor(() => expect(h.events.at(-1)?.kind).toBe('ask'));
    expect(h.plans).toHaveLength(1);
    expect(h.events.at(-1)).toMatchObject({ message: '选哪个？', options: ['左边', '右边'] });
    expect((await h.command('answer', '左边')).status).toBe('stale_question');
    h.session.speechStart();
    expect((await h.command('new', '第一个')).status).toBe('task_answered');
    await vi.waitFor(() => expect(h.events.filter(e => e.kind === 'done')).toHaveLength(2));
    expect(h.feedback).toHaveLength(1);
    expect(h.feedback[0]).toContain('选哪个？');
    expect(h.plans[1]).toContain('用户回答后台问题：左边');
    expect(h.plans[2]).toContain('左侧窗口');
  });
  it('binds buttons and free text to one question, not the next ask on the same entry', async () => {
    const h = harness([{ op: 'ask', say: '选哪一个？', options: ['左边', '左边', '右边', '取消'] },
      { op: 'ask', say: '下一步呢？' }, { op: 'done' }, { op: 'done' }]);
    await h.command('new', '核对窗口');
    await vi.waitFor(() => expect(h.events.at(-1)?.questionId).toBeTruthy());
    const first = h.events.at(-1)!;
    expect(first.options).toEqual(['左边', '右边']);
    h.session.speechStart();
    expect((await h.command('new', '打开访达')).status).toBe('queued');
    const button = { type: 'cua.answer', questionId: first.questionId!, reply: { kind: 'option', index: 1 } } as const;
    h.session.answer(button);
    h.session.answer(button);
    await vi.waitFor(() => expect(h.events.at(-1)?.message).toBe('下一步呢？'));
    const second = h.events.at(-1)!;
    expect(second.questionId).not.toBe(first.questionId);
    expect(second.commandId).toBe(first.commandId);
    expect(h.plans[1]).toContain('用户回答后台问题：右边');
    expect(h.plans[1]).not.toContain('用户回答后台问题：打开访达');
    h.session.answer(button);
    h.session.answer({ type: 'cua.answer', questionId: second.questionId!, reply: { kind: 'text', text: '找蓝色标签' } });
    await vi.waitFor(() => expect(h.plans).toHaveLength(4));
    expect(h.plans[2]).toContain('用户回答后台问题：找蓝色标签');
    expect(h.plans[3]).toContain('打开访达');
    expect(h.feedback.join('')).not.toContain('找蓝色标签');
    expect(h.feedback.filter(f => f.includes('task_answered'))).toHaveLength(2);
  });
  it('rejects invalid indexes, then cancels the held queue without executing its tail', async () => {
    const h = harness([{ op: 'ask', say: '哪个？', options: ['重试'] }, { op: 'key', combo: 'enter' }]);
    await h.command('new', '核对窗口');
    await h.command('new', '向下滚动');
    await vi.waitFor(() => expect(h.events.at(-1)?.kind).toBe('ask'));
    const questionId = h.events.at(-1)!.questionId!;
    h.session.answer({ type: 'cua.answer', questionId, reply: { kind: 'option', index: 2 } });
    h.session.answer({ type: 'cua.answer', questionId, reply: { kind: 'cancel' } });
    await vi.waitFor(() => expect(h.events.some(e => e.questionId === questionId && e.kind === 'done' && !e.ok)).toBe(true));
    expect(h.plans).toHaveLength(1);
    expect(h.calls).not.toContain('act.key');
  });
  it('asks before guessing among identical results and re-observes on option click', async () => {
    const targets: unknown[] = [];
    let offset = 0;
    const h = harness([{ op: 'click', id: 2 }, { op: 'done' }], {
      helper: async (method, params) => {
        if (method === 'sys.status') return { ax: true, screen: false, locked: false, hands: true };
        if (method === 'act.click') targets.push(params.target);
        if (method === 'see.ax_elements') return { windows: [{ frame: [0, 0, 800, 600], nodes: [
          { role: 'AXSearchField', focused: true, value: 'demo', frame: [20, 40, 200, 30] },
          ...[200, 100].map(y => ({ role: 'AXStaticText', value: 'Demo', frame: [30, y + offset, 200, 30] })),
        ] }] };
        return {};
      },
    });
    await h.command('new', '打开 Demo 群');
    await vi.waitFor(() => expect(h.events.at(-1)?.kind).toBe('ask'));
    expect(h.plans).toHaveLength(0);
    const ask = h.events.at(-1)!;
    expect(ask.options).toEqual(['从上往下第1项', '从上往下第2项']);
    offset = 20;
    h.session.answer({ type: 'cua.answer', questionId: ask.questionId!, reply: { kind: 'option', index: 1 } });
    await vi.waitFor(() => expect(targets).toEqual([{ point: [130, 235] }]));
    expect(h.plans[0]).toContain('当前搜索结果线索（从上往下）：#3、#2');
    expect(h.plans[0]).toContain('用户回答后台问题：从上往下第2项');
  });
  it('checks for late results before asking and keeps the queue blocked on a retry with no hits', async () => {
    let reads = 0;
    const h = harness([], { helper: async method => {
      if (method !== 'see.ax_elements') return {};
      reads++;
      return { windows: [{ nodes: [{ role: 'AXSearchField', focused: true, value: 'Demo', frame: [20, 40, 200, 30] }] }] };
    } });
    await h.command('new', '打开 Demo 群');
    await vi.waitFor(() => expect(h.events.at(-1)?.kind).toBe('ask'), { timeout: 2000 });
    const ask = h.events.at(-1)!;
    expect(reads).toBe(2);
    h.session.answer({ type: 'cua.answer', questionId: ask.questionId!, reply: { kind: 'option', index: 0 } });
    await vi.waitFor(() => expect(h.events.filter(e => e.kind === 'ask')).toHaveLength(2), { timeout: 3000 });
    expect(h.plans).toHaveLength(0);
    expect(h.events.at(-1)?.questionId).not.toBe(ask.questionId);
    h.session.interrupt('cancel');
    await vi.waitFor(() => expect(h.events.at(-1)?.kind).toBe('done'));
  });
  it('shows the current result ID without capture permission and stops unchanged looks early', async () => {
    const h = harness([{ op: 'look' }, { op: 'look' }, { op: 'key', combo: 'enter' }], {
      settings: { dryRun: true, screenshot: 'auto', screenshotMaxWidth: 800, historyTurns: 0, maxRounds: 5,
        maxSteps: 12, confirmRisky: true, prewarmEnabled: false, prewarmIntervalSec: 0 },
      helper: async method => {
        if (method === 'sys.status') return { ax: true, screen: false, locked: false, hands: true };
        if (method === 'see.ax_elements') return { windows: [{ frame: [0, 0, 800, 600], nodes: [
          { role: 'AXSearchField', focused: true, value: 'garden club', frame: [20, 40, 200, 30] },
          { role: 'AXStaticText', value: 'Garden Club', frame: [30, 100, 210, 30] },
        ] }] };
        return {};
      },
    });
    await h.command('new', '进入 Garden Club 群');
    await vi.waitFor(() => expect(h.events.at(-1)?.kind).toBe('ask'));
    expect(h.plans).toHaveLength(2);
    expect(h.plans[0]).toContain('当前搜索结果线索（从上往下）：#2');
    expect(h.plans[0]).toContain('未授权屏幕录制');
    expect(h.plans[0]).not.toContain('下一步会附上截图');
    expect(h.events.at(-1)?.options).toContain('已手动打开，继续核对');
  });
  it.each(['button', 'reply', 'answer', 'new', 'skip', 'typed'])('skips exactly one held entry via %s and runs the queued tail', async source => {
    const h = harness([{ op: 'ask', say: '画布需要修改吗？' }, { op: 'done' }, { op: 'done' }]);
    await h.command('new', '核对画布');
    await h.command('new', '打开下载目录');
    await h.command('new', '查找 idea.pdf');
    await vi.waitFor(() => expect(h.events.at(-1)?.kind).toBe('ask'));
    const questionId = h.events.at(-1)!.questionId!;
    const text = '跳过这一步，执行下一步。';
    h.session.speechStart();
    if (source === 'button' || source === 'reply') {
      h.session.answer({ type: 'cua.answer', questionId, reply: source === 'button' ? { kind: 'skip' } : { kind: 'text', text } });
    } else if (source === 'typed') h.session.typedInput(text);
    else expect((await h.command(source, source === 'skip' ? '' : text)).status).toBe('skipped');
    h.session.answer({ type: 'cua.answer', questionId, reply: { kind: 'skip' } });
    expect((await h.command('skip')).status).toBe('duplicate');
    await vi.waitFor(() => expect(h.events.filter(e => e.kind === 'done' && e.ok)).toHaveLength(2));
    expect(h.events.filter(e => e.kind === 'command').map(e => e.text)).toEqual(['核对画布', '打开下载目录', '查找 idea.pdf']);
    expect(h.events.filter(e => e.kind === 'done' && e.questionId === questionId)).toHaveLength(1);
    expect(h.plans[1]).toContain('用户已跳过，不重试');
    expect(h.feedback.filter(f => f.includes('task_skipped'))).toHaveLength(1);
  });
  it('ignores stale or negated skip, preserves pause, and never approves a risky action by skipping', async () => {
    const h = harness([{ op: 'key', combo: 'cmd+q' }, { op: 'done' }]);
    await h.command('new', '退出当前应用');
    await h.command('new', '查看目录');
    await vi.waitFor(() => expect(h.events.at(-1)?.kind).toBe('ask'));
    const questionId = h.events.at(-1)!.questionId!;
    h.session.speechStart();
    h.session.answer({ type: 'cua.answer', questionId: 'old', reply: { kind: 'skip' } });
    expect((await h.command('answer', '不要跳过')).status).toBe('explicit_confirmation_required');
    expect((await h.command('pause')).queue[0].status).toBe('needs_confirmation');
    h.session.answer({ type: 'cua.answer', questionId, reply: { kind: 'skip' } });
    await vi.waitFor(() => expect(h.events.at(-1)?.message).toBe('已跳过这一步'));
    expect(h.plans).toHaveLength(1);
    await h.command('resume');
    await vi.waitFor(() => expect(h.plans).toHaveLength(2));
    expect(h.calls).not.toContain('act.key');
  });
  it('renders the delegated reference sketch once and proceeds without asking the model to read it', async () => {
    const jpeg = (await sharp({ create: { width: 80, height: 60, channels: 3, background: 'white' } }).jpeg().toBuffer()).toString('base64');
    const actions: string[] = [];
    const h = harness([{ op: 'canvas', html: '<svg viewBox="0 0 30 30"><circle cx="15" cy="15" r="8"/></svg>' }, { op: 'done' }], {
      settings: { dryRun: false, screenshot: 'auto', screenshotMaxWidth: 800, historyTurns: 4, maxRounds: 5,
        maxSteps: 8, confirmRisky: true, prewarmEnabled: false, prewarmIntervalSec: 0 },
      helper: async method => {
        if (method.startsWith('ui.') || method.startsWith('act.')) actions.push(method);
        if (method === 'see.screenshot') return { jpeg_b64: jpeg, pixels: [80, 60] };
        if (method === 'sys.status') return { screen: true, locked: false, hands: true };
        if (method === 'ui.card') return { id: 'drawing' };
        if (method === 'ui.card_health') return { shown: true, health: { errors: [], pendingCanvas: 0 } };
        if (method === 'ui.card_read') return { shown: true, id: 'drawing', blocks: [{ index: 0, type: 'canvas' }], errors: 0, pendingCanvas: 0 };
        return {};
      },
    });
    await h.command('new', '把图片本身用简笔画风格生成一下');
    await h.command('new', '打开下载目录');
    await vi.waitFor(() => expect(h.events.filter(e => e.kind === 'done' && e.ok)).toHaveLength(2), { timeout: 3000 });
    expect(h.plans).toHaveLength(2);
    expect(h.plans[0]).toContain(`data:image/jpeg;base64,${jpeg}`);
    expect(JSON.parse(h.plans[0]!).tools[0].function.parameters.properties.op.enum).toContain('canvas');
    expect(h.plans[1]).toContain('打开下载目录');
    expect(actions).toEqual(['ui.card', 'ui.card_health', 'ui.card_read', 'act.open']);
    expect(h.events.some(e => e.action === 'card_read')).toBe(false);
  });
  it('attaches a single eligible canvas preview, never the code or image in user feedback', async () => {
    const png = (await sharp({ create: { width: 20, height: 20, channels: 3, background: 'red' } }).png().toBuffer()).toString('base64');
    let previews = 0;
    const read = { op: 'card_read', card_id: 'test' };
    const h = harness([read, read, { op: 'done' }], {
      settings: { dryRun: true, screenshot: 'auto', screenshotMaxWidth: 800, historyTurns: 0, maxRounds: 4,
        maxSteps: 8, confirmRisky: true, prewarmEnabled: false, prewarmIntervalSec: 0 },
      helper: async (method, params) => {
        if (method !== 'ui.card_read') return {};
        if (params.preview) previews++;
        return { shown: true, id: 'test', blocks: [{ index: 0, type: 'canvas', text: 'PRIVATE_HTML' }], errors: 0, pendingCanvas: 0,
          canPreview: true, ...(params.preview ? { preview: png } : {}) };
      },
    });
    await h.command('new', '看看卡片上的图形');
    await vi.waitFor(() => expect(h.events.at(-1)?.kind).toBe('done'));
    expect(previews).toBe(1);
    expect(h.plans[1]).toContain(`data:image/png;base64,${png}`);
    expect(h.plans[2]).not.toContain(png);
    expect(h.plans.join('')).not.toContain('PRIVATE_HTML');
    expect(JSON.stringify([h.events, h.feedback])).not.toContain(png);
  });
  it('bounds repeated identical card reads and does not restart them on a typed skip', async () => {
    const read = { op: 'card_read', card_id: 'drawing' };
    let reads = 0;
    const h = harness([read, read, read, { op: 'done' }], {
      helper: async method => {
        if (method !== 'ui.card_read') return {};
        reads++;
        return { id: 'drawing', shown: true, blocks: [{ type: 'canvas', index: 0 }], errors: 0, pendingCanvas: 0 };
      },
    });
    await h.command('new', '核对卡片');
    await h.command('new', '打开下载目录');
    await vi.waitFor(() => expect(h.events.at(-1)?.kind).toBe('ask'));
    expect(h.events.at(-1)?.message).toContain('跳过');
    const questionId = h.events.at(-1)!.questionId!;
    h.session.answer({ type: 'cua.answer', questionId, reply: { kind: 'text', text: '跳过，执行下一步' } });
    await vi.waitFor(() => expect(h.events.at(-1)?.ok).toBe(true));
    expect(h.events.filter(e => e.kind === 'command').map(e => e.text)).toEqual(['核对卡片', '打开下载目录']);
    expect(reads).toBe(3);
  });
  it('aborts an in-flight model on user takeover and discards queued work on stop', async () => {
    let signal: AbortSignal | null | undefined;
    const h = harness([], { fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      signal = init?.signal;
      signal?.addEventListener('abort', () => reject(Error('cancelled')));
    }) });
    await h.command('new', '核对窗口');
    await h.command('new', '按回车');
    await vi.waitFor(() => expect(signal).toBeTruthy());
    h.session.interrupt('user');
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    expect((await h.command('stop')).queue).toEqual([]);
    expect(h.calls.some(method => method.startsWith('act.'))).toBe(false);
  });

  it('keeps one queue position for an unfinished number or file parameter', async () => {
    const h = harness([{ op: 'done' }]);
    h.session.speechStart();
    const first = await h.command('new', '算一下二十乘三减八');
    const second = await h.command('new', '计算20乘以3减8加2等于多少');
    expect(second.queue).toHaveLength(1);
    expect(second.queue[0].id).toBe(first.queue[0].id);
    expect(second.status).toBe('amended');
    await vi.waitFor(() => expect(h.plans[0]).toContain('20乘以3减8加2等于多少'));
  });
  it('keeps explicit typed context separate from the next O5 speech turn', async () => {
    const h = harness([{ op: 'done' }, { op: 'done' }]);
    h.session.typedInput('查一下当前目录');
    await h.command('new', '核对目录');
    await vi.waitFor(() => expect(h.plans[0]).toContain('查一下当前目录'));
    h.session.speechStart();
    await h.command('new', '核对另一个窗口');
    await vi.waitFor(() => expect(h.plans[1]).toContain('核对另一个窗口'));
    expect(h.plans[1]).not.toContain('查一下当前目录');
  });
  it('ignores legacy speech packets at the worker boundary, even during a question', async () => {
    const h = harness([{ op: 'ask', say: '要重试吗？' }, { op: 'done' }], {
      settings: { dryRun: true, speculative: true, screenshot: 'off', screenshotMaxWidth: 800, historyTurns: 0,
        maxRounds: 3, maxSteps: 5, confirmRisky: true, prewarmEnabled: false, prewarmIntervalSec: 0 },
    });
    h.session.speechStart();
    const sendLegacy = (text: string) => {
      for (const kind of ['bind', 'probe', 'speech_control', 'transcript']) {
        h.session['send']({ kind, uid: 'legacy', text, typed: false });
      }
    };
    sendLegacy('打开计算器');
    expect((await h.command('new', '核对画布')).queue).toHaveLength(1);
    await h.command('new', '查看目录');
    await vi.waitFor(() => expect(h.events.at(-1)?.kind).toBe('ask'));
    expect(h.plans[0]).not.toContain('打开计算器');
    h.session.speechStart();
    sendLegacy('跳过');
    expect((await h.command('skip')).status).toBe('skipped');
    await vi.waitFor(() => expect(h.plans).toHaveLength(2));
    expect(h.plans[1]).toContain('查看目录');
  });
  it('blocks a risky shortcut until explicit confirmation and consumes approval once', async () => {
    const quit = { op: 'key', combo: 'cmd+q' };
    const h = harness([quit, quit, quit]);
    await h.command('new', '退出当前应用');
    await vi.waitFor(() => expect(h.events.at(-1)?.kind).toBe('ask'));
    expect(h.calls).not.toContain('act.key');
    expect(h.events.at(-1)?.options).toEqual(['确认']);
    h.session.speechStart();
    expect((await h.command('answer', '第一个')).ok).toBe(false);
    expect(h.calls).not.toContain('act.key');
    await h.command('new', '确认');
    await vi.waitFor(() => expect(h.events.filter(e => e.kind === 'ask')).toHaveLength(2));
    expect(h.calls.filter(method => method === 'act.key')).toHaveLength(1);
    h.session.speechStart();
    expect((await h.command('new', '取消')).status).toBe('stopped');
  });
  it('does not restart on duplicate call id, and re-observes after an amendment', async () => {
    const h = harness([{ op: 'done' }]);
    await h.command('pause');
    await h.command('new', '核对目录', undefined, 'same');
    await h.command('new', '额外操作', undefined, 'same');
    expect((await h.command('also', '只查看目录名称')).queue).toHaveLength(1);
    await h.command('resume');
    await vi.waitFor(() => expect(h.plans[0]).toContain('只查看目录名称'));
    expect(h.plans[0]).not.toContain('额外操作');
  });
  it('sends a real JPEG to the planner only and carries before/after frames', async () => {
    const jpeg = (await sharp({ create: { width: 80, height: 60, channels: 3, background: '#404040' } }).jpeg().toBuffer()).toString('base64');
    const h = harness([{ op: 'key', combo: 'left' }, { op: 'done' }], {
      settings: { dryRun: true, screenshot: 'always', screenshotMaxWidth: 800, historyTurns: 0, maxRounds: 3,
        maxSteps: 2, confirmRisky: true, prewarmEnabled: false, prewarmIntervalSec: 0 },
      helper: async method => method === 'see.screenshot' ? { jpeg_b64: jpeg, pixels: [80, 60] }
        : method === 'sys.status' ? { screen: true, locked: false, hands: true } : { ok: true },
    });
    const ack = await h.command('new', '移动光标');
    await vi.waitFor(() => expect(h.feedback).toHaveLength(1));
    expect(h.plans[0]).toContain(`data:image/jpeg;base64,${jpeg}`);
    expect(h.plans[1]?.split(jpeg)).toHaveLength(3);
    expect(JSON.stringify([ack, h.feedback, h.events])).not.toContain(jpeg);
  });
  it('respects the configured action limit across multiple turns', async () => {
    const h = harness([{ op: 'key', combo: 'left' }, { op: 'key', combo: 'right' }], {
      settings: { dryRun: true, screenshot: 'off', screenshotMaxWidth: 800, historyTurns: 0, maxRounds: 3,
        maxSteps: 1, confirmRisky: true, prewarmEnabled: false, prewarmIntervalSec: 0 },
    });
    await h.command('new', '移动一次');
    await vi.waitFor(() => expect(h.events.at(-1)?.kind).toBe('done'));
    expect(h.events.at(-1)?.ok).toBe(false);
    expect(h.calls.filter(method => method === 'act.key')).toHaveLength(1);
  });
});
