"""Subprocess lifecycle manager for the google_meet bot.

One active meeting at a time, recorded in ``$HERMES_HOME/workspace/meetings/.active.json``
(``pid, meeting_id, out_dir, url, started_at, session_id, log_path, mode``) so tool calls
across turns can find the bot. The bot is a detached subprocess reached via files only
(``<meeting-id>/status.json``, ``<meeting-id>/transcript.txt``), so the agent loop can't block.
"""

from __future__ import annotations

import contextlib
import inspect
import json
import os
import re
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Dict, Optional

from hermes_constants import get_hermes_home
from ._jsonfile import read_json, say_queue_lock

from utils import atomic_json_write


def _root() -> Path:
    return Path(get_hermes_home()) / "workspace" / "meetings"


def auth_state_path() -> Path:
    return _root() / "auth.json"


def _active_file() -> Path:
    return _root() / ".active.json"


def _read_active() -> Optional[dict[str, Any]]:
    p = _active_file()
    if not p.is_file():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8-sig"))
    except Exception:
        return None


def _write_active(data: dict[str, Any]) -> None:
    atomic_json_write(_active_file(), data)


def _pid_alive(pid: int) -> bool:
    # Not ``os.kill(pid, 0)``: on Windows that can kill the target (bpo-14484).
    from gateway.status import _pid_exists
    return bool(pid) and _pid_exists(pid)


def _kill(pid: int, sig) -> None:
    with contextlib.suppress(ProcessLookupError):
        os.kill(pid, sig)


_NO_ACTIVE = {"ok": False, "reason": "no active meeting"}

# The bot runs as its own interpreter. An installed plugin is not an importable top-level package there, so
# the child mounts this directory as the package ``google_meet_plugin`` (its ``__init__`` is not run: the bot
# needs none of the tool or CLI registration) and runs ``meet_bot`` as ``__main__``.
_BOT_BOOTSTRAP = (
    "import os, runpy, sys, types; "
    "core = os.environ.get('_HERMES_CORE_ROOT', '').strip(); "
    "(core and core not in sys.path and sys.path.insert(0, core)); "
    "pkg = types.ModuleType('google_meet_plugin'); pkg.__path__ = [sys.argv[1]]; "
    "sys.modules['google_meet_plugin'] = pkg; runpy.run_module('google_meet_plugin.meet_bot', run_name='__main__')"
)
_LEGACY_BOT_BOOTSTRAP = (
    "import runpy, sys, types; pkg = types.ModuleType('google_meet_plugin'); pkg.__path__ = [sys.argv[1]]; "
    "sys.modules['google_meet_plugin'] = pkg; runpy.run_module('google_meet_plugin.meet_bot', run_name='__main__')"
)
_PYTHON_RE = re.compile(r"python(?:\d+(?:\.\d+)*)?w?(?:\.exe)?")
_WIN_OS_ENV_KEYS = (
    "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT",
    "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
    "LOCALAPPDATA", "APPDATA", "PROGRAMDATA", "PROGRAMFILES",
    "PROGRAMFILES(X86)", "TEMP", "TMP", "SSL_CERT_FILE", "SSL_CERT_DIR",
)


def _bot_argv() -> list[str]:
    return [sys.executable, "-u", "-P", "-c", _BOT_BOOTSTRAP, str(Path(__file__).resolve().parent)]


def _pid_is_recorded_bot(pid: int, record: dict[str, Any]) -> bool:
    """Whether *pid* is still the bot *record* started, so a pid the OS reused is never signalled."""
    if not _pid_alive(pid):
        return False
    from gateway.status import get_process_start_time

    recorded_start = record.get("pid_start_time")
    if recorded_start is not None:
        return type(recorded_start) is int and get_process_start_time(pid) == recorded_start
    import psutil

    try:
        argv = psutil.Process(pid).cmdline()
    except psutil.Error:
        return False
    if not argv or _PYTHON_RE.fullmatch(Path(argv[0]).name.lower()) is None:
        return False
    pkg_dir = str(Path(__file__).resolve().parent)
    valid_tails = (
        _bot_argv()[1:],
        ["-P", "-c", _BOT_BOOTSTRAP, pkg_dir],
        ["-P", "-c", _LEGACY_BOT_BOOTSTRAP, pkg_dir],
        ["-m", "plugins.google_meet.meet_bot"],
    )
    return argv[1:] in valid_tails


