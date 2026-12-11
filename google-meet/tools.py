"""Agent-facing tools for the google_meet plugin.

  meet_join        — join a Meet URL (locally, or on a remote node via node=<name>)
  meet_status      — bot liveness + transcript progress
  meet_transcript  — read the transcript (optional last-N)
  meet_leave       — signal the bot to leave cleanly
  meet_say         — speak text through the realtime bridge (mode='realtime' only)
"""

from __future__ import annotations

import json
from typing import Any, Dict, Optional

from . import process_manager as pm


def check_meet_requirements() -> bool:
    """True when the plugin can run LOCALLY: Linux/macOS/Windows + importable ``playwright``.
    Remote-node operation only needs ``websockets``; handlers relax this gate when a node is addressed."""
    import importlib.util
    import platform as _p
    return (_p.system().lower() in {"linux", "darwin", "windows"}
            and importlib.util.find_spec("playwright") is not None)


def resolve_node(node: str):
    """``(NodeClient, node_name)`` for *node* (``'auto'`` = the sole registered node), or ``(None, None)``."""
    from .node.registry import NodeRegistry
    from .node.client import NodeClient
    entry = NodeRegistry().resolve(node if node != "auto" else None)
    if entry is None:
        return None, None
    return NodeClient(url=entry["url"], token=entry["token"]), entry.get("name")


_NODE_PROP = {"type": "string"}


def _str(description: str) -> dict[str, Any]:
    return {"type": "string", "description": description}


def _schema(name: str, description: str, properties: dict[str, Any], required=None) -> dict[str, Any]:
    params: dict[str, Any] = {"type": "object", "properties": properties}
    if required:
        params["required"] = required
    params["additionalProperties"] = False
    return {"name": name, "description": description, "parameters": params}


MEET_JOIN_SCHEMA = _schema(
    "meet_join",
    "Join a Google Meet call, capture per-participant WebRTC audio into per-speaker WAV archives and "
    "a GigaAM-v4 STT dialogue transcript (using Meet DOM captions for speaker hints/fallback), and "
    "optionally converse aloud in real time via local TeraTTS v2 over a driverless WebAudio virtual "
    "microphone. Only meet.google.com URLs are accepted; spawns a background Chrome/Chromium subprocess "
    "and returns immediately. Poll with meet_status and read dialogue with meet_transcript.",
    {"url": _str("Full https://meet.google.com/... URL. Required."),
     "mode": {"type": "string", "enum": ["transcribe", "realtime"],
              "description": ("transcribe (default): listen & transcribe (meet_say still works on demand). "
                              "realtime: automatically enables continuous live voice dialogue via local "
                              "GigaAM-v4 STT + streaming LLM + TeraTTS v2 WebAudio mic (no VB-Cable or OPENAI_API_KEY needed).")},
     "guest_name": _str("Display name to use when joining as guest. Defaults to 'Hermes Agent'."),
     "duration": _str("Optional max duration before auto-leave (e.g. '30m', '2h', '90s'). Omit to stay until meet_leave is called."),
     "language": _str("Optional STT language hint (default 'ru')."),
     "save_participant_wavs": {
         "type": "boolean",
         "description": "Save a separate isolated .wav voice recording per participant (default true).",
     },
     "headed": {"type": "boolean",
                "description": "Show Chrome window on screen instead of offscreen background mode. Default false."},
     "use_saved_auth": {
         "type": "boolean",
         "description": (
             "Opt in to join locally using the Google session saved by `hermes meet auth` "
             "(default false: join as a guest with `guest_name`). When true, the bot appears "
             "as the user's Google account instead of `guest_name`; fails if no saved auth "
             "file exists or when `node` is set (remote nodes are not supported yet)."
         ),
     },
     "auto_reply": {
         "type": "boolean",
         "description": (
             "Enable continuous real-time voice dialogue mode — the bot automatically listens, "
             "streams LLM sentences into TeraTTS v2, and replies aloud with instant barge-in support."
         ),
     },
     "dialogue_prompt": _str("Optional custom persona/context instructions when live voice dialogue is active."),
     "node": _str("Name of a registered remote node to run the bot on. Pass 'auto' to use the single registered node.")},
    required=["url"])

MEET_STATUS_SCHEMA = _schema(
    "meet_status",
    "Report the current Meet session state — liveness, inCall/lobby status, detected participants, "
    "active WebRTC audio tracks, transcript line count, STT/TTS backends, dialogue state, and latency telemetry.",
    {"node": _NODE_PROP})

