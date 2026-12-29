"""Session-local reply preferences. No desktop tools, queue entries or persisted user text."""
from __future__ import annotations

import re

from .work_memory import clean

RECENT_SECONDS = 300
MODES = {
    'auto': '聊天和必要提问可以说话。操作静默，只在明确要求朗读时读出结果。',
    'results': '聊天和必要提问可以说话。操作中静默，整组结束后由系统简短口述核实的最终结果。',
    'quiet': '仅展示文字，聊天、提问和操作结果都不发声。',
    'ask_only': '只有必要提问可以说话，聊天和操作结果只展示文字。',
}
_UNSAFE = re.compile(r'输入|填入|粘贴|键入|写入|搜索|查找|复制|转述|引用|翻译|发给|告诉他|录音|音量|扬声器|麦克风|'
                     r'系统设置|设置里|屏幕|窗口|文件|按钮|卡片|点击|打开(?!语音回复)|关闭(?!语音回复)|如何|为什么|怎么|'
                     r'举例|假如|比如|假设|如果|["“”「」‘’]|https?://|\[', re.I)
_PREFIX = re.compile(r'^(?:嗯|哦|啊|呃|那个|请|麻烦|帮我|给我|你|先|接下来|现在|从现在开始|之后|今后|以后|一直|'
                     r'每次|都|记得|要|希望|能不能|能|可以|我希望|我想让|本次会话|这次会话)*')
_QUIET = re.compile(r'只(?:要|用|显示|给我看|给我|发)(?:文字|字幕|文本)|(?:别|不要|不用|不必|无需|停止|关闭)'
                    r'(?:再|用|给我|主动|出声|语音)*(?:说话|讲话|发声|出声|口播|播报|朗读|语音回复|语音回答)|保持(?:安静|静默)|静音模式')
_RESET = re.compile(r'恢复(?:到)?(?:默认|正常)(?:的)?(?:语音|回复|说话|模式|设置|状态|回复方式)?|取消静音')
_RESULTS = re.compile(r'(?:用|通过|开启|打开|恢复|继续)(?:声音|语音)(?:来)?(?:回复|回答|播报|告诉我|跟我说|说话|汇报)(?:我|结果|操作结果)?|'
                      r'(?:跟我)?(?:说话|出声|开口)')
_COMPLETION = re.compile(r'(?:(?:操作|任务|指令)?(?:做完|完成|结束)(?:操作|任务|指令)?(?:以后|之后|后)?|操作后)'
                         r'(?:请|你|要|记得|都|给我|跟我|向我|就|也|再|主动|用语音|用声音|把结果)*'
                         r'(?:说一声|说话|出声|说一下|说出来|告诉我|念出来|播报|朗读|汇报|语音回复)(?:一下|结果|操作结果|我)?')
_SESSION = re.compile(r'^(?:请|你|从现在开始|嗯|好|那|我希望|，|,|\s)*以后|今后|每次|始终|一直|都要|本次会话|这次会话')
_ONE = re.compile(r'这次(?!会话)|这一次|这条|这一步|这句话|这段|本次操作|只读一次')


def directive(text: str) -> str:
    """Only consume a preference if it accounts for the entire utterance."""
    if not text or len(text) > 120:
        return ''
    raw = re.sub(r'[，,。！!？?、\s]', '', text)
    if _UNSAFE.search(raw) or _ONE.search(raw) or not clean(raw):
        return ''
    body = _PREFIX.sub('', raw).rstrip('吧啦啊呀了好吗')
    if _RESET.fullmatch(body) or re.fullmatch(r'操作(?:时|的时候|期间|中)?(?:保持)?(?:静默|安静|不要说话|别说话)', body):
        return 'auto'
    if re.fullmatch(r'只(?:有|在|有在)?(?:需要)?(?:我|用户|向我)?(?:确认|提问|询问|问我|帮助|决定)(?:时|的时候)?(?:才|再)?(?:说话|开口|出声)', body):
        return 'ask_only'
    if _QUIET.fullmatch(body) or re.fullmatch(r'(?:不要|别|不用)(?:再)?说话了?只(?:用|给我|显示|要)(?:字幕|文字)', body):
        return 'quiet'
    if _SESSION.search(raw) and re.fullmatch(r'说一声|播报结果|说出结果|把结果(?:说|念)出来', body):
        return 'results'
    if _RESULTS.fullmatch(body) or _COMPLETION.fullmatch(body):
        return 'results'
    return ''


def no_speech(text: str) -> bool:
    return bool(re.search(r'(?:别|不必|不要|不用|无需|不需要).{0,4}(?:说话|说一声|出声|语音|播报|念|朗读|读出|汇报)|只(?:要|显示|给我)字幕', text))


def requested_once(text: str) -> bool:
    if re.search(r'输入|填入|粘贴|键入|复制|["“”「」‘’]', text) or no_speech(text):
        return False
    from .work_memory import read_aloud
    return (read_aloud(text) or bool(_COMPLETION.search(re.sub(r'[，,\s]', '', text)))
            or bool(re.search(r'用语音(?:告诉我|汇报|播报)|把结果(?:说|念)出来', text)))


def preference(text: str) -> tuple[str, int] | None:
    mode = directive(text)
    if not mode:
        return None
    return mode, 0 if mode == 'auto' or _SESSION.search(text) else RECENT_SECONDS