def _plugin_settings() -> dict[str, Any]:
    out: dict[str, Any] = {
        "caption_language": "",
        "stt_url": "http://127.0.0.1:8765/v1/audio/transcriptions",
        "stt_model": "gigaam-v4",
        "language": "ru",
        "tts_url": "http://127.0.0.1:8774/tts",
        "tts_voice": "ru_m5",
        "auto_reply": False,
        "dialogue_model": "",
    }
    try:
        from hermes_cli.config import load_config_readonly
        cfg = load_config_readonly()
        node: Any = cfg
        for key in ("plugins", "entries", "google-meet", "settings"):
            if not isinstance(node, dict):
                node = None
                break
            node = node.get(key)
        if isinstance(node, dict):
            if isinstance(node.get("caption_language"), str):
                out["caption_language"] = node["caption_language"].strip()
            for k in ("stt_url", "stt_model", "language", "tts_url", "tts_voice", "dialogue_model"):
                if isinstance(node.get(k), str) and node[k].strip():
                    out[k] = node[k].strip()
            if isinstance(node.get("auto_reply"), bool):
                out["auto_reply"] = node["auto_reply"]
            elif isinstance(node.get("auto_reply"), str):
                out["auto_reply"] = node["auto_reply"].strip().lower() in {"1", "true", "yes", "on"}
    except Exception:
        pass
    return out


def _caption_language() -> str:
    return str(_plugin_settings().get("caption_language") or "")


def _hermes_core_root() -> str:
    with contextlib.suppress(Exception):
        return str(Path(inspect.getfile(get_hermes_home)).resolve().parent)
    return ""


