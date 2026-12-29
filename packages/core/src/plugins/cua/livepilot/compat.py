from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from .work_memory import Dispatch


@dataclass
class Task:
    id: str | int
    goal: str
    hints: list[str] = field(default_factory=list)
    context: list[dict] = field(default_factory=list)
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event)
    state: str = "running"
    turns: int = 0
    actions: int = 0
    close_shortcuts_used: int = 0
    work: Dispatch | None = None
    plan: list[str] = field(default_factory=list)
    findings: list[str] = field(default_factory=list)
    effects: list[str] = field(default_factory=list)
    cards: list[str] = field(default_factory=list)
    card_transient: dict[str, bool] = field(default_factory=dict)
    misses: list[str] = field(default_factory=list)
    private: bool = False
    no_disk: bool = False
    wait_streak: int = 0
    drawing_card_id: str = ''
    card_observation: dict | None = None  # latest projection only, never copied to work history
    card_preview: str = field(default='', repr=False)  # single model turn, opt-in


@dataclass
class TaskResult:
    status: str = "done"
    say: str = ""
    detail: str = ""
    options: tuple[str, ...] = ()


@dataclass
class Result:
    status: str
    say: str = ''
    facts: str = ''
    question_options: tuple[str, ...] = ()
    queue_policy: str = ''
