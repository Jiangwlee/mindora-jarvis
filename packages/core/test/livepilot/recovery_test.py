"""Regression cases for a resumed queue entry. No desktop, audio or network required."""
import asyncio
import sys
from pathlib import Path
from unittest.mock import AsyncMock, Mock
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'src/plugins/cua'))
from livepilot.action_queue import ActionQueue
from livepilot.compat import Task, Result
from livepilot.early_open import standard_folder, folder_visible
from livepilot.llm import TurnResult
from livepilot.observe import Observation
from livepilot.planner import Planner, recovery_action
from livepilot.recovery import change_method
from livepilot.work_memory import Dispatch, Request


def frame(sig):
    return Observation(pid=42, window_id=1, app_bundle='com.apple.finder', ax_sig=sig,
                       window_title='文稿' if sig == 'C' else '图片', n_elements=29 if sig == 'A' else 34)


async def repeat_after_answer():
    work = Dispatch(Request())
    queue = ActionQueue(1)
    prompts, dispatched, tail = [], [], []
    click = dict(op='click', x=320, y=295)
    escape = dict(op='key', combo='esc')
    alternative = dict(op='open', path='~/Documents')
    script = iter([[click], [escape], [click], [escape], [click], [click],
                   [dict(click, x=321), dict(op='done')], [alternative], [dict(op='done')]])
    current = 'A'

    async def execute(action, **kwargs):
        nonlocal current
        op = action['op']
        if op != 'done':
            dispatched.append(op)
            current = {'click': 'B', 'key': 'A', 'open': 'C'}[op]
        return dict(ok=True, op=op, label=op, ms=1)

    async def stream(system, tools, messages, on_block):
        prompts.append(messages[0]['content'][-1]['text'])
        blocks = [dict(name='act', input=a, t_done=1) for a in next(script)]
        for block in blocks:
            on_block(block)
        return TurnResult(blocks=blocks)

    async def observe(**kwargs):
        return frame(current)

    async def run():
        task = Task('1', '找到目标目录', work=work, hints=work.hints)
        planner = Planner(SimpleNamespace(stream_turn=stream), SimpleNamespace(observe=observe),
                          SimpleNamespace(execute=execute), Mock(), cfg=SimpleNamespace(screenshot='off', max_turns=8))
        result = await planner.run(task)
        return Result('need_input' if result.status == 'ask' else result.status, result.say)

    async def next_entry():
        tail.append(True)
        return Result('done')

    first = queue.put(run, 'o5', 'livepilot', work=work)
    last = queue.put(next_entry, 'o5', 'livepilot', work=Dispatch(work.request))
    assert (await first).status == 'need_input' and not tail
    assert dispatched == ['click', 'key', 'click', 'key']
    assert (await queue.answer('换一种方法')).status == 'done'
    assert 'S1 → click' in prompts[6] and 'key esc → S1' in prompts[6] and '禁止重放' in prompts[6]
    assert '已拦截' in prompts[7] and dispatched[-1] == 'open' and len(dispatched) == 5
    assert (await last).status == 'done' and tail == [True]
    assert not Dispatch(work.request).recovery.blocked
    assert ('C', recovery_action(click, frame('C'))[0]) not in work.recovery.blocked


async def folders():
    assert standard_folder('打开文档目录') == 'Documents'
    assert standard_folder('在 Finder 里打开图片目录') == 'Pictures'
    for goal in ('不要打开下载目录', '打开下载目录里的图片', '打开文档目录，再查找文件', '打开文档', '打开项目的文档目录'):
        assert not standard_folder(goal)
    assert change_method('换一种方法尝试一下') and not change_method('输入换一种方法')
    other = frame('C')
    other.finder_folder = 'Downloads'
    assert not folder_visible(other, 'Documents')
    other.finder_folder = 'Documents'
    other.app_bundle = 'com.apple.Preview'
    assert not folder_visible(other, 'Documents')
    executor = SimpleNamespace(execute=AsyncMock(return_value=dict(ok=True, op='open')))
    observer = SimpleNamespace(observe=AsyncMock(side_effect=[frame('A'), frame('C')]))
    planner = Planner(None, observer, executor, Mock(), cfg=SimpleNamespace(screenshot='off'))
    task = Task('1', '打开文档目录', work=Dispatch(Request()))
    assert (await planner.run(task)).status == 'done'
    assert executor.execute.await_args.args[0] == {'op': 'open', 'path': '~/Documents'}
    assert task.effects and observer.observe.await_count == 2


if __name__ == '__main__':
    asyncio.run(repeat_after_answer())
    asyncio.run(folders())
