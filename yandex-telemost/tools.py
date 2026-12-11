"""Agent-facing tools for the yandex-telemost plugin."""

from __future__ import annotations

import importlib.util
import json
import platform
from typing import Any

from . import process_manager as pm


def check_telemost_requirements() -> bool:
    return (
        platform.system().lower() in {"linux", "darwin", "windows"}
        and importlib.util.find_spec("playwright") is not None
    )


def _str(description: str) -> dict[str, Any]:
    return {"type": "string", "description": description}


def _schema(name: str, description: str, properties: dict[str, Any], required=None) -> dict[str, Any]:
    params: dict[str, Any] = {"type": "object", "properties": properties, "additionalProperties": False}
    if required:
        params["required"] = required
    return {"name": name, "description": description, "parameters": params}


TELEMOST_JOIN_SCHEMA = _schema(
    "telemost_join",
    "Join a Yandex Telemost meeting (https://telemost.yandex.ru/j/...), record each participant's "
    "WebRTC audio stream on a separate isolated channel, and transcribe voices per speaker into a "
    "clean dialogue transcript (transcript.txt + transcript.md + per-participant WAV files). "
    "Runs in background — poll with telemost_status and read with telemost_transcript.",
    {
        "url": _str("Full https://telemost.yandex.ru/j/... (or telemost.360.yandex.ru/j/...) URL. Required."),
        "guest_name": _str("Display name when joining as guest. Defaults to 'Hermes Agent'."),
        "duration": _str("Optional max duration before auto-leave (e.g. '30m', '1h', '90s')."),
        "language": _str("Optional language code for STT (default 'ru')."),
        "save_participant_wavs": {
            "type": "boolean",
            "description": "Save a separate isolated .wav voice recording per participant (default true).",
        },
        "headed": {
            "type": "boolean",
            "description": "Show the Chromium window instead of headless mode (debug only, default false).",
        },
        "use_saved_auth": {
            "type": "boolean",
            "description": "Join using Yandex account session saved via `hermes telemost auth` (default false).",
        },
        "auto_reply": {
            "type": "boolean",
            "description": "Enable continuous real-time voice dialogue mode — the bot automatically listens, thinks via LLM, and replies aloud in Russian via TeraTTS v2 (default from plugin config).",
        },
        "dialogue_prompt": _str("Optional custom persona/context instructions when auto_reply voice dialogue is active."),
    },
    required=["url"],
)

TELEMOST_STATUS_SCHEMA = _schema(
    "telemost_status",
    "Report active Yandex Telemost session status: liveness, detected participants, active audio "
    "tracks, transcribed utterance count, STT backend, and per-participant WAV file paths.",
    {},
)

TELEMOST_TRANSCRIPT_SCHEMA = _schema(
    "telemost_transcript",
    "Read the speaker-separated conversation transcript for the active Yandex Telemost meeting. "
    "Supports clean coalesced dialogue lines ('dialogue'), structured Markdown report ('markdown'), "
    "or raw timestamped utterance records ('segments').",
    {
        "last": {
            "type": "integer",
            "minimum": 1,
            "description": "Optional: return only the last N dialogue turns or segments.",
        },
        "format": {
            "type": "string",
            "enum": ["dialogue", "markdown", "segments"],
            "description": "Output format: 'dialogue' (default), 'markdown', or 'segments'.",
        },
        "speaker": _str("Optional: filter transcript turns to a specific participant name."),
    },
)

TELEMOST_SCREENS_SCHEMA = _schema(
    "telemost_screens",
    "List captured screen-share keyframes (deduplicated compact WebP files with timestamps and "
    "presenter labels) for the active Yandex Telemost call. Use capture_now=true to force an "
    "immediate keyframe snapshot, then inspect any frame path with vision_analyze.",
    {
        "last": {
            "type": "integer",
            "minimum": 1,
            "description": "Optional: return only the last N keyframes.",
        },
        "unique_only": {
            "type": "boolean",
            "description": "If true (default), return unique saved keyframes; if false, include slide revisit events.",
        },
        "capture_now": {
            "type": "boolean",
            "description": "Force an immediate snapshot of the active presentation track before returning.",
        },
    },
)

TELEMOST_LEAVE_SCHEMA = _schema(
    "telemost_leave",
    "Flush any in-progress speech utterances through STT, leave the active Yandex Telemost meeting "
    "cleanly, and finalize transcript.txt, transcript.md, and per-participant WAV recordings.",
    {},
)

TELEMOST_SAY_SCHEMA = _schema(
    "telemost_say",
    "Speak text aloud into the active Yandex Telemost meeting using local TeraTTS v2 (default voice 'ru_m5', "
    "with Silero / Hermes TTS fallback) over an in-browser WebAudio virtual microphone (no VB-Cable needed). "
    "Automatically unmutes the bot's microphone in parallel with synthesis and re-mutes once playback finishes.",
    {
        "text": _str("Text to speak aloud in the Telemost call. Required."),
        "voice": _str(
            "Optional TTS voice: TeraTTS v2 'ru_m5' (default male), 'ru_f1', 'ru_f2', 'ru_m1', "
            "'eng_f3'..'eng_m4'; or Silero 'aidar', 'eugene', 'xenia', 'baya', 'kseniya'."
        ),
        "wait_finish": {
            "type": "boolean",
            "description": "Wait until full audio playback finishes before returning (default false: returns as soon as WebAudio playback starts).",
        },
    },
    required=["text"],
)


