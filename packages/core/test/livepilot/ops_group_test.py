"""LivePilot group replay. No real desktop, network or microphone."""
from __future__ import annotations

import asyncio
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'src/plugins/cua'))
from livepilot.actions import ActionError
from livepilot.bridge_io import BridgeExecutor
from livepilot.compat import Task
from livepilot.llm import TurnResult
from livepilot.observe import Element, Observation
from livepilot.ops_group import MAX_STEPS, active_group, validate_group
from livepilot.planner import GROUP_TOOL, Planner, planner_tools


def obs(sig='before'):
    return Observation(pid=7, window_id=11, window_frame=(0, 0, 800, 600), screen_w=800, screen_h=600,
                       app_name='Editor', group_input='42', sig=sig, ax_text=sig,
                       elements={1: Element(1, 'el_1', 'AXButton', 'input', (100, 100, 30, 24)),
                                 2: Element(2, 'el_2', 'AXCheckBox', 'switch', (10, 10, 15, 15))})


def key(combo, **kw):
    return dict(op='key', combo=combo, **kw)


def group(*steps):
    return dict(name='ops_group', input={'ops': list(steps)}, t_done=1)


DONE = dict(name='act', input=dict(op='done'), t_done=1)


def validation():
    schema = GROUP_TOOL['input_schema']['properties']['ops']
    assert schema['maxItems'] == MAX_STEPS and schema['items']['oneOf'][-1]['properties']['wait']['default'] == 0
    assert [t['name'] for t in planner_tools()] == ['act', 'ops_group']
    assert [a['combo'] for a, _ in validate_group(dict(ops=[key('*'), key('+')]), obs())] == ['shift+8', 'shift+=']
    for bad in [key('cmd+w'), key('command+q'), key('cmd+tab'), key('a+b'), key('unknown'),
                dict(op='axpress', id=999), dict(op='click', id=2), dict(op='type', text='text\n'),
                dict(op='move', x=10), dict(op='click', x=-10, y=22), dict(op='click', id=1, count=True),
                *[dict(op=op) for op in ('shell', 'open', 'card', 'ops_group', 'wait', 'ask', 'done')],
                *[key('1', wait=v) for v in (True, -1, 2001, .1, None, '3')]]:
        try:
            validate_group(dict(ops=[key('1'), bad]), obs())
        except ActionError:
            continue
        raise AssertionError(bad)
    for seq in [[], [key('1')], [key('1')]*(MAX_STEPS+1), [key('1', wait=2000)]*3,
                [key('enter'), key('1')], [dict(op='scroll', direction='up'), key('1')]]:
        try:
            validate_group(dict(ops=seq), obs())
        except ActionError:
            continue
        raise AssertionError(seq)


class Replay:
    def __init__(self, turns, issue=''):
        self.turns, self.issue = iter(turns), issue
        self.calls, self.seen, self.prompts = [], [], []
        self.started = asyncio.Event()
        self.metrics = Mock()
        self.task = Task('group', '按顺序操作当前控件', wait_streak=2)
        executor = BridgeExecutor(SimpleNamespace(bridge=self), observer=self)
        self.planner = Planner(self, self, executor, self.metrics,
                               cfg=SimpleNamespace(max_turns=6, screenshot='off', idle_observe=False))

    async def observe(self, **kw):
        self.seen.append((len(self.calls), time.monotonic()))
        frame = obs('after' if self.calls and self.issue != 'unchanged' else 'before')
        if self.issue == 'risk':
            frame.elements[1].title = '发送'
        return frame

    def invalidate(self):
        pass

    async def call(self, method, **params):
        issue = self.issue if self.calls else ''
        if method == 'sys.status':
            return dict(locked=issue == 'lock', hands=True, group_input='43' if issue == 'takeover' else '42')
        if method == 'see.frontmost':
            return dict(pid=7, window=dict(win=12 if issue == 'window' else 11, frame=[0, 0, 800, 600]),
                        focused=dict(subrole='AXSecureTextField' if issue == 'secure' else ''))
        if method == 'act.press' and 'group_input' not in params:
            self.calls.append((method, params, time.monotonic()))
            return dict(ok=True, via='click' if self.issue == 'fallback' else 'ax')
        assert method.startswith('act.') and params['group_input'] == '42'
        assert params['expected_pid'] == 7 and params['expected_win'] == 11
        assert 'wait' not in params
        self.calls.append((method, params, time.monotonic()))
        self.started.set()
        return dict(ok=issue != 'failure', verified=issue != 'unverified')

    async def stream_turn(self, system, tools, messages, on_block, **kwargs):
        assert tools == planner_tools()
        self.prompts.append(messages[0]['content'][-1]['text'])
        blocks = next(self.turns)
        for block in blocks:
            on_block(block)
        return TurnResult(blocks=blocks, t_first_ms=1, t_end_ms=1)

    async def run(self):
        return await self.planner.run(self.task)


