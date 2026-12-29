"""Keyboard validation and action policy. Only the Swift helper posts events."""
from __future__ import annotations

import asyncio

OPS = ("click", "double_click", "right_click", "drag", "type", "key", "select_all", "select_line", "select_text",
       "scroll", "move", "open", "activate", "menu", "window_frame", "window_tile",
       "window_min", "window_close", "window_fullscreen", "screenshot", "axpress", "axfocus", "axset", "shell",
       "card", "card_patch", "card_list", "card_read", "card_status", "card_close", "cards_close_all", "effect", "wait", "look", "done", "ask")

KEYCODES = {
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13,
    "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25,
    "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36,
    "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
    ".": 47, "tab": 48, "space": 49, "`": 50, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109,
    "f11": 103, "f12": 111, "home": 115, "pageup": 116, "forwarddelete": 117, "end": 119, "pagedown": 121,
    "left": 123, "right": 124, "down": 125, "up": 126, "plus": 24,
}
MODS = {
    "cmd": 1, "command": 1, "⌘": 1,
    "shift": 2, "⇧": 2,
    "opt": 4, "option": 4, "alt": 4, "⌥": 4,
    "ctrl": 8, "control": 8, "⌃": 8,
    "fn": 16,
}


class ActionError(Exception):
    pass


WAIT_SECONDS = (2, 4, 8, 16)


async def wait_for_ui(seconds: int, cancel: asyncio.Event | None) -> None:
    """Only a planner-selected backoff, never an arbitrary sleep from the model."""
    if seconds not in WAIT_SECONDS:
        raise ActionError('无效等待时长')
    if cancel is None:
        await asyncio.sleep(seconds)
        return
    try:
        await asyncio.wait_for(cancel.wait(), timeout=seconds)
    except TimeoutError:
        return
    raise ActionError('已取消等待')


def _parse_combo(combo: str) -> tuple[int, int]:
    parts = [p.strip().lower() for p in str(combo).replace(" ", "").split("+") if p.strip()]
    if not parts:
        raise ActionError("empty combo")
    flags = 0
    key = None
    for p in parts:
        if p in MODS:
            flags |= MODS[p]
        else:
            key = p
    if key is None:
        raise ActionError(f"no key in combo {combo!r}")
    if key in KEYCODES:
        return KEYCODES[key], flags
    if len(key) == 1 and key.upper() in KEYCODES:
        return KEYCODES[key.upper()], flags | (2 if key.isupper() else 0)
    raise ActionError(f"unknown key {key!r}")


def _code_editor_app(name: str = "", bundle: str = "") -> bool:
    """VS Code family (Code / Visual Studio Code / Cursor / VSCodium / Windsurf) — supports ctrl+g Go to Line."""
    n = (name or "").strip().lower()
    b = (bundle or "").strip().lower()
    if any(k in b for k in ("vscode", "vscodium", "cursor", "windsurf")):
        return True
    return n in ("code", "visual studio code", "cursor", "vscodium", "windsurf") or "visual studio code" in n


def _norm_menu_title(s: str) -> str:
    import re as _re
    return _re.sub(r"[\s…\.&：:]+", "", str(s or "")).lower()


def _num(a: dict, k: str, lo: float = -10000, hi: float = 10000) -> float:
    try:
        v = float(a[k])
    except Exception:
        raise ActionError(f"missing/invalid {k}")
    if not (lo <= v <= hi):
        raise ActionError(f"{k}={v} out of range")
    return v


_MOD_ALIAS = {"command": "cmd", "⌘": "cmd", "cmd": "cmd", "shift": "shift", "⇧": "shift",
              "opt": "opt", "option": "opt", "alt": "opt", "⌥": "opt", "ctrl": "ctrl", "control": "ctrl", "⌃": "ctrl",
              "fn": "fn"}
CLOSE_COMBOS = {frozenset({"cmd", "w"}), frozenset({"cmd", "shift", "w"}), frozenset({"cmd", "opt", "w"}),
                frozenset({"cmd", "q"}), frozenset({"cmd", "shift", "q"})}
_DIALOG_WORDS = ("登录界面", "登录框", "登录页", "登录窗口", "登录弹窗", "登录弹层", "弹窗", "弹框", "对话框", "提示框",
                 "浮层", "遮罩", "模态", "modal", "dialog", "popup", "弹层", "确认框", "警告框")
_CLOSE_WORDS = ("关", "关闭", "关掉", "退出", "收起", "close", "quit")
_QUIT_WORDS = ("退出", "quit", "关掉应用", "关闭应用", "退出应用", "关应用", "关闭程序", "退出程序", "关闭该应用",
               "关闭这个应用", "关闭此应用", "退出程序", "关掉程序", "退出该应用")
