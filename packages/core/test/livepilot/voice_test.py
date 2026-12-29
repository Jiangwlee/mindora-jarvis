"""Offline speech timing, launch guards, O5-only delegation and privacy checks."""
import asyncio
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'src/plugins/cua'))
from livepilot.early_open import split_open
from livepilot.spoken_clause import PendingClause
from livepilot.worker import Session, skip_reply
from livepilot.work_memory import Dispatch, Request, WorkMemory
from livepilot.compat import Result, Task


async def main():
    for text in ('跳过', '跳过这一步，执行下一步', '执行下一步。', '直接做下一个', '请跳过当前任务', '下一项', 'skip this step'):
        assert skip_reply(text), text
    for text in ('不要跳过', '不能执行下一步', '输入跳过', '点击下一步', '跳过这一步吗？', '为什么跳过', '跳过这一步后删除文件', '下一步是什么'):
        assert not skip_reply(text), text
    for text in ['打开计算', '打开未知软件，然后输入测试', '打开访达进入下载目录后不要操作', '打开浏览器然后查找测试',
                 '打开访达，然后取消', '打开 Safari 的设置', '帮我打开 FinderFile，然后点击', '打开访达是什么意思？',
                 '输入打开访达进入下载目录', '打开访达，先别点击', '后台打开 Chrome，然后搜索', '帮我打开 https://example.com',
                 '打开 Finder，切换到后台', '帮我打开访答', '打开访达然后搜索，改成计算器', '打开 Google 网页，然后搜索',
                 '打开访达之后的文件', '打开 Safari 之后会怎样', '打开预览看看.pdf', '打开计算器应用指南',
                 '打开 Finder，然后停一下', '打开计算器，然后算了', '打开日历，然后改为备忘录', '打开访达，然后，嗯……']:
        assert not split_open(text)[0], text
    assert split_open('帮我打开计算器，然后算一下20乘3减8加2等于多少。') == ('Calculator', '算一下20乘3减8加2等于多少')
    assert not split_open('打开啡书点开群聊')[0]
    assert not split_open('打开访答进入下载目录')[0]
    clause = PendingClause('在桌面打开对应的文件')
    assert clause.extend('在桌面打开其中两个 PDF 文件') and clause.ready.is_set()
    expr = PendingClause('算一下二十乘三')
    assert not expr.extend('算一下二十乘三十加二')
    assert expr.extend('算一下20乘3减8等于多少')
    assert await expr.resolve() == '算一下20乘3减8等于多少'
    with patch('livepilot.worker.send'):
        s = Session(dict(historyTurns=4, maxSteps=12, maxRounds=4, dryRun=False, confirmRisky=True,
                         screenshot='off', screenshotMaxWidth=1280, speculative=True))
        s.begin()
        s.speaking = True
        s.remind()
        s.speech_id = 5
        reminder = dict(speechId=5, audioMs=3000, paused=False)
        with patch('livepilot.worker.send') as notify:
            s.first_reminder({**reminder, 'speechId': 4})
            s.queue.pause()
            s.first_reminder(reminder)
            s.queue.resume()
            notify.assert_not_called()
            s.first_reminder(reminder)
            assert notify.call_count == 1 and notify.call_args.kwargs['kind'] == 'first_reminder'
        assert not s.queue.state()
        s.bridge.call = AsyncMock(side_effect=[{}, {'pid': 42, 'bundle': 'calculator'},
                                               {'pid': 42, 'bundle': 'calculator', 'window': {'win': 11}}])
        s.delegate('first', {'cmd': 'new', 'task': '打开计算器'})
        await s.queue.worker
        assert s.bridge.call.await_count == 3
        assert s.bridge.call.await_args_list[1].kwargs == {'app': 'Calculator', 'skydive_exact': True}
        assert not s.queue.state()
        assert s.calculating
        with patch('livepilot.worker.send') as hint:
            s.last_dispatch -= 4
            s.first_reminder(reminder)
            s.remind()
            hint.assert_not_called()
            s.calculating = False
            s.remind()
            s.remind()
            assert hint.call_count == 1 and hint.call_args.kwargs['kind'] == 'hint'
            s.last_dispatch -= 4
            s.queue.pause()
            s.remind()
            assert hint.call_count == 1
        s.stop()
        s.run = AsyncMock(return_value=Result('done'))
        s.delegate('complete', {'cmd': 'new', 'task': '计算八加九'})
        await asyncio.wait_for(s.queue.worker, .25)
        assert s.clause is None
        s.begin()
        s.speaking = True
        first = {'cmd': 'new', 'task': '计算八加九'}
        second = {'cmd': 'new', 'task': '计算八加九减三等于多少'}
        s.delegate('partial', first)
        assert s.delegate('echo', first)['status'] == 'duplicate'
        assert s.clause and not s.clause.ready.is_set()
        assert s.delegate('full', second)['status'] == 'amended'
        assert s.delegate('echo2', second)['status'] == 'duplicate'
        await asyncio.wait_for(s.queue.worker, .25)
        assert s.clause is None and s.run.await_count == 2
        assert s.run.await_args.args[0] == second['task']
        s.begin()
        s.delegate('one', {'cmd': 'new', 'task': '打开日历'})
        s.delegate('two', {'cmd': 'new', 'task': '然后打开计算器'})
        await s.queue.worker
        assert [c.args[1].exact_app for c in s.run.await_args_list[-2:]] == ['Calendar', 'Calculator']
        s.typed_input('只在后台打开日历')
        s.delegate('before', {'cmd': 'new', 'task': '打开日历'})
        await s.queue.worker
        assert not s.run.await_args.args[1].exact_app
        s.begin()
        row = s.delegate('before-edit', {'cmd': 'new', 'task': '打开日历'})['queue'][0]
        s.delegate('edit', {'cmd': 'edit', 'id': row['id'], 'task': '查看时间'})
        await s.queue.worker
        assert s.run.await_args.args[0] == '查看时间' and not s.run.await_args.args[1].exact_app
        s.begin()
        s.settings['dryRun'] = True
        s.delegate('dry', {'cmd': 'new', 'task': '打开计算器'})
        await s.queue.worker
        assert not s.run.await_args.args[1].exact_app
    with TemporaryDirectory() as root:
        file = Path(root) / 'history.json'
        memory = WorkMemory(file)
        task = Task('1', '查看目录', work=Dispatch(Request()))
        memory.start(task)
        memory.finish(task, 'done', '资料目录')
        assert '资料目录' in WorkMemory(file).recap()
        assert file.stat().st_mode & 0o777 == 0o600
        task = Task('2', '输入测试文本', work=Dispatch(Request()))
        memory.start(task)
        memory.finish(task, 'done', '测试文本')
        assert '测试文本' not in file.read_text()
    print('O5-only launch guards, parameter completion and summary privacy passed')


if __name__ == '__main__':
    asyncio.run(main())
