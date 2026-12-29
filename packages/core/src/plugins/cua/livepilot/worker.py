"""Session-local LivePilot queue. The only I/O is JSON Lines with the owning Harness session."""
from __future__ import annotations

import asyncio
import itertools
import json
import re
import sys
import time
import uuid
from pathlib import Path
from types import SimpleNamespace

from .action_queue import ActionQueue
from .bridge_io import BridgeExecutor, BridgeObserver
from .compat import Result, Task, TaskResult
from .llm import LLMClient
from .planner import Planner, PlannerHooks, planner_tools
from .early_open import split_open
from .recovery import change_method
from .spoken_clause import PendingClause
from .speech_state import MODES, preference, no_speech, requested_once
from .work_memory import Dispatch, Request, WorkMemory, clean, delegated_report, question_options


# Whole replies only. A request to type or quote “跳过” must remain ordinary text.
_NEXT = (r'(?:请|麻烦|帮我|给我|直接|然后|接着|再|继续){0,4}(?:执行|做|进行|处理|开始|到|进入|走)?'
         r'(?:下一个(?:步骤|任务|操作)?|下一(?:步|项|条)(?:任务|操作)?)')
_CURRENT = r'(?:当前|这个|这一|这|该)?(?:步骤|任务|操作|一步|步|项|条|个)?'
_SKIP = re.compile(
    rf'(?:请|帮我|先|直接){{0,3}}(?:把?{_CURRENT}跳过{_CURRENT}(?:吧|了)?(?:{_NEXT})?|{_NEXT}'
    r'|skip(?:this(?:step|task)?)?(?:and(?:do)?(?:the)?next(?:step|task)?)?|next(?:step|task))(?:吧|就行|就好)?', re.I)


def skip_reply(text):
    return len(text) <= 64 and bool(_SKIP.fullmatch(re.sub(r'[\s，,。.!！、]+', '', text)))


def send(**message):
    print(json.dumps(message, ensure_ascii=False, separators=(',', ':')), flush=True)


class RemoteError(RuntimeError):
    def __init__(self, reason):
        super().__init__(reason)
        self.code, _, self.message = reason.partition(':')


class Bridge:
    def __init__(self):
        self.requests = {}
        self.ids = itertools.count(1)

    async def rpc(self, method, params, on_block=None):
        seq = next(self.ids)
        future = asyncio.get_running_loop().create_future()
        self.requests[seq] = (future, on_block)
        send(kind='request', seq=seq, method=method, params=params)
        try:
            return await future
        except asyncio.CancelledError:
            send(kind='abort', seq=seq)
            raise
        finally:
            self.requests.pop(seq, None)

    def receive(self, message):
        pending = self.requests.get(message['seq'])
        if not pending or pending[0].done():
            return
        future, on_block = pending
        if 'block' in message:
            on_block(message['block'])
        elif 'error' in message:
            future.set_exception(RemoteError(message['error']))
        else:
            future.set_result(message['result'])

    async def call(self, method, **params):
        return await self.rpc(method, params)


class Events:
    def __init__(self, work):
        self.work = work
        self.step = 0

    def event(self, kind, **data):
        send(kind='event', entry=self.work.entry_id, event=dict(kind=kind, **data))

    def emit(self, kind, **data):
        if kind == 'action_start':
            self.event('action', step=self.step + 1, action=data['op'], status='running')
        elif kind == 'action' and data.get('op') not in ('done', 'ask'):
            self.step += 1
            self.event('action', step=self.step, action=data['op'], ms=data.get('exec_ms') or 0,
                       status='done' if data.get('ok') else 'failed')
            if data.get('op') == 'ops_group':
                send(kind='trace', name='ops_group', entry=self.work.entry_id,
                     timing=dict(steps=len(data.get('steps') or ()), ms=data.get('exec_ms'), ok=data.get('ok')))
        elif kind in ('card_receipt', 'recovery', 'replay_blocked', 'folder_open'):
            send(kind='trace', name=kind, entry=self.work.entry_id, timing=data)
        elif kind in ('turn', 'obs', 'loop_detected', 'reflect'):
            # Send timings and counts only. AX text, screenshots and entered values stay out of traces.
            send(kind='trace', name=kind, entry=self.work.entry_id,
                 timing={k: v for k, v in data.items() if isinstance(v, (float, int)) and (
                     k.endswith('_ms') or k in ('elements', 'ax_total', 'truncated', 'image', 'capture_blocked',
                                                'search_active', 'search_hits'))})

    def action(self, op, **data):
        # Native RPCs carry the real action. Only AX handles need extra geometry.
        if op == 'box' and data.get('rect'):
            send(kind='target', rect=data['rect'])