TELEMOST_DIALOGUE_SCHEMA = _schema(
    "telemost_dialogue",
    "Enable, disable, or update continuous real-time voice dialogue mode on the active Yandex Telemost "
    "meeting without leaving or rejoining. When enabled, the bot stays in an ongoing spoken conversation "
    "with participants (GigaAM-v4 STT -> fast LLM -> sentence-pipelined TeraTTS v2 speech with barge-in).",
    {
        "enabled": {
            "type": "boolean",
            "description": "Set true to enable continuous live voice replies, or false to return to listen/transcribe-only mode.",
        },
        "system_prompt": _str("Optional custom instructions, topic context, or persona for the live voice dialogue."),
        "voice": _str("Optional TTS voice override (e.g. 'ru_m5', 'ru_f1')."),
        "model": _str("Optional fast LLM model override for voice replies."),
    },
    required=["enabled"],
)


def _json(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False)


def _err(msg: str, **extra: Any) -> str:
    return _json({"success": False, "error": msg, **extra})


def handle_telemost_join(args: dict[str, Any], **_kw: Any) -> str:
    url = (args.get("url") or "").strip()
    if not url:
        return _err("url is required")
    use_saved_auth = args.get("use_saved_auth", False)
    if not isinstance(use_saved_auth, bool):
        return _err("use_saved_auth must be a boolean")
    auth_state = None
    if use_saved_auth:
        auth_path = pm.auth_state_path()
        if not auth_path.is_file():
            return _err(
                "use_saved_auth is true, but no saved Yandex auth state exists — "
                "run `hermes telemost auth` first, or omit use_saved_auth to join as guest."
            )
        auth_state = str(auth_path)
    if not check_telemost_requirements():
        return _err(
            "yandex-telemost prerequisites missing (playwright) — run `hermes telemost install`."
        )
    auto_reply_arg = args.get("auto_reply")
    auto_reply_val = bool(auto_reply_arg) if isinstance(auto_reply_arg, bool) else None
    res = pm.start(
        url=url,
        guest_name=str(args.get("guest_name") or "Hermes Agent"),
        duration=str(args["duration"]) if args.get("duration") else None,
        language=str(args["language"]) if args.get("language") is not None else None,
        save_participant_wavs=bool(args.get("save_participant_wavs", True)),
        headed=bool(args.get("headed", False)),
        auth_state=auth_state,
        auto_reply=auto_reply_val,
        dialogue_prompt=str(args["dialogue_prompt"]) if args.get("dialogue_prompt") else None,
        session_id=_kw.get("session_id") or None,
    )
    return _json({"success": bool(res.get("ok")), **res})


def handle_telemost_status(args: dict[str, Any], **_kw: Any) -> str:
    del args
    res = pm.status()
    return _json({"success": bool(res.get("ok")), **res})


def handle_telemost_transcript(args: dict[str, Any], **_kw: Any) -> str:
    fmt = str(args.get("format") or "dialogue").strip().lower()
    if fmt not in {"dialogue", "markdown", "segments"}:
        return _err(f"format must be 'dialogue', 'markdown', or 'segments' (got {fmt!r})")
    last_raw = args.get("last")
    last = None
    if last_raw is not None:
        try:
            last = max(1, int(last_raw))
        except (TypeError, ValueError):
            last = None
    res = pm.transcript(last=last, fmt=fmt, speaker=args.get("speaker"))
    return _json({"success": bool(res.get("ok")), **res})


def handle_telemost_screens(args: dict[str, Any], **_kw: Any) -> str:
    last_raw = args.get("last")
    last = None
    if last_raw is not None:
        try:
            last = max(1, int(last_raw))
        except (TypeError, ValueError):
            last = None
    unique_only = bool(args.get("unique_only", True))
    capture_now = bool(args.get("capture_now", False))
    res = pm.screens(last=last, unique_only=unique_only, capture_now=capture_now)
    return _json({"success": bool(res.get("ok")), **res})


def handle_telemost_leave(args: dict[str, Any], **_kw: Any) -> str:
    del args
    res = pm.stop(reason="agent called telemost_leave")
    return _json({"success": bool(res.get("ok")), **res})


def handle_telemost_say(args: dict[str, Any], **_kw: Any) -> str:
    text = str(args.get("text") or "").strip()
    if not text:
        return _err("text is required")
    voice = str(args["voice"]).strip() if args.get("voice") else None
    wait_finish = bool(args.get("wait_finish", False))
    res = pm.say(text=text, voice=voice, wait_finish=wait_finish)
    return _json({"success": bool(res.get("ok")), **res})


def handle_telemost_dialogue(args: dict[str, Any], **_kw: Any) -> str:
    if not isinstance(args.get("enabled"), bool):
        return _err("enabled (boolean) is required")
    res = pm.set_dialogue(
        enabled=bool(args["enabled"]),
        system_prompt=str(args["system_prompt"]) if args.get("system_prompt") is not None else None,
        voice=str(args["voice"]).strip() if args.get("voice") else None,
        model=str(args["model"]).strip() if args.get("model") is not None else None,
    )
    return _json({"success": bool(res.get("ok")), **res})