_MULTI_CLOSE_WORDS = ("多个", "多个窗口", "多个标签", "多个页面", "全部", "所有", "每个", "每一个", "几个", "两个", "三个",
                      "四个", "五个", "这些", "all", "multiple")


def combo_parts(combo: str) -> frozenset:
    """Normalized set of modifiers + key for a combo string (e.g. 'cmd+w' -> {'cmd','w'})."""
    parts = [p.strip().lower() for p in str(combo).replace(" ", "").split("+") if p.strip()]
    out = set()
    for p in parts:
        out.add(_MOD_ALIAS.get(p, p))
    return frozenset(out)


def close_shortcut_gate(combo: str, goal: str) -> str | None:
    """Safety gate for window/app-closing shortcuts (cmd+w / cmd+q / cmd+shift+w ...). Pure function.

    Returns an error message when the shortcut must NOT fire for this task goal:
    - the goal is not about closing anything (cmd+w would close an unrelated tab/window);
    - the goal targets a dialog / popup / login overlay (these must be closed with their own close/cancel
      button or esc, never with cmd+w which closes the whole tab/window);
    - cmd+q when the goal is not about quitting the application."""
    parts = combo_parts(combo)
    if parts not in CLOSE_COMBOS:
        return None
    g = str(goal or "")
    gl = g.lower()
    if not any(k in gl for k in _CLOSE_WORDS):
        return "安全闸：cmd+w/cmd+q 会关闭整个标签页/窗口/应用，但任务目标不是关闭操作，已拦截；请改用具体控件操作（如 axpress 关闭按钮）。"
    if any(k in gl for k in _DIALOG_WORDS):
        return "安全闸：不要用 cmd+w/cmd+q 关闭登录界面/对话框/弹窗（会关掉整个标签页/窗口/应用）；请 axpress 弹窗里的关闭/取消按钮，或按 esc。"
    if "q" in parts and not any(k in g for k in _QUIT_WORDS):
        return "安全闸：cmd+q 会退出整个应用；任务目标不是退出应用，已拦截（关闭窗口请用窗口关闭按钮或 cmd+w）。"
    return None


def close_repeat_gate(combo: str, goal: str, used_count: int) -> str | None:
    """Allow at most one cmd+w / cmd+q per task unless the goal explicitly asks to close several things."""
    parts = combo_parts(combo)
    if parts not in CLOSE_COMBOS or used_count < 1:
        return None
    if any(k in str(goal or "").lower() for k in _MULTI_CLOSE_WORDS):
        return None
    return ("安全闸：本次任务已执行过一次关闭快捷键，且目标只需要关闭一个窗口/标签页/应用；已拦截第二次，"
            "避免误关其它页面。若目标已经关闭，请直接 done；若确实要关闭多个，请在目标里写明。")


_RISKY = {'退出', '退出登录', '立即退出', '删除', '彻底删除', '永久删除', '抹掉', '注销', '关机', '重启', '清空',
          '格式化', '发送', 'quit', 'force quit', 'delete', 'erase', 'log out', 'sign out', 'shut down', 'restart', 'format', 'send'}


def confirmation_key(action, obs):
    """Bind an explicit one-use approval to a particular action and observed window."""
    op = str(action.get('op') or '').lower()
    if op == 'key' and combo_parts(action.get('combo')) in CLOSE_COMBOS | {frozenset({'cmd', 'opt', 'escape'})}:
        return (action['combo'], obs.pid, obs.window_id, action.get('repeat', 1))
    if op == 'window_close':
        return ('关闭窗口', obs.pid, obs.window_id, action.get('win'))
    if op in ('click', 'axpress', 'double_click', 'right_click'):
        target = action.get('id')
        for eid, el in obs.elements.items():
            if el.title.strip().casefold() not in _RISKY:
                continue
            hit = eid == target
            if el.frame and type(action.get('x')) in (int, float) and type(action.get('y')) in (int, float):
                x, y, w, h = el.frame
                hit |= x <= action['x'] < x+w and y <= action['y'] < y+h
            if hit:
                return (el.title, obs.pid, obs.window_id, el.el, op, action.get('count', 1))
    if op == 'menu':
        items = action.get('items') or action.get('menu_path') or action.get('path')
        if isinstance(items, str):
            items = [items]
        if isinstance(items, list) and items and str(items[-1]).strip().casefold() in _RISKY:
            return (str(items[-1]), obs.pid, obs.window_id, str(items))
    return None
