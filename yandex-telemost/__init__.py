"""yandex-telemost plugin — join Yandex Telemost meetings and transcribe per-speaker audio."""

from __future__ import annotations

import logging
import platform

from . import process_manager as pm
from .cli import register_cli as _register_telemost_cli, telemost_command as _telemost_command
from .tools import (
    TELEMOST_DIALOGUE_SCHEMA,
    TELEMOST_JOIN_SCHEMA,
    TELEMOST_LEAVE_SCHEMA,
    TELEMOST_SAY_SCHEMA,
    TELEMOST_SCREENS_SCHEMA,
    TELEMOST_STATUS_SCHEMA,
    TELEMOST_TRANSCRIPT_SCHEMA,
    check_telemost_requirements,
    handle_telemost_dialogue,
    handle_telemost_join,
    handle_telemost_leave,
    handle_telemost_say,
    handle_telemost_screens,
    handle_telemost_status,
    handle_telemost_transcript,
)

logger = logging.getLogger(__name__)

_TOOLS = (
    ("telemost_join", TELEMOST_JOIN_SCHEMA, handle_telemost_join, "📞"),
    ("telemost_status", TELEMOST_STATUS_SCHEMA, handle_telemost_status, "🟢"),
    ("telemost_transcript", TELEMOST_TRANSCRIPT_SCHEMA, handle_telemost_transcript, "📝"),
    ("telemost_screens", TELEMOST_SCREENS_SCHEMA, handle_telemost_screens, "🖥️"),
    ("telemost_say", TELEMOST_SAY_SCHEMA, handle_telemost_say, "🗣️"),
    ("telemost_dialogue", TELEMOST_DIALOGUE_SCHEMA, handle_telemost_dialogue, "💬"),
    ("telemost_leave", TELEMOST_LEAVE_SCHEMA, handle_telemost_leave, "👋"),
)


def _owns_meeting(owner: str, session_id: str) -> bool:
    if not owner or not session_id or owner == session_id:
        return True
    try:
        from persistence_assembly import open_persistence_reader, profile_scope
        with open_persistence_reader(profile_scope().profile_dir) as store:
            return owner in store.lineage.lineage(session_id)
    except Exception:
        return False


def _on_session_finalize(session_id: str = "", **_kwargs) -> None:
    try:
        st = pm.status()
        if st.get("ok") and st.get("alive") and _owns_meeting(str(st.get("sessionId") or ""), session_id):
            pm.stop(reason="session ended")
    except Exception as exc:  # pragma: no cover
        logger.debug("yandex-telemost on_session_finalize cleanup failed: %s", exc)


def register(ctx) -> None:
    system = platform.system().lower()
    if system not in {"linux", "darwin", "windows"}:
        logger.info("yandex-telemost: platform=%s not supported", system)
        return
    for name, schema, handler, emoji in _TOOLS:
        ctx.register_tool(
            name=name,
            toolset="yandex_telemost",
            schema=schema,
            handler=handler,
            check_fn=check_telemost_requirements,
            emoji=emoji,
        )
    ctx.register_cli_command(
        name="telemost",
        help="Yandex Telemost bot (join, per-speaker audio recording & transcription)",
        setup_fn=_register_telemost_cli,
        handler_fn=_telemost_command,
        description=(
            "Join a Yandex Telemost call, record each participant's WebRTC audio stream separately, "
            "and transcribe into a clean multi-speaker dialogue. See: hermes telemost setup"
        ),
    )
    ctx.register_hook("on_session_finalize", _on_session_finalize)
