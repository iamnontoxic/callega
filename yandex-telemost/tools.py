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
    res = pm.start(
        url=url,
        guest_name=str(args.get("guest_name") or "Hermes Agent"),
        duration=str(args["duration"]) if args.get("duration") else None,
        language=str(args["language"]) if args.get("language") is not None else None,
        save_participant_wavs=bool(args.get("save_participant_wavs", True)),
        headed=bool(args.get("headed", False)),
        auth_state=auth_state,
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