MEET_TRANSCRIPT_SCHEMA = _schema(
    "meet_transcript",
    "Flush in-flight utterances and read the speaker-attributed transcript for the active Meet session. "
    "Returns full transcript unless 'last' is set, in which case returns the last N lines/segments only.",
    {"last": {"type": "integer",
              "description": "Optional: return only the last N dialogue lines or segments.",
              "minimum": 1},
     "format": {"type": "string",
                "enum": ["dialogue", "markdown", "segments"],
                "description": "Output format: 'dialogue' (default), 'markdown', or 'segments'."},
     "speaker": _str("Optional: filter transcript lines/segments to a specific participant name."),
     "node": _NODE_PROP})

MEET_LEAVE_SCHEMA = _schema(
    "meet_leave",
    "Flush any in-progress speech utterances through STT, leave the active Meet call cleanly, and "
    "finalize transcript.txt, transcript.md, segments.jsonl, and per-participant WAV files.",
    {"node": _NODE_PROP})

MEET_SAY_SCHEMA = _schema(
    "meet_say",
    "Speak text aloud into ANY active Google Meet call using local TeraTTS v2 (default voice 'ru_m5', "
    "Silero/Hermes fallback) over a driverless in-browser WebAudio virtual microphone (works in both "
    "transcribe and realtime modes without VB-Cable or OPENAI_API_KEY). Automatically unmutes the "
    "Google Meet microphone before speaking and re-mutes once playback finishes.",
    {"text": _str("Text to speak aloud in the Meet call. Required."),
     "voice": _str("Optional TTS voice: TeraTTS v2 'ru_m5' (default male), 'ru_f1', 'ru_f2', 'ru_m1', "
                   "'eng_f3'..'eng_m4'; or Silero 'aidar', 'eugene', 'xenia', 'baya', 'kseniya'."),
     "wait_finish": {"type": "boolean",
                     "description": "Wait until full audio playback finishes before returning (default false)."},
     "node": _NODE_PROP},
    required=["text"])

MEET_SCREENS_SCHEMA = _schema(
    "meet_screens",
    "List captured screen-share keyframes (deduplicated compact WebP files with timestamps and "
    "presenter labels) for the active Google Meet call. Use capture_now=true to force an immediate "
    "keyframe snapshot, then inspect any frame path with vision_analyze (including region crops).",
    {"last": {"type": "integer", "minimum": 1,
              "description": "Optional: return only the last N keyframes."},
     "unique_only": {"type": "boolean",
                      "description": "If true (default), return unique saved keyframes; if false, include slide revisit events."},
     "capture_now": {"type": "boolean",
                      "description": "Force an immediate snapshot of the active presentation track before returning."}},
)

MEET_DIALOGUE_SCHEMA = _schema(
    "meet_dialogue",
    "Enable, disable, or update continuous real-time voice dialogue mode on the active Google Meet "
    "call without leaving or rejoining. When enabled, pre-warms speech/LLM backends and holds an ongoing "
    "spoken conversation (GigaAM-v4 STT -> sentence-streamed LLM -> TeraTTS v2 with instant barge-in).",
    {"enabled": {"type": "boolean",
                 "description": "Set true to enable continuous live voice replies, or false to return to listen-only transcription."},
     "system_prompt": _str("Optional custom instructions, topic context, or persona for live voice dialogue."),
     "voice": _str("Optional TTS voice override (e.g. 'ru_m5', 'ru_f1')."),
     "model": _str("Optional fast LLM model override for voice replies.")},
    required=["enabled"])


def _json(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False)


def _err(msg: str, **extra) -> str:
    return _json({"success": False, "error": msg, **extra})


def _dispatch(node: Optional[str], op: str, remote, local) -> str:
    """Run *remote(client)* on the addressed node, else *local()*; wrap as a tool result."""
    if not node:
        res = local()
        return _json({"success": bool(res.get("ok")), **res})
    client, node_name = resolve_node(node)
    if client is None:
        return _err(f"no registered meet node matches {node!r} — "
                    "run `hermes meet node approve <name> <url> <token>` first")
    try:
        res = remote(client)
    except Exception as e:
        return _err(f"remote node {op} failed: {e}", node=node_name)
    return _json({"success": bool(res.get("ok")), "node": node_name, **res})