def start(
    url: str,
    *,
    out_dir: Optional[Path] = None,
    headed: bool = False,
    auth_state: Optional[str] = None,
    guest_name: str = "Hermes Agent",
    duration: Optional[str] = None,
    session_id: Optional[str] = None,
    mode: str = "transcribe",
    realtime_model: Optional[str] = None,
    realtime_voice: Optional[str] = None,
    realtime_instructions: Optional[str] = None,
    realtime_api_key: Optional[str] = None,
    auto_reply: Optional[bool] = None,
    dialogue_prompt: Optional[str] = None,
    dialogue_model: Optional[str] = None,
    language: Optional[str] = None,
    save_participant_wavs: bool = True,
    realtime_backend: Optional[str] = None,
) -> dict[str, Any]:
    """Spawn the meet_bot subprocess for *url*, stopping any running bot first (one active meeting)."""
    from .meet_bot import _is_safe_meet_url, _meeting_id_from_url
    if not _is_safe_meet_url(url):
        return {"ok": False, "error": "refusing: only https://meet.google.com/ URLs are allowed. got: " + repr(url)}
    prior = _read_active()
    if prior and _pid_is_recorded_bot(int(prior.get("pid", 0)), prior):
        stop(reason="replaced by new meet_join")
    meeting_id = _meeting_id_from_url(url)
    out = Path(out_dir) if out_dir else (_root() / meeting_id)
    out.mkdir(parents=True, exist_ok=True)
    for name in (
        "transcript.txt", "transcript.md", "segments.jsonl", "status.json",
        "stop.signal", "flush.signal", "screen_capture.signal", "dialogue_config.json", "say_queue.jsonl",
    ):
        with contextlib.suppress(OSError):
            (out / name).unlink()
    say_q_dir = out / "say_queue"
    if say_q_dir.is_dir():
        for stale_q in say_q_dir.glob("*"):
            with contextlib.suppress(OSError):
                stale_q.unlink()

    settings = _plugin_settings()
    eff_backend = (realtime_backend or os.environ.get("HERMES_MEET_REALTIME_BACKEND") or "local").strip().lower()
    if auto_reply is not None:
        eff_auto_reply = bool(auto_reply)
    elif mode == "realtime" and eff_backend != "openai":
        eff_auto_reply = True
    else:
        eff_auto_reply = bool(settings.get("auto_reply", False))
    eff_dlg_model = (dialogue_model if dialogue_model is not None else str(settings.get("dialogue_model") or "")).strip()

    from tools.environments.local import served_profile_child_env
    env = {
        **served_profile_child_env(),
        "HERMES_MEET_URL": url,
        "HERMES_MEET_OUT_DIR": str(out),
        "HERMES_MEET_GUEST_NAME": guest_name,
        "PYTHONUNBUFFERED": "1",
        "PYTHONIOENCODING": "utf-8",
        "PYTHONUTF8": "1",
    }
    if os.name == "nt":
        for k in _WIN_OS_ENV_KEYS:
            if k not in env and os.environ.get(k):
                env[k] = os.environ[k]
    for pass_k in ("HERMES_STT_POSTPROCESS_URL", "HERMES_STT_POSTPROCESS", "HERMES_CHROMIUM_EXECUTABLE"):
        if os.environ.get(pass_k):
            env[pass_k] = os.environ[pass_k]

    core_root = _hermes_core_root()
    if core_root:
        env["_HERMES_CORE_ROOT"] = core_root
    pp_parts: list[str] = []
    if os.environ.get("PYTHONPATH"):
        pp_parts.extend(p for p in os.environ["PYTHONPATH"].split(os.pathsep) if p)
    if core_root and core_root not in pp_parts:
        pp_parts.append(core_root)
    if pp_parts:
        env["PYTHONPATH"] = os.pathsep.join(pp_parts)

    env["_HERMES_MEET_CAPTION_LANGUAGE"] = str(settings.get("caption_language") or "")
    env["HERMES_MEET_STT_URL"] = str(settings["stt_url"])
    env["HERMES_MEET_STT_MODEL"] = str(settings["stt_model"])
    env["HERMES_MEET_LANGUAGE"] = language if language is not None else str(settings["language"])
    env["HERMES_MEET_TTS_URL"] = str(settings["tts_url"])
    env["HERMES_MEET_TTS_VOICE"] = str(realtime_voice or settings["tts_voice"])
    env["HERMES_MEET_SAVE_WAVS"] = "1" if save_participant_wavs else "0"
    env["HERMES_MEET_REALTIME_BACKEND"] = eff_backend
    env["HERMES_MEET_AUTO_REPLY"] = "1" if eff_auto_reply else "0"

    eff_prompt = dialogue_prompt if dialogue_prompt is not None else (realtime_instructions if eff_backend != "openai" else None)
    for value, var in (
        (headed and "1", "HERMES_MEET_HEADED"),
        (auth_state, "HERMES_MEET_AUTH_STATE"),
        (duration, "HERMES_MEET_DURATION"),
        (mode, "HERMES_MEET_MODE"),
        (realtime_model, "HERMES_MEET_REALTIME_MODEL"),
        (realtime_voice, "HERMES_MEET_REALTIME_VOICE"),
        (realtime_instructions, "HERMES_MEET_REALTIME_INSTRUCTIONS"),
        (eff_prompt, "HERMES_MEET_DIALOGUE_PROMPT"),
        (eff_dlg_model, "HERMES_MEET_DIALOGUE_MODEL"),
    ):
        if value:
            env[var] = value

    if not realtime_api_key:
        from agent.secret_scope import get_secret
        realtime_api_key = get_secret("HERMES_MEET_REALTIME_KEY") or get_secret("OPENAI_API_KEY")
    if realtime_api_key:
        env["HERMES_MEET_REALTIME_KEY"] = realtime_api_key
    log_path = out / "bot.log"
    popen_kwargs: dict[str, Any] = {}
    if os.name == "nt":
        popen_kwargs["creationflags"] = (
            getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0)
        )
    else:
        popen_kwargs["start_new_session"] = True
        popen_kwargs["close_fds"] = True
    with open(log_path, "ab", buffering=0) as log_fh:
        proc = subprocess.Popen(_bot_argv(),
                                stdin=subprocess.DEVNULL,
                                stdout=log_fh, stderr=subprocess.STDOUT, env=env, **popen_kwargs)
    from gateway.status import get_process_start_time
    record = {"pid": proc.pid, "pid_start_time": get_process_start_time(proc.pid),
              "meeting_id": meeting_id, "out_dir": str(out), "url": url,
              "started_at": time.time(), "session_id": session_id, "log_path": str(log_path),
              "mode": mode, "realtime_backend": eff_backend, "auto_reply": eff_auto_reply}
    _write_active(record)
    return {"ok": True, **record}


