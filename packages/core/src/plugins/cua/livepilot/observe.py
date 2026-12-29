from __future__ import annotations
import re
from dataclasses import dataclass, field
from .layout import rect_text

# small discrete text items (calendar day cells, popup labels, tags…) print their @frame so the model can
# click them directly (click {id:N} or the centre); long paragraph text stays frame-less to save prompt space
TEXT_FRAME_MAX_W = 140
TEXT_FRAME_MAX_H = 32
INTERACTIVE = {
    "AXButton", "AXCheckBox", "AXRadioButton", "AXMenuButton", "AXPopUpButton", "AXTextField",
    "AXTextArea", "AXSearchField", "AXComboBox", "AXSlider", "AXTab", "AXLink", "AXMenuItem",
    "AXDisclosureTriangle", "AXIncrementor", "AXColorWell", "AXSwitch",
}
TEXT_ROLES = {"AXStaticText", "AXHeading"}
SELECT_ROLES = {"AXRow", "AXCell", "AXImage", "AXOutline"}
SKIP_ROLES = {"AXScrollBar", "AXSplitter", "AXGrowArea", "AXValueIndicator", "AXRuler", "AXHelpTag",
              "AXMenuBar", "AXUnknown"}
# Invisible bidi / zero-width control characters that macOS puts into some AX values (e.g. Calculator's "‎1‎×‎3")
_INVISIBLE = dict.fromkeys(map(ord, "‎‏‪‫‬‭‮⁦⁧⁨⁩​‌‍﻿"), None)


@dataclass
class Element:
    id: int
    el: object
    role: str
    title: str
    frame: tuple[float, float, float, float] | None


@dataclass
class Observation:
    t_ms: float = 0.0
    ax_ms: float = 0.0
    shot_ms: float = 0.0
    app_name: str = ""
    app_bundle: str = ""
    pid: int = 0
    window_title: str = ""
    window_id: int = 0
    window_frame: tuple[float, float, float, float] | None = None
    screen_w: int = 0
    screen_h: int = 0
    pointer: tuple[float, float] | None = None
    elements: dict[int, Element] = field(default_factory=dict)
    ax_text: str = ""
    n_elements: int = 0
    screenshot: bytes | None = None
    shot_w: int = 0
    shot_h: int = 0
    shot_note: str = ""
    shot_fp: bytes = b""             # downscaled grayscale fingerprint of the screenshot (perceptual diff)
    shot_fp_size: tuple[int, int] = (0, 0)
    image_reason: str = ""          # why an image is attached / why not: look|sparse|always|file|off|ax_sufficient|disabled
    sig: str = ""
    focused_text: str = ""
    trusted: bool = True
    candidates: list = field(default_factory=list)
    no_window: bool = False
    truncated: bool = False
    ax_total: int = 0
    interactive_n: int = 0
    search_active: bool = False
    search_hits: list[int] = field(default_factory=list)
    capture_blocked: bool = False
    finder_folder: str = ''  # Verified front window's AX document basename, never a full path.
    selected_image: str = ''
    image_document: str = ''
    desktop_summary: str = ""
    desktop_sig: str = ""
    ax_sig: str = ""                 # state signature WITHOUT screenshot (for progress/no-change checks)
    windows: dict[int, dict] = field(default_factory=dict)
    visible_areas: list[tuple] = field(default_factory=list)
    group_input: str | None = None  # App input sequence at capture, not part of the model prompt

    @property
    def has_image(self) -> bool:
        return bool(self.screenshot)


def clean_text(s: str) -> str:
    """Strip invisible bidi/zero-width marks and collapse whitespace."""
    return " ".join(str(s).translate(_INVISIBLE).split())