def handle_meet_join(args: dict[str, Any], **_kw) -> str:
    url = (args.get("url") or "").strip()
    if not url:
        return _err("url is required")
    mode = (args.get("mode") or "transcribe").strip().lower()
    if mode not in {"transcribe", "realtime"}:
        return _err(f"mode must be 'transcribe' or 'realtime' (got {mode!r})")
    use_saved_auth = args.get("use_saved_auth", False)
    if not isinstance(use_saved_auth, bool):
        return _err("use_saved_auth must be a boolean")
    auto_reply_arg = args.get("auto_reply")
    if auto_reply_arg is not None and not isinstance(auto_reply_arg, bool):
        return _err("auto_reply must be a boolean")
    node = args.get("node")
    if use_saved_auth and node:
        return _err("use_saved_auth is not supported with remote nodes yet — omit `node` to join locally")
    common: dict[str, Any] = dict(
        url=url, guest_name=str(args.get("guest_name") or "Hermes Agent"),
        duration=str(args.get("duration")) if args.get("duration") else None,
        headed=bool(args.get("headed", False)), mode=mode)

    def _local():
        auth_state = None
        if use_saved_auth:
            auth_path = pm.auth_state_path()
            if not auth_path.is_file():
                return {"ok": False, "error": (
                    "use_saved_auth is true, but no saved Google auth state exists — "
                    "run `hermes meet auth` first, or omit use_saved_auth to join as a guest.")}
            auth_state = str(auth_path)
        if not check_meet_requirements():
            return {"ok": False, "error": (
                "google_meet plugin prerequisites missing — install with "
                "`hermes meet install`. Plugin is supported on Linux, macOS, and Windows.")}
        local_kw: dict[str, Any] = dict(
            **common,
            auth_state=auth_state,
            session_id=_kw.get("session_id") or None,
        )
        if auto_reply_arg is not None:
            local_kw["auto_reply"] = bool(auto_reply_arg)
        if args.get("dialogue_prompt"):
            local_kw["dialogue_prompt"] = str(args["dialogue_prompt"])
        if args.get("language") is not None:
            local_kw["language"] = str(args["language"])
        if args.get("save_participant_wavs") is not None:
            local_kw["save_participant_wavs"] = bool(args["save_participant_wavs"])
        return pm.start(**local_kw)

    return _dispatch(node, "start_bot", lambda c: c.start_bot(**common), _local)


def handle_meet_status(args: dict[str, Any], **_kw) -> str:
    return _dispatch(args.get("node"), "status", lambda c: c.status(), pm.status)


def handle_meet_transcript(args: dict[str, Any], **_kw) -> str:
    fmt = str(args.get("format") or "dialogue").strip().lower()
    if fmt not in {"dialogue", "markdown", "segments"}:
        return _err(f"format must be 'dialogue', 'markdown', or 'segments' (got {fmt!r})")
    try:
        last = int(args["last"]) if args.get("last") is not None else None
    except (TypeError, ValueError):
        last = None
    if last is not None and last < 1:
        last = None
    speaker = args.get("speaker")
    return _dispatch(
        args.get("node"),
        "transcript",
        lambda c: c.transcript(last=last),
        lambda: pm.transcript(last=last, fmt=fmt, speaker=speaker),
    )


def handle_meet_leave(args: dict[str, Any], **_kw) -> str:
    return _dispatch(args.get("node"), "stop", lambda c: c.stop(),
                     lambda: pm.stop(reason="agent called meet_leave"))


def handle_meet_say(args: dict[str, Any], **_kw) -> str:
    text = (args.get("text") or "").strip()
    if not text:
        return _err("text is required")
    voice = str(args["voice"]).strip() if args.get("voice") else None
    wait_finish = bool(args.get("wait_finish", False))
    return _dispatch(
        args.get("node"),
        "say",
        lambda c: c.say(text),
        lambda: pm.say(text, voice=voice, wait_finish=wait_finish),
    )


def handle_meet_screens(args: dict[str, Any], **_kw) -> str:
    try:
        last = int(args["last"]) if args.get("last") is not None else None
    except (TypeError, ValueError):
        last = None
    if last is not None and last < 1:
        last = None
    unique_only = bool(args.get("unique_only", True))
    capture_now = bool(args.get("capture_now", False))
    res = pm.screens(last=last, unique_only=unique_only, capture_now=capture_now)
    return _json({"success": bool(res.get("ok")), **res})


def handle_meet_dialogue(args: dict[str, Any], **_kw) -> str:
    if not isinstance(args.get("enabled"), bool):
        return _err("enabled (boolean) is required")
    res = pm.set_dialogue(
        enabled=bool(args["enabled"]),
        system_prompt=str(args["system_prompt"]) if args.get("system_prompt") is not None else None,
        voice=str(args["voice"]).strip() if args.get("voice") else None,
        model=str(args["model"]).strip() if args.get("model") is not None else None,
    )
    return _json({"success": bool(res.get("ok")), **res})