def status() -> dict[str, Any]:
    """Return the current meeting state, or ``{"ok": False, "reason": ...}``."""
    active = _read_active()
    if not active:
        return dict(_NO_ACTIVE)
    pid = int(active.get("pid", 0))
    alive = _pid_is_recorded_bot(pid, active) if pid else False

    status_path = Path(active.get("out_dir", "")) / "status.json"
    bot_status: dict[str, Any] = {}
    if status_path.is_file():
        try:
            bot_status = json.loads(status_path.read_text(encoding="utf-8-sig"))
        except Exception:
            pass

    return {
        "ok": True,
        "alive": alive,
        "pid": pid,
        "meetingId": active.get("meeting_id"),
        "url": active.get("url"),
        "startedAt": active.get("started_at"),
        "outDir": active.get("out_dir"),
        "sessionId": active.get("session_id"),
        **bot_status,
    }


def _request_live_flush(active: dict[str, Any], out_dir: Path, timeout: float = 2.0) -> None:
    """If the bot is actively in-call, trigger an immediate WebAudio + STT flush before reading."""
    pid = int(active.get("pid") or 0)
    if not pid or not _pid_is_recorded_bot(pid, active):
        return
    st_before = read_json(out_dir / "status.json")
    if not isinstance(st_before, dict) or not st_before.get("inCall") or st_before.get("exited"):
        return
    req_ts = time.time()
    flush_sig = out_dir / "flush.signal"
    try:
        flush_sig.write_text(f"{req_ts:.6f}\n", encoding="utf-8")
    except OSError:
        return
    deadline = req_ts + timeout
    while time.time() < deadline:
        st_now = read_json(out_dir / "status.json")
        st_dict = st_now if isinstance(st_now, dict) else {}
        ack_ts = float(st_dict.get("flushAckAt") or 0.0)
        pending = int(st_dict.get("utterancesPending") or 0)
        if not flush_sig.exists() and ack_ts >= (req_ts - 0.05) and pending == 0:
            break
        if st_dict.get("exited"):
            break
        time.sleep(0.04)