def should_capture_screenshot(mode: str, n_elements: int, force_image: bool, min_elements: int = 8,
                              allow_image: bool = True, self_drawn: bool = False) -> tuple[bool, str]:
    """Pure policy: (capture?, reason)."""
    mode = (mode or "auto").strip()
    if mode == "off":
        return False, "off"
    if mode.startswith("file:"):
        return True, "file"
    if not allow_image:
        return False, "idle"
    if mode == "always":
        return True, "always"
    if force_image:
        return True, "look"
    if n_elements < min_elements:
        return True, "sparse"
    if self_drawn:
        return True, "self_drawn"
    return False, "ax_sufficient"


def is_self_drawn(chosen: list[dict], interactive: int, win_frame) -> bool:
    """A window whose AX tree is basically one large image + a few buttons/texts (custom-drawn dialog /
    webview form, e.g. Feishu's create-event dialog). Its fields are not in AX at all, so the screenshot
    is the only way to see them — attach it automatically even when the element count looks 'sufficient'."""
    if not win_frame or not chosen:
        return False
    try:
        _wx, _wy, ww, wh = [float(v) for v in win_frame]
    except Exception:
        return False
    if ww <= 0 or wh <= 0:
        return False
    big_img = False
    for c in chosen:
        fr = c.get("frame")
        if c.get("role") == "AXImage" and fr and fr[2] * fr[3] >= 0.45 * ww * wh:
            big_img = True
            break
    if not big_img:
        return False
    n_text = sum(1 for c in chosen if c.get("kind") == "text")
    return n_text <= 4 and int(interactive or 0) <= 16


def _clip(s: str, n: int) -> str:
    s = " ".join(str(s).translate(_INVISIBLE).split())
    return s if len(s) <= n else s[: n - 1] + "…"


def _selection_excerpt(info: dict, radius: int = 60) -> str:
    """Short excerpt of the focused value around the current selection (or its head)."""
    val = info.get("value")
    if not isinstance(val, str) or not val:
        return ""
    rng = info.get("range")
    start = rng[0] if rng else 0
    start = max(0, min(len(val), start))
    a = max(0, start - radius)
    b = min(len(val), start + max(radius, (rng[1] if rng else 0) + radius))
    txt = _clip(val[a:b], 160)
    return ("…" if a > 0 else "") + txt + ("…" if b < len(val) else "")


def selection_summary(info: dict | None = None) -> str:
    """Compact state of the focused element's text selection (for action feedback / observation)."""
    if not info:
        return "当前选区：无焦点文本元素"
    sel = str(info.get("selected_text") or "")
    rng = info.get("range")
    if sel:
        return f"当前选区：{_clip(sel, 80)!r}" + (f"（范围 {rng[0]}–{rng[0] + rng[1]}）" if rng else "")
    if rng and rng[1] > 0:
        return f"当前选区：范围 {rng[0]}–{rng[0] + rng[1]}（{rng[1]} 字符）"
    return "当前选区：空（未选中文本）"


def _focused_text_from_info(info: dict) -> str:
    if not info:
        return ""
    role = info.get("role") or ""
    sub = info.get("subrole") or ""
    val = info.get("value")
    sel = info.get("selected_text") or ""
    rng = info.get("range")
    textish = role in ("AXTextField", "AXTextArea", "AXSearchField", "AXComboBox") or sel or rng
    if not textish:
        return ""
    parts = [("/".join(x for x in (role, sub) if x) or "AXElement").strip("/")]
    if info.get("title"):
        parts.append(f"标题={_clip(info['title'], 40)!r}")
    if info.get("desc"):
        parts.append(f"说明={_clip(info['desc'], 120)!r}")
    if val is not None:
        if sel:
            parts.append(f"当前选区：{_clip(sel, 100)!r}")
        elif rng and rng[1] > 0:
            parts.append(f"当前选区：范围 {rng[0]}–{rng[0] + rng[1]}（未读到选中文字）")
        else:
            parts.append("当前选区：空（未选中文本）")
        if info.get("value_len") is not None:
            parts.append(f"值长度={info['value_len']}")
        ex = _selection_excerpt(info)
        if ex:
            parts.append("值上下文=" + repr(ex))
    elif sel:
        parts.append(f"当前选区：{_clip(sel, 100)!r}")
    return " ".join(parts)