async def integration():
    press = dict(name='act', input=dict(op='axpress', id=1), t_done=1)
    for goal, issue, turns in [('在编辑器中点击input按钮', '', 1), ('点击input', 'unchanged', 2),
                               ('点击input', 'fallback', 2), ('点击input并告诉我结果', '', 2),
                               ('点击另一个按钮', '', 2), ('点击input两次', '', 2)]:
        r = Replay([[press], [DONE]], issue)
        r.task.goal = goal
        assert (await r.run()).status == 'done' and len(r.prompts) == turns, (goal, issue)
        assert len(r.calls) == 1 and len(r.seen) >= 2
    r = Replay([[group(1, 'left', 1)], [DONE]])
    assert (await r.run()).status == 'done'
    assert [c[0] for c in r.calls] == ['act.press', 'act.key', 'act.press']
    r = Replay([[group('left', 1)], [DONE]], 'risk')
    r.planner.cfg.confirm_risky = True
    await r.run()
    assert not r.calls and '未执行本组' in r.prompts[1]
    for invalid in [True, 999, 'cmd+w', 'enter\ncmd+q', 2]:
        r = Replay([[group(1, invalid)], [DONE]])
        await r.run()
        assert not r.calls
    r = Replay([[group('left', 'right')], [DONE]])
    r.planner.cfg.max_steps = 1
    await r.run()
    assert not r.calls
    block = group(key('1', wait=35), key('1'), dict(op='axpress', id=1, wait=45))
    late = dict(name='act', input=key('9'), t_done=1)
    r = Replay([[block, DONE, late], [DONE]])
    assert (await r.run()).status == 'done' and len(r.prompts) == 2
    assert [c[0] for c in r.calls] == ['act.key', 'act.key', 'act.press']
    assert [c[1].get('combo') for c in r.calls] == ['1', '1', None]
    assert [c[0] for c in r.seen] == [0, 3] and 'after' in r.prompts[1]
    assert r.calls[1][2] - r.calls[0][2] >= .033 and r.seen[-1][1] - r.calls[2][2] >= .043
    assert r.task.actions == 4 and r.task.wait_streak == 0 and r.task.no_disk
    assert '3/3' in r.prompts[1] and active_group.get() is None
    # A malformed tail cannot partially execute a batch or permit a streamed done.
    r = Replay([[group(key('1'), key('cmd+w')), DONE, late], [DONE]])
    await r.run()
    assert not r.calls and '未执行本组' in r.prompts[1]
    for issue in ('lock', 'secure', 'window', 'failure', 'unverified'):
        r = Replay([[block, late], [block], [DONE]], issue)
        await r.run()
        assert len(r.calls) == (2 if issue in ('failure', 'unverified') else 1), issue
        assert '第 2 步' in r.prompts[1] and '不能整组重放' in r.prompts[2]
    r = Replay([[block], [group(key('1'), key('1'), dict(op='axpress', id=1))], [DONE]], 'unchanged')
    await r.run()
    assert len(r.calls) == 3 and '拦截整组重放' in r.prompts[-1]
    r = Replay([[group(dict(op='select_all'), dict(op='type', text='PRIVATE_FIXTURE'))], [DONE]])
    await r.run()
    assert 'PRIVATE_FIXTURE' not in str(r.metrics.mock_calls) + str(r.prompts)
    r = Replay([[block]], 'takeover')
    assert (await r.run()).status == 'cancelled' and len(r.calls) == 1


async def interrupt():
    for hint in (True, False):
        r = Replay([[group(key('1', wait=2000), key('2'))], [DONE]])
        job = asyncio.create_task(r.run())
        await asyncio.wait_for(r.started.wait(), 1)
        if hint:
            r.task.hints.append('只要第一步')
        else:
            r.task.cancel_event.set()
        result = await asyncio.wait_for(job, 0.5)
        assert len(r.calls) == 1 and result.status == ('done' if hint else 'cancelled')


async def main():
    validation()
    await integration()
    await interrupt()
    print('ops_group: bounds, order, pacing, repeated keys, partial failures, focus, takeover and cancellation passed')


if __name__ == '__main__':
    asyncio.run(main())