def transcript(
    last: Optional[int] = None,
    *,
    fmt: str = "dialogue",
    speaker: Optional[str] = None,
    flush_live: bool = True,
) -> dict[str, Any]:
    """Read the current transcript (flushing live WebAudio buffers first when in-call)."""
    active = _read_active()
    if not active:
        return dict(_NO_ACTIVE)
    out_dir = Path(active.get("out_dir", ""))
    if flush_live and out_dir.is_dir():
        _request_live_flush(active, out_dir)
    meeting_id = active.get("meeting_id")
    speaker_needle = (speaker or "").strip().lower()

    if fmt == "markdown":
        md_path = out_dir / "transcript.md"
        text = md_path.read_text(encoding="utf-8-sig", errors="replace") if md_path.is_file() else ""
        return {
            "ok": True,
            "meetingId": meeting_id,
            "format": "markdown",
            "markdown": text,
            "path": str(md_path),
        }

    if fmt == "segments":
        seg_path = out_dir / "segments.jsonl"
        segs: list[dict[str, Any]] = []
        if seg_path.is_file():
            for raw in seg_path.read_text(encoding="utf-8-sig", errors="replace").splitlines():
                if not raw.strip():
                    continue
                with contextlib.suppress(ValueError):
                    obj = json.loads(raw)
                    if isinstance(obj, dict):
                        if not speaker_needle or speaker_needle in str(obj.get("speaker", "")).lower():
                            segs.append(obj)
        return {
            "ok": True,
            "meetingId": meeting_id,
            "format": "segments",
            "total": len(segs),
            "segments": segs[-last:] if last else segs,
            "path": str(seg_path),
        }

    tp = out_dir / "transcript.txt"
    if not tp.is_file():
        return {
            "ok": True,
            "meetingId": meeting_id,
            "lines": [],
            "total": 0,
            "path": str(tp),
        }
    text = tp.read_text(encoding="utf-8-sig", errors="replace")
    all_lines = [ln for ln in text.splitlines() if ln.strip()]
    if speaker_needle:
        all_lines = [
            ln for ln in all_lines
            if "] " in ln and speaker_needle in ln.split("] ", 1)[1].split(":", 1)[0].lower()
        ]
    return {
        "ok": True,
        "meetingId": meeting_id,
        "lines": all_lines[-last:] if last else all_lines,
        "total": len(all_lines),
        "path": str(tp),
        "markdownPath": str(out_dir / "transcript.md"),
        "participantsAudioDir": str(out_dir / "participants"),
    }


def enqueue_say(text: str) -> dict[str, Any]:
    """Append a ``say`` request to ``<out_dir>/say_queue.jsonl`` (works in any active session)."""
    text = (text or "").strip()
    if not text:
        return {"ok": False, "reason": "text is required"}
    active = _read_active()
    if not active:
        return dict(_NO_ACTIVE)
    out_dir = Path(active.get("out_dir", ""))
    if not out_dir.is_dir():
        return {"ok": False, "reason": f"out_dir missing: {out_dir}"}
    queue_path = out_dir / "say_queue.jsonl"
    entry = {"id": uuid.uuid4().hex[:12], "text": text}
    with say_queue_lock(queue_path), queue_path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    return {"ok": True, "meetingId": active.get("meeting_id"), "enqueued_id": entry["id"],
            "queue_path": str(queue_path)}