class Session:
    def __init__(self, settings):
        self.settings = settings
        self.bridge = Bridge()
        self.lock = asyncio.Lock()
        self.memory = WorkMemory(Path(settings['historyPath']) if settings.get('historyPath') else None)
        self.memory.enabled = settings['historyTurns'] > 0
        self.request = Request()
        self.queue = ActionQueue(1)
        self.question_id = None
        self.question_epoch = 0
        self.resolved_epoch = -1
        self.options = ()
        self.question_text = ''
        self.completed = {}
        self.epoch = 1
        self.speech_id = None
        self.recent = {}
        self.clause = None
        self.started = time.monotonic()
        self.speaking = False
        self.last_dispatch = None
        self.reminders = 0
        self.calculating = False
        self.reply_mode = 'auto'
        self.reply_timer = None
        self.warm = None
        self.warmed_at = float('-inf')
        if recap := self.memory.recap():
            send(kind='hint', message=recap)
        self.prewarm()

    def prewarm(self):
        interval = self.settings.get('prewarmInterval', 0)
        if (not interval or time.monotonic() - self.warmed_at < interval or self.queue.state()
                or (self.warm and not self.warm.done())):
            return
        self.warmed_at = time.monotonic()
        async def run():
            try:
                planner = Planner(None, None, None, None)
                result = await LLMClient(self.bridge.rpc).stream_turn(planner.system, planner_tools(),
                    [{'content': [{'type': 'text', 'text': '预热，不执行任何动作。'}]}], lambda _: None, max_tokens=1)
                send(kind='trace', name='prewarm', timing=dict(ms=result.t_end_ms, ok=not result.error))
            except RuntimeError:
                pass
        self.warm = asyncio.create_task(run())

    def first_reminder(self, msg):
        # No transcript, task or target is accepted on this path. A reminder can
        # only request a decision from the same O5 session, never enqueue work.
        if (not self.settings.get('speculative') or not self.speaking or self.request.final
                or not self.speech_id or msg.get('speechId') != self.speech_id
                or self.last_dispatch is not None or self.recent or self.clause or self.question_id
                or self.queue.state() or self.queue.paused or self.queue.blocked or self.queue.stopped):
            return
        send(kind='first_reminder', speechId=self.speech_id, audioMs=msg['audioMs'], paused=msg['paused'],
             message='用户还在说话。若已听全一个独立的电脑操作，现在保持 listen 并调用 delegate_task，'
                     '只发已听全且未委派的第一步。聊天、举例、否定、转述或目标不明时继续听。'
                     '算式、路径、搜索词和输入原文必须听全。不猜、不口播，不回复这条情境。')

    def remind(self):
        now = time.monotonic()
        if (not self.settings.get('speculative') or not self.speaking or self.request.final
                or self.calculating or self.reminders >= 2
                or self.last_dispatch is None or now - self.last_dispatch < 3.5
                or self.queue.paused or self.queue.blocked or self.queue.stopped or self.clause):
            return
        self.reminders += 1
        self.last_dispatch = now
        send(kind='hint', message='用户还在说话。如果已听全新的独立操作，现在就委派这一步。不要重发，不猜未说完的参数，不口播。没有新步骤就继续听。')

    def typed_input(self, text):
        self.begin()
        self.request.original = text
        self.request.final = True
        if self.queue.waiting_question and skip_reply(text):
            self.skip_question()

    def finish_clause(self):
        if self.clause:
            self.clause.ready.set()
            self.clause = None

    def begin(self):
        self.speech_id = None
        self.finish_clause()
        self.speaking = False
        self.last_dispatch = None
        self.reminders = 0
        self.calculating = False
        self.started = time.monotonic()
        self.epoch += 1
        self.queue.epoch = self.epoch
        self.request = Request()
        self.recent.clear()

    def clear_question(self, entry, *, message=''):
        if self.question_id:
            self.resolved_epoch = self.epoch
            event = dict(kind='done', ok=False, message=message) if message else dict(kind='planning')
            send(kind='event', entry=entry, event=dict(event, questionId=self.question_id))
        self.question_id, self.options, self.question_text = None, (), ''

    def skip_question(self):
        q = self.queue
        work = q.question_work
        if not self.question_id or not q.waiting_question or not work or not q.delete(work.entry_id):
            return 'stale_question'
        work.approval = work.pending_risk = None
        self.memory.skip(work)
        self.clear_question(work.entry_id, message='已跳过这一步')
        send(kind='trace', name='question_skip', entry=work.entry_id, timing=dict(remaining=len(q.state())))
        send(kind='hint', message=f'task_skipped：已跳过第 {work.entry_id} 项，保留后续队列。不要重试或再次跳过。')
        return 'skipped'

    def resolve_option(self, text):
        ordinal = re.fullmatch(r'(?:我)?(?:选|选择)?第([一二三四1-4])(?:个|项|个选项)?[。！!]*', text)
        if ordinal and self.options:
            index = int(ordinal[1].translate(str.maketrans('一二三四', '1234'))) - 1
            return self.options[index] if index < len(self.options) else ''
        return next((label for label in self.options if label == text.strip(' 。！!')), None)

    def answer(self, qid, reply, *, local=False):
        q = self.queue
        if not qid or qid != self.question_id or not q.waiting_question:
            return 'stale_question'
        if reply['kind'] == 'skip' or (reply['kind'] == 'text' and skip_reply(reply['text'])):
            return self.skip_question()
        work = q.question_work
        if reply['kind'] == 'option':
            index = reply['index']
            if type(index) is not int or not 0 <= index < len(self.options):
                return 'invalid_answer'
            text = self.options[index]
        elif reply['kind'] == 'cancel':
            text = '取消'
        else:
            text = reply['text'].strip()
            option = self.resolve_option(text)
            if option is not None and not work.pending_risk:
                text = option
        if not text or len(text) > 400:
            return 'invalid_answer'
        if text.strip(' 。！!') in ('取消', '取消任务', '停止任务'):
            self.stop()
            return 'stopped'
        if work.pending_risk:
            if text.strip(' 。！!').casefold() not in ('确认', '确认执行', '同意', '是', 'yes', 'confirm'):
                return 'explicit_confirmation_required'
            work.approval, work.pending_risk = work.pending_risk, None
        future = q.answer(text)
        if future is None:
            return 'stale_question'
        self.clear_question(work.entry_id)
        work.typed |= local
        if local:
            send(kind='hint', message='task_answered：用户已在桌宠回答，勿复述或重复委派。')
        self.watch(future, work)
        return 'task_answered'

    def stop(self):
        if self.queue.waiting_question:
            self.clear_question(self.queue.question_work.entry_id, message='已取消')
        self.queue.stop()
        self.queue = ActionQueue(self.epoch + 1, self.queue.next_id)
        self.begin()

    def set_reply_mode(self, mode, seconds=0):
        if self.reply_timer:
            self.reply_timer.cancel()
        self.reply_mode = mode
        self.reply_timer = asyncio.get_running_loop().call_later(seconds, self.set_reply_mode, 'auto') if seconds else None
        send(kind='speech_state', mode=mode, message=MODES[mode])

    def delegate(self, call_id, args):
        if call_id in self.completed:
            return self.completed[call_id]
        cmd, text, eid = args.get('cmd'), args.get('task', ''), args.get('id')
        if not isinstance(text, str) or len(text) > 8000:
            raise ValueError('invalid task')
        text = text.strip()
        if cmd in ('new', 'replace', 'edit', 'also', 'answer') and not text:
            raise ValueError('incomplete')
        if cmd in ('drop', 'front', 'edit') and type(eid) is not int:
            raise ValueError('invalid queue id')
        if self.queue.stopped:
            self.stop()
        q = self.queue
        status, ok = 'updated', True
        change = preference(text) if cmd in ('preference', 'new') and not q.waiting_question else None
        if change or cmd == 'preference':
            self.speech_id = None
            if change:
                self.set_reply_mode(*change)
            return self.receipt(call_id, True, 'accepted' if change else 'ignored')
        if cmd != 'new':
            self.speech_id = None
            self.finish_clause()
        # A late clause from the utterance that triggered the question is never an answer.
        # Accept `new` only for an exact spoken choice from a subsequent turn (older fronts).
        choice = q.waiting_question and self.epoch > self.question_epoch and (
            self.resolve_option(text) is not None or text.strip(' 。！!') in ('取消', '取消任务', '停止任务'))
        # A delayed duplicate O5 tool call must not skip the next entry after a
        # UI reply or a previous skip in the same speech turn.
        skip = cmd == 'skip' or (cmd in ('answer', 'new', 'also', 'resume') and skip_reply(text))
        alternative = cmd in ('new', 'also', 'resume', 'replace') and change_method(text)
        if alternative and q.waiting_question and (self.epoch <= self.question_epoch or q.question_work.pending_risk):
            raise ValueError('explicit_confirmation_required' if q.question_work.pending_risk else 'stale_question')
        if (skip or alternative) and self.epoch == self.resolved_epoch:
            status = 'duplicate'
        elif skip and q.waiting_question:
            if self.epoch <= self.question_epoch and cmd != 'skip':
                raise ValueError('stale_question')
            status = self.skip_question()
            ok = status == 'skipped'
        elif cmd == 'answer' or (cmd == 'new' and choice) or (alternative and q.waiting_question):
            if self.epoch <= self.question_epoch or not q.waiting_question:
                raise ValueError('stale_question')
            status = self.answer(self.question_id, dict(kind='text', text=text))
            if status not in ('task_answered', 'stopped'):
                raise ValueError(status)
        elif alternative:
            # A strategy change is never an independent desktop goal.
            ok = q.amend(text)
            status = 'amended'
        elif cmd in ('new', 'replace'):
            if re.fullmatch(r'(?:请|帮我)?(?:在桌面上?|在[\w ]{1,16}框(?:中|里面|里)?)?'
                            r'(?:(?:打开|启动)(?:一下|一个)?(?:应用程序|应用|窗口|文件夹|文件|软件|app)?|'
                            r'(?:点击|单击|双击)(?:窗口|按钮|控件)?|(?:输入|键入)(?:关键词|关键字|文字|内容|搜索词|文本)?|'
                            r'搜索|切换到|找一下|查找)[。！!]*', text, re.I):
                raise ValueError('incomplete')
            if cmd == 'replace':
                paused = q.paused
                self.stop()
                q = self.queue
                if paused:
                    q.pause()
            status = self.enqueue(call_id, text, cmd == 'replace')
        elif cmd == 'stop':
            self.stop()
            status = 'stopped'
        elif cmd == 'pause':
            q.pause()
            status = 'paused'
        elif cmd == 'resume':
            q.resume()
        elif cmd == 'also':
            ok = q.amend(text)
            status = 'amended'
        elif cmd == 'edit':
            ok = q.edit(eid, text)
        elif cmd == 'front':
            ok = q.move(eid)
        elif cmd in ('drop', 'skip'):
            rows = q.state()
            target = rows[0]['id'] if cmd == 'skip' and rows else eid
            if q.waiting_question and target == q.question_work.entry_id:
                status = self.skip_question()
                ok = status == 'skipped'
            else:
                ok = q.delete(target)
                if ok and cmd == 'skip':
                    self.resolved_epoch = self.epoch
        else:
            raise ValueError('unknown command')
        if cmd == 'new' and status in ('queued', 'amended'):
            self.last_dispatch = time.monotonic()
            send(kind='trace', name='delegate', timing=dict(speaking=self.speaking,
                 elapsed_ms=round((self.last_dispatch - self.started) * 1000), depth=len(q.state())))
        elif cmd != 'new':
            self.last_dispatch = None
        return self.receipt(call_id, ok, status)

    def receipt(self, call_id, ok, status):
        reply = dict(ok=ok, status=status if ok else 'not_found', queue=self.queue_view())
        if len(self.completed) >= 256:
            self.completed.pop(next(iter(self.completed)))
        self.completed[call_id] = reply
        return reply

    def queue_view(self):
        rows = self.queue.state()
        # Only identifiers and short labels are needed by queue controls.
        return [dict(id=row['id'], status=row['status'], text=clean(row['text'], 32) or '敏感操作')
                for row in rows[:10]]

    def enqueue(self, call_id, text, replacing):
        q = self.queue
        queued = time.monotonic()
        if text in self.recent and queued - self.recent[text] < 1.5:
            return 'duplicate'
        pending = self.clause
        if pending and not pending.ready.is_set() and queued < pending.deadline:
            prior = pending.job.livepilot_work
            if (not pending.job.done() and not q.paused and prior.request is self.request
                    and not prior.correction and not prior.hints and pending.extend(text)):
                q.refresh_label(prior, pending.goal)
                self.remember_delegate(text, queued)
                return 'amended'
        self.finish_clause()
        app, tail = split_open(text)
        work = Dispatch(self.request, call=call_id)
        # Only a complete, unqualified delegate can take the native launch path.
        exact = app and not tail and not replacing and not q.blocked and not q.paused and not self.settings['dryRun']
        # Avoid prompting O5 in the middle of numbers following a calculator launch.
        self.calculating = app == 'Calculator'
        if replacing:
            work.correction = '用户已替换目标，之前未完成的目标全部作废'
        clause = None
        if self.speaking and not self.request.final and not replacing and not q.paused and PendingClause.incomplete(text):
            clause = self.clause = PendingClause(text)

        def bind(goal):
            async def run():
                send(kind='trace', name='queue_start', entry=work.entry_id,
                     timing=dict(wait_ms=round((time.monotonic() - queued) * 1000, 1)))
                actual = goal
                work.exact_app = ''
                if goal == text and not work.correction and not work.hints:
                    original = work.request.original
                    if exact and (not original or split_open(original) == (app, '')):
                        work.exact_app = app
                        send(kind='trace', name='exact_open', entry=work.entry_id, timing={})
                    if clause:
                        actual = await clause.resolve()
                        clause.ready.set()
                        if self.clause is clause:
                            self.finish_clause()
                        q.refresh_label(work, actual)
                return await self.run(actual, work)
            return run
        future = q.put(bind(text), 'o5', 'livepilot', text=text, rebind=bind, work=work)
        if clause:
            clause.job = future
            future.livepilot_work = work
        self.watch(future, work)
        self.remember_delegate(text, queued)
        return 'queued'

    def remember_delegate(self, text, queued):
        if len(self.recent) >= 64:
            self.recent.pop(next(iter(self.recent)))
        self.recent[text] = queued

    def watch(self, future, work):
        def complete(done):
            if done.cancelled():
                return
            result = done.result()
            message = result.say or result.facts
            if result.status == 'failed' and message.startswith('llm error:'):
                message = '指令模型调用失败，请检查模型端点、密钥和工具调用支持。'
            question = {}
            if result.status == 'need_input':
                if self.queue.question_work is not work:
                    return  # cancelled or superseded before the future callback ran
                self.question_id, self.question_epoch = str(uuid.uuid4()), self.epoch
                self.question_text = message[:2000]
                self.options = question_options(result.question_options)
                question = dict(questionId=self.question_id, options=self.options)
            if work.blocked:
                message = '前一步未完成，已跳过关联操作。'
            pending = bool(self.queue.state())
            if (result.status == 'done' and work.exact_app and not work.hints and not pending
                    and self.speaking and self.speech_id and self.settings.get('speculative')
                    and work.request is self.request and work.queue is self.queue
                    and not self.queue.paused and not self.queue.stopped and not self.queue.blocked):
                # Only the native launch path sets exact_app. A queued receipt alone is not evidence.
                send(kind='open_receipt', speechId=self.speech_id, app=work.exact_app)
            spoken = ''
            if result.status == 'need_input':
                prompt = clean(message, 180) or '这一步需要你帮忙，请看看字幕里的问题。'
                question['prompt'] = prompt
                if self.reply_mode != 'quiet':
                    spoken = prompt if len(prompt) <= 72 else '这一步需要你帮忙，请看看字幕里的问题。'
            elif (result.status == 'done' and not pending and work.record and work.request is self.request
                  and self.reply_mode in ('auto', 'results') and not self.settings['dryRun']):
                goal = work.record.get('goal', '')
                if not no_speech(goal) and not no_speech(work.request.original) and (
                        self.reply_mode == 'results' or requested_once(goal) or requested_once(work.request.original)):
                    spoken = clean(result.say, 120) if result.say else '已完成。'
            send(kind='finish', entry=work.entry_id, status=result.status, message=message[:2000],
                 pending=pending, spoken=spoken, **question)
        future.add_done_callback(complete)

    async def run(self, goal, work):
        async with self.lock:
            send(kind='trace', name='engine', entry=work.entry_id, timing=dict(skydive=True, exact=bool(work.exact_app)))
            events = Events(work)
            events.event('command', text=goal)
            events.event('planning')
            cfg = SimpleNamespace(goal=goal, screenshot=self.settings['screenshot'], max_width=self.settings['screenshotMaxWidth'],
                                  max_turns=self.settings['maxRounds'], max_steps=self.settings['maxSteps'],
                                  confirm_risky=self.settings['confirmRisky'], dry_run=self.settings['dryRun'], idle_observe=False)
            observer = BridgeObserver(cfg, self.bridge)
            engine = SimpleNamespace(bridge=self.bridge, lane=SimpleNamespace(dry_run=self.settings['dryRun']))
            executor = BridgeExecutor(engine, events, observer)
            planner = Planner(LLMClient(self.bridge.rpc), observer, executor, events, PlannerHooks(checkpoint=self.memory.checkpoint), cfg)
            task = Task(str(work.entry_id), goal, work=work, cards=work.cards,
                        card_transient=work.card_transient, drawing_card_id=work.drawing_card_id)
            self.memory.start(task)
            limit = self.settings['historyTurns']
            task.context = task.context[-limit:] if limit else []
            try:
                await self.bridge.call('hands.begin')
                if work.exact_app and not work.hints:
                    events.emit('action_start', op='open')
                    result = await self.open_app(work.exact_app, TaskResult('failed'))
                    events.emit('action', op='open', ok=result.status == 'done')
                    if result.status != 'done':
                        self.memory.finish(task, 'failed')
                        return Result('failed', '未核实启动')
                    task.actions += 1
                    task.effects.append('已核实应用进程和前台窗口')
                    if work.hints:
                        result = await planner.run(task)
                else:
                    if self.warm and not self.warm.done():
                        self.warm.cancel()
                    result = await planner.run(task)
                if result.detail == 'model_connection_failed' and not task.actions and not task.hints:
                    app, rest = split_open(goal)
                    if app and not rest and (not work.request.original or split_open(work.request.original) == (app, '')):
                        result = await self.open_app(app, result)
                status = 'need_input' if result.status == 'ask' else result.status
                say = result.say
                if status == 'done' and not say and not task.cards and delegated_report(goal, work.request.original):
                    say = '、'.join(task.findings)[:1800]
                    if not say:
                        status, say = 'failed', '没能取得可展示的结果。'
                self.memory.finish(task, status, say, result.detail)
                return Result(status, say, result.detail, result.options)
            except asyncio.CancelledError:
                send(kind='cancel_hands')
                task.cancel_event.set()
                self.memory.finish(task, 'cancelled')
                raise
            except Exception as error:
                self.memory.finish(task, 'failed', detail=type(error).__name__)
                if work.exact_app:
                    return Result('failed', '未核实启动')
                return Result('failed', f'LivePilot 执行中止（{type(error).__name__}）', queue_policy='stop')
            finally:
                send(kind='end', entry=work.entry_id)

    async def open_app(self, name, failure):
        start = time.monotonic()
        opened = await self.bridge.call('act.open', app=name, skydive_exact=True)
        if opened.get('ok') is False or not opened.get('pid') or not opened.get('bundle'):
            return failure
        for _ in range(20):
            front = await self.bridge.call('see.frontmost')
            if (opened['pid'] == front.get('pid') and front.get('window')
                    and opened['bundle'] == front.get('bundle')):
                send(kind='trace', name='open_verified', timing=dict(ms=round((time.monotonic() - start) * 1000, 1)))
                return TaskResult('done', detail='已核验前台窗口')
            await asyncio.sleep(.1)
        return failure