def _frame_inside(frame, win, margin: float = 6.0) -> bool:
    """Is an element frame visible inside the window frame (window coords are global screen points)?"""
    if frame is None or win is None:
        return True
    x, y, w, h = frame
    wx, wy, ww, wh = win
    if w <= 0 or h <= 0:
        return False
    cx, cy = x + w / 2.0, y + h / 2.0          # centre must be inside the window
    return (wx - margin) <= cx <= (wx + ww + margin) and (wy - margin) <= cy <= (wy + wh + margin)


def select_ax_candidates(cands: list[dict], max_elements: int = 160, win=None) -> tuple[list[dict], dict]:
    """Pick the elements to show the model (pure function, unit-testable).

    Priority: open **menu items first** (with their full hierarchy/path), then controls of an auxiliary
    window (floating panel/dialog/sheet, marked aux — usually the thing the user just opened), then visible
    interactive controls of the main window (buttons, checkboxes, fields, links, tabs, menu items…), one
    after another, then visible text; elements scrolled outside their window are dropped (menu items are
    exempt — popup menus can sit outside the owner window). Each candidate may carry its own window frame
    (`win_frame`), so aux-window controls are checked against the aux window, not the main window."""
    visible, offscreen = [], 0
    for c in cands:
        wf = c.get("win_frame") or win
        if c.get("kind") == "menu" or _frame_inside(c.get("frame"), wf):
            visible.append(c)
        else:
            offscreen += 1
    menus = [c for c in visible if c.get("kind") == "menu"]
    aux_inter = [c for c in visible if c.get("kind") == "interactive" and c.get("aux")]
    aux_text = [c for c in visible if c.get("kind") == "text" and c.get("aux")]
    # secondary = the companion main window shown while an auxiliary panel has focus: lowest priority
    inter = [c for c in visible if c.get("kind") == "interactive" and not c.get("aux") and not c.get("secondary")]
    texts = [c for c in visible if c.get("kind") == "text" and not c.get("aux") and not c.get("secondary")]
    sec_inter = [c for c in visible if c.get("kind") == "interactive" and c.get("secondary")]
    sec_text = [c for c in visible if c.get("kind") == "text" and c.get("secondary")]
    ordered = menus + aux_inter + aux_text + inter + texts + sec_inter + sec_text
    # Reserve space for the current search field and exact result names, even in
    # control-heavy trees. Keep open menus ahead of all window content.
    if len(ordered) > max_elements:
        ordered.sort(key=lambda c: 0 if c['kind'] == 'menu' else 1 if c.get('search') else 2)
    selected = ordered[:max_elements]
    total_visible = len(ordered)
    stats = {"total": total_visible, "shown": len(selected), "truncated": total_visible > len(selected),
             "interactive": len(inter) + len(menus) + len(aux_inter),
             "interactive_n": len(inter) + len(menus) + len(aux_inter),
             "menus": len(menus), "offscreen": offscreen, "aux": len(aux_inter) + len(aux_text)}
    return selected, stats


def _identifier_label(ident) -> str:
    """Human label from AXIdentifier ('Icon size:' → 'Icon size')."""
    t = clean_text(ident) if isinstance(ident, str) else ""
    return t.rstrip(":：").strip()[:30]