def say(
    text: str,
    *,
    voice: Optional[str] = None,
    wait_finish: bool = False,
    timeout: float = 35.0,
) -> dict[str, Any]:
    """Speak *text* aloud in the active Meet call via local TeraTTS v2 + WebAudio virtual mic."""
    clean_text = (text or "").strip()
    if not clean_text:
        return {"ok": False, "error": "text is required"}
    active = _read_active()
    if not active:
        return dict(_NO_ACTIVE)
    if active.get("realtime_backend") == "openai":
        return enqueue_say(clean_text)
    pid = int(active.get("pid", 0))
    if not _pid_is_recorded_bot(pid, active):
        return {"ok": False, "error": "Meet bot process is not running"}
    out_dir_raw = active.get("out_dir")
    if not out_dir_raw:
        return {"ok": False, "error": "active meeting record missing out_dir"}
    out_dir = Path(out_dir_raw)
    st = read_json(out_dir / "status.json")
    st_dict = st if isinstance(st, dict) else {}
    if not st_dict.get("inCall") or st_dict.get("exited"):
        return {
            "ok": False,
            "error": "Meet bot is not in call yet — wait until status reports inCall=true",
            "inCall": bool(st_dict.get("inCall")),
            "lobbyWaiting": bool(st_dict.get("lobbyWaiting")),
        }

    req_id = max(int(time.time() * 1000), int(st_dict.get("lastSayAckId") or 0) + 1)
    say_dir = out_dir / "say_queue"
    say_dir.mkdir(parents=True, exist_ok=True)
    req_path = say_dir / f"{req_id:015d}.json"
    atomic_json_write(
        req_path,
        {"id": req_id, "text": clean_text, "voice": (voice or "").strip()},
    )

    deadline = time.time() + max(2.0, timeout)
    while time.time() < deadline:
        if not _pid_is_recorded_bot(pid, active):
            return {"ok": False, "error": "Meet bot exited while speaking"}
        cur = read_json(out_dir / "status.json")
        cur_d = cur if isinstance(cur, dict) else {}
        ack_id = int(cur_d.get("lastSayAckId") or 0)
        if ack_id >= req_id:
            err = cur_d.get("lastSayError")
            if err:
                return {
                    "ok": False,
                    "error": str(err),
                    "meetingId": active.get("meeting_id"),
                }
            dur_s = float(cur_d.get("lastSayDurationSec") or 0.0)
            if wait_finish:
                fin_deadline = time.time() + max(3.0, dur_s + 4.0)
                while time.time() < fin_deadline:
                    c2 = read_json(out_dir / "status.json")
                    c2_d = c2 if isinstance(c2, dict) else {}
                    if c2_d.get("exited") or c2_d.get("micState") != "speaking":
                        cur_d = c2_d
                        break
                    time.sleep(0.08)
            return {
                "ok": True,
                "meetingId": active.get("meeting_id"),
                "spoken": clean_text,
                "durationSec": dur_s,
                "ttsBackend": cur_d.get("ttsBackend"),
                "micState": cur_d.get("micState"),
                "utterancesSpoken": cur_d.get("utterancesSpoken"),
            }
        time.sleep(0.05)

    return {
        "ok": False,
        "error": "Timed out waiting for Meet bot to start speech playback",
        "meetingId": active.get("meeting_id"),
    }


def set_dialogue(
    *,
    enabled: bool,
    system_prompt: Optional[str] = None,
    voice: Optional[str] = None,
    model: Optional[str] = None,
) -> dict[str, Any]:
    """Hot-toggle or reconfigure continuous real-time voice dialogue on the active Meet call."""
    active = _read_active()
    if not active:
        return dict(_NO_ACTIVE)
    pid = int(active.get("pid", 0))
    if not _pid_is_recorded_bot(pid, active):
        return {"ok": False, "error": "Meet bot process is not running"}
    out_dir_raw = active.get("out_dir")
    if not out_dir_raw:
        return {"ok": False, "error": "active meeting record missing out_dir"}
    out_dir = Path(out_dir_raw)
    cfg_path = out_dir / "dialogue_config.json"
    cur_cfg = read_json(cfg_path)
    payload: dict[str, Any] = dict(cur_cfg) if isinstance(cur_cfg, dict) else {}
    payload["enabled"] = bool(enabled)
    if enabled:
        payload["standby"] = False
    if system_prompt is not None:
        payload["system_prompt"] = system_prompt
    if voice:
        payload["voice"] = voice.strip()
    if model is not None:
        payload["model"] = model.strip()
    payload["updatedAt"] = time.time()
    atomic_json_write(cfg_path, payload)

    deadline = time.time() + 1.6
    last_st: dict[str, Any] = {}
    while time.time() < deadline:
        st = read_json(out_dir / "status.json")
        if isinstance(st, dict):
            last_st = st
            if st.get("autoReply") is bool(enabled):
                break
        time.sleep(0.05)
    return {
        "ok": True,
        "meetingId": active.get("meeting_id"),
        "autoReply": bool(last_st.get("autoReply", enabled)),
        "dialogueStandby": bool(last_st.get("dialogueStandby", False)),
        "dialogueModel": last_st.get("dialogueModel") or payload.get("model") or "auto",
        "voice": payload.get("voice") or _plugin_settings().get("tts_voice"),
    }


