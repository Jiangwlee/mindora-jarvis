from __future__ import annotations

import time
from dataclasses import dataclass, field


@dataclass
class TurnResult:
    blocks: list[dict] = field(default_factory=list)   # tool_use blocks: {id, name, input, t_start, t_done, error}
    texts: list[str] = field(default_factory=list)
    stop_reason: str | None = None
    usage: dict = field(default_factory=dict)
    t_first_ms: float = 0.0
    t_end_ms: float = 0.0
    http_status: int = 200
    error: str | None = None
    connection_failed: bool = False

    @property
    def t_first_block_ms(self) -> float | None:
        return self.blocks[0]["t_done"] if self.blocks else None


class LLMClient:
    """Stream completed tool blocks from the host's CuaPlanStream. No keys in this process."""
    max_tokens = 768

    def __init__(self, rpc):
        self.rpc = rpc

    async def stream_turn(self, system, tools, messages, on_block, *, max_tokens=None):
        started = time.perf_counter()
        result = TurnResult()

        def receive(block):
            block['t_done'] = round((time.perf_counter() - started) * 1000, 1)
            if not result.blocks:
                result.t_first_ms = block['t_done']
            result.blocks.append(block)
            on_block(block)

        content = []
        for part in messages[0]['content']:
            if part['type'] == 'image':
                image = part['source']
                url = f"data:{image['media_type']};base64,{image['data']}"
                content.append(dict(type='image_url', image_url={'url': url}))
            else:
                content.append(part)
        body = dict(messages=[dict(role='system', content=system), dict(role='user', content=content)],
                    max_tokens=max_tokens or self.max_tokens,
                    tools=[dict(type='function', function=dict(name=t['name'], description=t['description'],
                                parameters=t['input_schema'])) for t in tools])
        try:
            reply = await self.rpc('plan', body, receive)
            if reply.get('text'):
                result.texts.append(reply['text'])
        except RuntimeError as error:
            result.error = str(error)
            result.connection_failed = getattr(error, 'code', '') == 'connection_failed'
        result.t_end_ms = round((time.perf_counter() - started) * 1000, 1)
        return result