def _ax_name_and_line(c: dict) -> tuple[str, str]:
    role, title, desc, value, ph, frame = c["role"], c["title"], c["desc"], c["value"], c["ph"], c["frame"]
    name = clean_text(title) or clean_text(desc) or (clean_text(ph) if role in ("AXTextField", "AXTextArea", "AXSearchField", "AXComboBox") else "")
    if not name:
        name = _identifier_label(c.get("ident"))
    if role in TEXT_ROLES:
        txt = value if isinstance(value, str) else (title or desc)
        line = (c.get("prefix") or "") + "text \"" + _clip(str(txt), 100) + "\""
        if (frame and frame[2] > 0 and frame[3] > 0
                and (c.get('search') or (frame[2] <= TEXT_FRAME_MAX_W and frame[3] <= TEXT_FRAME_MAX_H))):
            line += f" @{int(frame[0])},{int(frame[1])},{int(frame[2])},{int(frame[3])}"
        return name or clean_text(txt)[:80], line
    seg = [f"{role}"]
    if title and clean_text(title):
        seg.append(f"\"{_clip(title, 42)}\"")
    elif desc and clean_text(desc):
        seg.append(f"\"{_clip(desc, 42)}\"")
    elif name:
        seg.append(f"\"{_clip(name, 42)}\"")
    if isinstance(value, str) and clean_text(value) and role not in ("AXStaticText", "AXLink"):
        seg.append(f"值=\"{_clip(value, 48)}\"")
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        if role in ("AXCheckBox", "AXSwitch"):
            seg.append("[已勾选]" if value else "[未勾选]")
        elif role == "AXDisclosureTriangle":
            seg.append("[已展开]" if value else "[已收起]")
        elif role == "AXSlider":
            rng = ""
            vmin, vmax = c.get("vmin"), c.get("vmax")
            if isinstance(vmin, (int, float)) and isinstance(vmax, (int, float)):
                rng = f"（范围 {vmin:g}–{vmax:g}）"
            seg.append(f"值={value:g}{rng}" if isinstance(value, float) else f"值={value}{rng}")
        elif role == "AXRadioButton":
            seg.append("[已选中]" if value else "[未选中]")
        elif role == "AXIncrementor":
            seg.append(f"值={value:g}" if isinstance(value, float) else f"值={value}")
    if ph and clean_text(ph):
        seg.append(f"提示=\"{_clip(ph, 30)}\"")
    sel = c.get("selected")
    if sel is not None and role in ("AXImage", "AXRow", "AXCell", "AXMenuItem", "AXOutline"):
        seg.append("[已选中]" if sel else "[未选中]")
    if c.get("focused") is True:
        seg.append("聚焦")
    if c.get("enabled") is False:
        seg.append("禁用")
    mp = c.get("menu_path")
    if mp:
        seg.append("（菜单: " + " > ".join(str(x) for x in mp) + "）")
    if frame:
        seg.append(f"@{int(frame[0])},{int(frame[1])},{int(frame[2])},{int(frame[3])}")
    return name, (c.get("prefix") or "") + " ".join(seg)


def space_owner_summary(sig, limit: int = 6) -> str:
    """Compact human label for a visible_space_signature(), e.g. 'Safari ×1、Finder ×2' (or 无可见窗口)."""
    sig = sig or ()
    counts: list[list] = []
    for item in sig:
        owner = str(item[1] if len(item) > 1 else "?") or "?"
        for c in counts:
            if c[0] == owner:
                c[1] += 1
                break
        else:
            counts.append([owner, 1])
    if not counts:
        return "无可见窗口"
    return "、".join(f"{name} ×{n}" for name, n in counts[:limit])


def state_sig(obs: Observation) -> str:
    """Interface-state signature independent of whether a screenshot happens to be attached.

    Two observations show the same interface state iff their AX/app/window/focus/desktop are identical;
    the presence of an image (e.g. after a `look` turn) must not look like progress."""
    return getattr(obs, "ax_sig", "") or getattr(obs, "sig", "") or ""


# Perceptual screenshot comparison. Raw JPEG bytes differ on every capture of an animated/self-drawn
# window (blinking caret, hover shimmer, the menu-bar clock, encoder dithering), which used to make
# every turn look like progress and silently disabled the no-progress / loop guards. Instead compare
# a downscaled grayscale fingerprint and only count *meaningful* pixel differences:
# - the top menu-bar strip is ignored (system clock / status icons are not the app UI);
# - a pixel counts when the downscaled difference exceeds SHOT_PIX_THRESHOLD (caret: ~8 px at 1/3,
#   one typed character: ~80–150 px, measured on Feishu's self-drawn dialog; real UI changes 20+ px).
SHOT_FP_DIV = 3                 # fingerprint downscale factor (1512x982 → 504x327)
SHOT_MENU_BAR_PX = 26           # top screen strip ignored (menu bar)
SHOT_PIX_THRESHOLD = 24         # per-pixel difference (0–255) counted as changed
SHOT_CHANGED_MIN_PX = 20        # changed pixels needed to call the screen visually different