async def main():
    reader = asyncio.StreamReader(limit=32 * 1024 * 1024)
    await asyncio.get_running_loop().connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    session = None
    while line := await reader.readline():
        msg = json.loads(line)
        kind = msg['kind']
        if kind == 'init':
            session = Session(msg['settings'])
            send(kind='ready')
        elif kind == 'reply':
            session.bridge.receive(msg)
        elif kind == 'speech':
            session.begin()
            session.speaking = True
            session.speech_id = msg.get('speechId')
            session.prewarm()
        elif kind == 'first_reminder':
            session.first_reminder(msg)
        elif kind == 'speech_end':
            # The last voiced unit can still contain a correction. Keep the bounded reservation.
            session.speaking = False
        elif kind == 'clause_break':
            session.remind()
        elif kind == 'typed':
            session.typed_input(msg['text'])
            send(kind='queue_state', pending=bool(session.queue.state()))
        elif kind == 'interrupt':
            if msg['reason'] == 'cancel':
                session.stop()
            else:
                session.queue.pause()
            send(kind='queue_state', pending=bool(session.queue.state()))
        elif kind == 'answer':
            session.speech_id = None
            status = session.answer(msg['questionId'], msg['reply'], local=True)
            send(kind='queue_state', pending=bool(session.queue.state()))
            if status == 'stopped':
                send(kind='hint', message='用户已取消任务和排队操作，勿重派。')
            elif status not in ('task_answered', 'stale_question', 'skipped') and session.queue.waiting_question:
                message = '请明确确认或取消任务。' if status == 'explicit_confirmation_required' else '请重新选择或回复。'
                send(kind='event', entry=session.queue.question_work.entry_id,
                     event=dict(kind='ask', questionId=session.question_id,
                                message=session.question_text + '\n' + message, options=session.options))
        elif kind == 'delegate':
            try:
                result = session.delegate(msg['id'], msg['args'])
            except ValueError as error:
                result = dict(ok=False, status=str(error), queue=session.queue_view())
            send(kind='ack', id=msg['id'], result=result)
    if session:
        session.queue.stop(disconnected=True)


if __name__ == '__main__':
    asyncio.run(main())