def screens(
    *,
    last: Optional[int] = None,
    unique_only: bool = True,
    capture_now: bool = False,
) -> dict[str, Any]:
    """Return captured screen-share keyframes (Tier-2 inspection paths) for the active Meet call."""
    from .screen_capture import read_screen_frames

    active = _read_active()
    if not active:
        return dict(_NO_ACTIVE)
    out_dir_raw = active.get("out_dir")
    if not out_dir_raw:
        return {"ok": False, "error": "active meeting record missing out_dir"}
    out_dir = Path(out_dir_raw)
    pid = int(active.get("pid", 0))
    alive = _pid_is_recorded_bot(pid, active)
    if capture_now and alive:
        st_before = read_json(out_dir / "status.json")
        prev_ack = float((st_before or {}).get("screenCaptureAckAt") or 0.0) if isinstance(st_before, dict) else 0.0
        with contextlib.suppress(OSError):
            (out_dir / "screen_capture.signal").write_text(str(time.time()), encoding="utf-8")
        deadline = time.time() + 2.2
        while time.time() < deadline:
            cur = read_json(out_dir / "status.json")
            if isinstance(cur, dict) and float(cur.get("screenCaptureAckAt") or 0.0) > prev_ack:
                break
            time.sleep(0.06)
    st_now = read_json(out_dir / "status.json")
    st_d = st_now if isinstance(st_now, dict) else {}
    frames = read_screen_frames(out_dir, last=last, unique_only=unique_only)
    return {
        "ok": True,
        "meetingId": active.get("meeting_id"),
        "alive": alive,
        "screenShareActive": bool(st_d.get("screenShareActive", False)),
        "screenPresenter": st_d.get("screenPresenter"),
        "screensDir": str(out_dir / "screens"),
        "count": len(frames),
        "latestFrame": frames[-1] if frames else st_d.get("lastScreenFrame"),
        "frames": frames,
    }


def _terminate_child_tree_win32(pid: int) -> None:
    """Best-effort cleanup of Playwright/Chromium child processes on Windows before hard-killing the bot."""
    with contextlib.suppress(Exception):
        import psutil
        for child in psutil.Process(pid).children(recursive=True):
            with contextlib.suppress(Exception):
                child.kill()


def stop(*, reason: str = "requested") -> dict[str, Any]:
    """Gracefully stop the active bot (file sentinel on Windows, SIGTERM on POSIX; force-kill after timeout)."""
    active = _read_active()
    if not active:
        return dict(_NO_ACTIVE)
    pid = int(active.get("pid", 0))
    out_dir = active.get("out_dir")
    out_path = Path(out_dir) if out_dir else None
    stop_file = (out_path / "stop.signal") if (out_path and out_path.is_dir()) else None
    if _pid_is_recorded_bot(pid, active):
        if stop_file is not None:
            with contextlib.suppress(OSError):
                stop_file.write_text(reason, encoding="utf-8")
        if os.name == "nt" and stop_file is not None:
            for _ in range(16):
                if not _pid_is_recorded_bot(pid, active):
                    break
                time.sleep(0.5)
            else:
                if _pid_is_recorded_bot(pid, active):
                    _terminate_child_tree_win32(pid)
                    _kill(pid, signal.SIGTERM)
        else:
            _kill(pid, signal.SIGTERM)
            for _ in range(20):
                if not _pid_is_recorded_bot(pid, active):
                    break
                time.sleep(0.5)
            else:
                if _pid_is_recorded_bot(pid, active):
                    if os.name == "nt":
                        _terminate_child_tree_win32(pid)
                    _kill(pid, getattr(signal, "SIGKILL", signal.SIGTERM))
    if stop_file is not None:
        with contextlib.suppress(OSError):
            stop_file.unlink(missing_ok=True)
    _active_file().unlink(missing_ok=True)
    return {"ok": True, "reason": reason, "meetingId": active.get("meeting_id"),
            "transcriptPath": str(Path(out_dir) / "transcript.txt") if out_dir else None}
