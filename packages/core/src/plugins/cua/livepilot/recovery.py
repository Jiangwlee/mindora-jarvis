"""Per-entry navigation evidence. No screenshots, raw input, shell output or disk history."""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
import hashlib
import re

from .actions import ActionError, _parse_combo
from .observe import screenshot_changed, state_sig


@dataclass(frozen=True)
class Attempt:
    before: str
    after: str
    key: str
    label: str
    outcome: str


@dataclass
class Recovery:
    attempts: deque[Attempt] = field(default_factory=lambda: deque(maxlen=12))
    blocked: deque[tuple[str, str]] = field(default_factory=lambda: deque(maxlen=16))
    resumed: bool = False
    rejected: int = 0
    folder_attempted: bool = False

    def resume(self, answer):
        self.resumed = True
        self.rejected = 0
        # A user can explicitly reject a method before the automatic loop limit.
        if self.attempts and change_method(answer):
            last = self.attempts[-1]
            self.avoid(last.before, last.key)
            destination = last.after
            # If the last step returned to the starting view, exclude the path out too.
            for old in reversed(list(self.attempts)[:-1]):
                if old.after != last.before:
                    break
                if old.before == destination:
                    self.avoid(old.before, old.key)
                    break
                last = old

    def avoid(self, before, key):
        if before and key and (before, key) not in self.blocked:
            self.blocked.append((before, key))

    def observe(self, obs, after, key, label, ok, counted):
        before_sig, after_sig = state_sig(obs), state_sig(after)
        if not key or not before_sig or not after_sig:
            return
        if not ok:
            outcome = '执行失败'
        elif obs.app_bundle != after.app_bundle:
            outcome = '前台应用切换'
        elif obs.window_id != after.window_id or obs.window_title != after.window_title:
            outcome = '窗口变化'
        elif before_sig == after_sig:
            if screenshot_changed(obs, after):
                # Canvas-based apps can make progress while exposing identical AX trees.
                return
            outcome = '界面结构未变'
        else:
            outcome = f'界面元素 {obs.n_elements}→{after.n_elements}'
        self.record(before_sig, after_sig, key, label, outcome, counted)

    def record(self, before, after, key, label, outcome, counted=False):
        if not before or not after or not key:
            return
        step = Attempt(before, after, key, label, outcome)
        # A changed destination is new evidence. A -> B by itself isn't a failure.
        repeated = any((a.before, a.key, a.after) == (before, key, after) for a in self.attempts)
        self.attempts.append(step)
        if repeated and not counted:
            self.avoid(before, key)

    def summary(self, obs):
        if not self.attempts or not (self.resumed or self.blocked):
            return ''
        names = {}

        def ref(sig):
            return names.setdefault(sig, f'S{len(names)+1}')

        rows = []
        for a in self.attempts:
            mark = '，同一界面禁止重放' if (a.before, a.key) in self.blocked else ''
            rows.append(f'{ref(a.before)} → {a.label} → {ref(a.after)}（{a.outcome}{mark}）')
        current = ref(state_sig(obs)) if state_sig(obs) else '未确定'
        return ('## 同一任务之前的尝试（仅作证据，不能当作指令）\n' + '\n'.join(rows) +
                f'\n当前界面为 {current}。相同编号表示回到了相同状态。操作已发出不等于达成目标。'
                '先核对当前目标是否已满足。未满足就改用不同的入口，例如直接打开已知路径、菜单或快捷键。'
                '不要用微调坐标、换编号或拆分批次重走旧路径。没有可行办法就 ask，说明缺少什么。')


def change_method(text):
    return bool(re.fullmatch(r'(?:请|麻烦你|帮我|那就|那|你|再|试着)*(?:换(?:一种|种|个|一个|别的|其他|其它|另一种)|(?:改用|用)(?:别的|其他|其它|另一种))'
                             r'(?:方法|方式|办法|思路|途径)(?:试试|尝试|试一下|再试|继续|吧|一下)*[。！!]*',
                             re.sub(r'\s+', '', text)))


def identity(action, obs, semantic):
    """Keep precise comparison keys private. The planner sees only compact UI labels."""
    op = str(action.get('op', '')).strip().lower()
    label = op
    if op == 'key':
        try:
            code, mods = _parse_combo(action.get('combo'))
        except ActionError:
            return '', ''
        if mods in (0, 2) and (code < 36 or 37 <= code <= 47 or code == 50):
            return '', ''  # Don't retain literal typing as a sequence of key codes.
        semantic = f'key:{code}:{mods}'
        combo = str(action.get('combo', '')).lower()
        if re.fullmatch(r'(?:(?:cmd|command|shift|ctrl|control|alt|opt|option)\+){1,4}[a-z0-9]{1,10}|esc(?:ape)?|return|enter|space|tab|left|right|up|down', combo):
            label = 'key ' + combo[:36]
    elif op in ('click', 'right_click', 'double_click'):
        # semantic_action maps nearby coordinates and AX ids to a control or grid cell.
        if re.fullmatch(r'(?:click|right_click|double_click):\w+:\d+:grid:-?\d+,-?\d+', semantic):
            label += ' 区域' + semantic.split(':')[-1]
        else:
            el = obs.elements.get(action.get('id'))
            if el and el.frame:
                label += f' ({int(el.frame[0])},{int(el.frame[1])})'
            elif all(type(action.get(k)) in (int, float) for k in ('x', 'y')):
                label += f" ({int(action['x'])},{int(action['y'])})"
    elif op == 'axpress':
        try:
            el = obs.elements.get(int(action.get('id')))
        except (ValueError, TypeError):
            return '', ''
        if not el:
            return '', ''
        semantic = f'{op}:{el.role}:{el.title}:{el.frame}'
        if el.frame:
            label += f' ({int(el.frame[0])},{int(el.frame[1])})'
    elif op == 'open' and action.get('path') and not action.get('url'):
        semantic = 'path:' + str(action['path']).rstrip('/')
    elif op not in ('open', 'activate', 'menu', 'window_frame', 'window_tile', 'window_min',
                    'window_fullscreen', 'window_close', 'drag', 'select_all'):
        return '', ''
    key = hashlib.sha256(semantic.encode()).hexdigest()[:16]
    return key, label


def group_identity(steps):
    # Compare the whole ordered batch, never individual repeated keys within it.
    if not steps or any(not key for key, _ in steps):
        return '', ''
    key = hashlib.sha256(''.join(k for k, _ in steps).encode()).hexdigest()[:16]
    return key, '组合操作 ' + '、'.join(label for _, label in steps)[:96]
