"""Callega Core — unified Python WebRTC meeting worker engine."""

from __future__ import annotations

from .models import (
    ActionItem,
    BotProfile,
    BotStatus,
    IpcCommand,
    IpcEvent,
    MeetingConfig,
    MeetingSummary,
    SandboxPolicy,
    ScreenFrame,
    Utterance,
)
from .sandbox import (
    CESandbox,
    DEFAULT_MEETING_TOOLS,
    PathEscapeError,
    SandboxViolationError,
    ToolDeniedError,
)

__version__ = "0.2.0"

__all__ = [
    "__version__",
    "ActionItem",
    "BotProfile",
    "BotStatus",
    "CESandbox",
    "DEFAULT_MEETING_TOOLS",
    "IpcCommand",
    "IpcEvent",
    "MeetingConfig",
    "MeetingSummary",
    "PathEscapeError",
    "SandboxPolicy",
    "SandboxViolationError",
    "ScreenFrame",
    "ToolDeniedError",
    "Utterance",
]