def screenshot_changed(prev: Observation | None, cur: Observation | None) -> bool | None:
    """Do two observations show a *meaningful* visual difference? None when not comparable
    (one side has no screenshot). Small flicker (caret, clock, dithering) is NOT a change."""
    if prev is None or cur is None or not prev.screenshot or not cur.screenshot:
        return None
    fa, sa = prev.shot_fp, prev.shot_fp_size
    fb, sb = cur.shot_fp, cur.shot_fp_size
    if not fa or not fb or sa != sb:
        return prev.screenshot != cur.screenshot
    # sharp supplies downscaled luminance from the same JPEG as the planner.
    start = sa[0] * (SHOT_MENU_BAR_PX // SHOT_FP_DIV)
    changed = 0
    for a, b in zip(fa[start:], fb[start:]):
        if abs(a - b) > SHOT_PIX_THRESHOLD:
            changed += 1
            if changed >= SHOT_CHANGED_MIN_PX:
                return True
    return False


def state_changed(prev: Observation | None, cur: Observation | None) -> bool:
    """Did the interface state really change between two observations?"""
    if prev is None or cur is None:
        return True
    if state_sig(prev) != state_sig(cur):
        return True
    # if both observations carry screenshots, a meaningful visual difference also counts (UI changes
    # that AX misses); one-sided screenshots (look attached on only one side) are ignored.
    return bool(screenshot_changed(prev, cur))


_LINE_INDEX_RE = re.compile(r"^#\d+\s+")
_LINE_FRAME_RE = re.compile(r"\s+@-?\d+,-?\d+,-?\d+,-?\d+$")


def _line_key(line: str) -> str:
    """AX line without the per-turn #index and trailing @frame (stable across observations)."""
    t = _LINE_INDEX_RE.sub("", str(line or "").strip())
    return _LINE_FRAME_RE.sub("", t)


def state_diff(prev: Observation | None, cur: Observation | None, max_items: int = 4) -> str:
    """Human-readable before→after summary of what changed between two observations (for reflection)."""
    if prev is None or cur is None:
        return "（无上一轮观察）"
    bits: list[str] = []
    if (prev.app_name, prev.window_title) != (cur.app_name, cur.window_title):
        bits.append(f"前台/窗口: {prev.app_name}「{prev.window_title}」→ {cur.app_name}「{cur.window_title}」")
    for win, w in cur.windows.items():
        old = prev.windows.get(win)
        if old and old['pid'] == w['pid'] and old['frame'] != w['frame']:
            bits.append(f"win={win} {rect_text(old['frame'])} → {rect_text(w['frame'])}")
            if len(bits) >= max_items:
                break
    if prev.focused_text != cur.focused_text:
        a = (prev.focused_text or "无")[:60]
        b = (cur.focused_text or "无")[:60]
        bits.append(f"焦点/选区: {a} → {b}")
    if prev.desktop_summary != cur.desktop_summary:
        bits.append(f"桌面可见窗口: {prev.desktop_summary} → {cur.desktop_summary}")
    pl = [_line_key(x) for x in (prev.ax_text or "").splitlines() if x.strip()]
    cl = [_line_key(x) for x in (cur.ax_text or "").splitlines() if x.strip()]
    ps, cs = set(pl), set(cl)
    added = [x for x in cl if x not in ps]
    gone = [x for x in pl if x not in cs]
    if prev.n_elements != cur.n_elements or prev.truncated != cur.truncated:
        bits.append(f"AX 元素数: {prev.n_elements} → {cur.n_elements}" + ("（截断）" if cur.truncated else ""))
    if added:
        bits.append("新增: " + " | ".join(_clip(x, 60) for x in added[:max_items]) + ("…" if len(added) > max_items else ""))
    if gone:
        bits.append("消失: " + " | ".join(_clip(x, 60) for x in gone[:max_items]) + ("…" if len(gone) > max_items else ""))
    if screenshot_changed(prev, cur):
        bits.append("截图画面有变化")
    if not bits:
        return "无明显变化（前台/窗口/AX/焦点选区/桌面均与上一轮相同）"
    return "；".join(bits)


def observation_text(obs: Observation, now_str: str, mode: str = "auto") -> str:
    """The text block shown to the planner for the current screen."""
    width = obs.shot_w or obs.screen_w
    h = obs.shot_h or obs.screen_h
    parts = [f"现在时间: {now_str}",
             f"前台应用: {obs.app_name} ({obs.app_bundle})  窗口: \"{obs.window_title}\""]
    if obs.window_id or obs.window_frame:
        frame = ",".join(f"{v:.0f}" for v in (obs.window_frame or ()))
        win_id = obs.window_id or "?"
        parts.append(f"当前前台窗口: win={win_id} frame=[{frame}]（全局坐标）")
    if obs.visible_areas:
        parts.append('可用桌面 [x,y,宽,高]（已扣除菜单栏和 Dock） ' + ' '.join(map(rect_text, obs.visible_areas)))
    for win, w in list(obs.windows.items())[:10]:
        if win != obs.window_id:
            title = f"「{clean_text(w['title'])[:90]}」" if w['pid'] == obs.pid else ''
            parts.append(f"可见窗口 win={win} {w['app']}{title} frame={rect_text(w['frame'])}")
    if len(obs.candidates) > 1:
        names = ", ".join(str(c.get("name")) for c in obs.candidates[:4])
        parts.append(f"(AX 候选应用: {names})")
    if obs.desktop_summary:
        parts.append(f"当前桌面可见窗口: {obs.desktop_summary}")
    parts.append(f"屏幕: {obs.screen_w}x{obs.screen_h} pt（左上角为原点，x 向右 y 向下）")
    if obs.pointer:
        parts.append(f"鼠标: ({obs.pointer[0]}, {obs.pointer[1]})")
    if obs.has_image:
        parts.append(f"截图: 已附上 {width}x{h} px（坐标按屏幕点换算；原因 {obs.image_reason or obs.shot_note}）")
    elif obs.capture_blocked:
        reason = '未授权屏幕录制' if 'permission' in obs.image_reason else '截图已关闭'
        parts.append(f'截图: 无（{reason}）。look 只能刷新 AX，不能取得截图；不要调用 screenshot 或猜测坐标。')
    elif obs.image_reason in ("disabled", "off"):
        parts.append("截图: 无（截图已关闭）——只能依据下方 AX 元素树定位。")
    elif '-failed:' in obs.image_reason:
        parts.append('截图: 本轮获取失败。依据 AX 定位；无法辨认时请 ask，不要猜测坐标。')
    elif mode == "auto" or obs.image_reason == "ax_sufficient":
        parts.append("截图: 未附上（默认省时只用 AX 文本；需要看画面时调用 act op=look，下一步会附上截图）")
    else:
        parts.append("截图: 无（" + (obs.shot_note or "不可用") + "）——只能依据下方 AX 元素树定位；需要时调用 act op=look 或 wait。")
    if obs.focused_text:
        parts.append("当前焦点/选区: " + obs.focused_text)
    head = "AX 元素（编号 #N 仅本轮有效；控件在前、可见文本在后）:"
    parts.append(head + "\n" + obs.ax_text)
    if obs.truncated:
        parts.append(f"（元素较多：以上为可见元素中的 {obs.n_elements} 个 / 共约 {obs.ax_total} 个，控件已优先列出；需要时可滚动后重新观察）")
    return "\n".join(parts)
