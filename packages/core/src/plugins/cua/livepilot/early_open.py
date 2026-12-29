"""Recognize explicit app launches in delegated tasks. Never infer a free-form target."""
from __future__ import annotations

import re

_APP_ALIAS = {
    "访达": "Finder", "finder": "Finder", "safari": "Safari", "safari浏览器": "Safari",
    "备忘录": "Notes", "日历": "Calendar", "提醒事项": "Reminders", "计算器": "Calculator",
    "终端": "Terminal", "邮件": "Mail", "信息": "Messages", "地图": "Maps", "照片": "Photos",
    "音乐": "Music", "系统设置": "System Settings", "系统偏好设置": "System Settings",
    "预览": "Preview", "文本编辑": "TextEdit", "活动监视器": "Activity Monitor",
    "飞书": "Feishu", "feishu": "Feishu", "lark": "Feishu", "飞书客户端": "Feishu",
    "chrome": "Chrome", "google chrome": "Chrome", "浏览器": "Chrome", "谷歌浏览器": "Chrome",
}
_NOT_COMMAND = re.compile(r'提醒我|记得|明天|稍后|一会儿|不要|不用|别|不许|不能|不必|无需|禁止|不想|不需要|怎么|如何|为什么|假如|如果|举例|解释|教我|能否|是否|吗$|(?<!什)么$|[？?]$')
_APP_ALIAS.update({v.casefold(): v for v in _APP_ALIAS.values()})
_APP_ALIAS.update({'chrome': 'Google Chrome', 'google chrome': 'Google Chrome', '谷歌浏览器': 'Google Chrome',
                   'edge': 'Microsoft Edge', 'firefox': 'Firefox', '火狐': 'Firefox', 'arc': 'Arc', 'brave': 'Brave Browser'})
# Never speculate on an interpreter or a generic browser target.
for key in ('终端', 'terminal', '浏览器'):
    _APP_ALIAS.pop(key, None)


# A trailing operation disqualifies the request from the native launch shortcut.
_JOIN = r'(?:然后呢?|接着|并且|接下来|之后)'
_GAP = r'[，,、。；;！!…\s]'
_FILL = rf'(?:{_GAP}|帮我|给我|请|先|嗯|呃|额)*+'
_ACTION = r'进入|进到|前往|切到|点击|点开|点一下|输入|搜索|查找|找一下|打开|新建|查看|按下|滚动'
# Require a real sequence marker for less distinctive verbs. In particular,
# “打开预览看看.pdf” must not be interpreted as a request to launch Preview.
_NEXT = re.compile(rf'{_FILL}(?:(?:再|并){_FILL})?(?={_ACTION})')
_TRANSITION = re.compile(rf'{_FILL}(?:{_JOIN}{_FILL}(?:再{_FILL})?|再{_FILL})'
                         rf'(?={_ACTION}|看看|计算(?!器)|把|将|给|在|用|到|去|向|往|移|拖|调整|切换|浏览|读|列出|总结|统计|播放|写|保存|算(?!了))')
_OPEN = re.compile(r'^(?:(?:嗯|呃|哎|那个|然后呢?|先|请你?|你?帮我|麻烦你?|给我)[，,、。\s]*)*'
                   r'(?:打开|启动|开启|open\s+)\s*(?:一下|一个)?\s*', re.I)
_UNSAFE = re.compile(r'后台|不对|算了|等一下|停下|停一下|停止|取消|暂停|换成|改成|改为|改口|先等|不是让|举例|转述|说的是|'
                     r'假设|比如|是不是|这句话|什么意思|指令|[“”"「」‘’？?]')


def split_open(text: str) -> tuple[str, str]:
    """Return an allowlisted app and the untouched rest, or no match at all."""
    text = text.strip().rstrip('。！!')
    if not (start := _OPEN.match(text)) or _NOT_COMMAND.search(text) or _UNSAFE.search(text):
        return '', text
    # Use the existing app vocabulary, never match a filename, URL or app-name prefix.
    for end in range(start.end() + 1, min(len(text), start.end() + 32) + 1):
        boundary = _NEXT.match(text, end) or _TRANSITION.match(text, end)
        if end != len(text) and not boundary:
            continue
        name = text[start.end():end].strip()
        if not re.fullmatch(r'[\w ]+', name):
            continue
        rest = text[boundary.end():] if boundary else ''
        name = re.sub(r'(?:\s*(?:应用程序|应用|软件)|\s+app)$', '', name, flags=re.I)
        if not name or name == '浏览器':
            continue
        app = _APP_ALIAS.get(name.casefold())
        if app:
            return app, rest
    return '', text


# Match the entire O5 delegation. No paths derived from screenshots or prior tasks.
_FOLDERS = {'文稿': 'Documents', '文档': 'Documents', '下载': 'Downloads', '图片': 'Pictures',
            '桌面': 'Desktop', '音乐': 'Music', '影片': 'Movies'}
_FOLDER = re.compile(r'(?:请|帮我|给我|然后|先|再)*(?:在(?:访达|Finder)(?:里面|里|中)?)?'
                     r'(?:打开|进入|前往|切到|进到)(?:一下)?(?:我的|系统的)?'
                     r'(文稿|文档|下载|图片|桌面|音乐|影片|Documents|Downloads|Pictures|Desktop|Music|Movies)'
                     r'(?:文件夹|目录)[。！!]*', re.I)


def standard_folder(goal):
    match = _FOLDER.fullmatch(re.sub(r'\s+', '', goal))
    return _FOLDERS.get(match[1], match[1].title()) if match else ''


def folder_visible(obs, folder):
    if not (folder and obs.pid and obs.window_id and obs.app_bundle.lower() == 'com.apple.finder'):
        return False
    name = (obs.finder_folder or obs.window_title).strip()
    return _FOLDERS.get(name, name) == folder
