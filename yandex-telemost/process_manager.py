"""Subprocess lifecycle manager for the yandex-telemost bot (Windows, Linux, macOS)."""

from __future__ import annotations

import contextlib
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Optional

from hermes_constants import get_hermes_home

from ._jsonfile import atomic_write_json, read_json

_NO_ACTIVE = {"ok": False, "reason": "no active Telemost meeting"}

_BOT_BOOTSTRAP = (
    "import runpy, sys, types; pkg = types.ModuleType('yandex_telemost_plugin'); pkg.__path__ = [sys.argv[1]]; "
    "sys.modules['yandex_telemost_plugin'] = pkg; "
    "runpy.run_module('yandex_telemost_plugin.telemost_bot', run_name='__main__')"
)

_PASSTHROUGH_ENV_KEYS = (
    "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC",
    "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH",
    "LOCALAPPDATA", "APPDATA", "PROGRAMDATA", "PROGRAMFILES",
    "TEMP", "TMP", "TMPDIR", "PYTHONPATH", "VIRTUAL_ENV", "CONDA_PREFIX",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE",
    "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR",
    "HERMES_STT_POSTPROCESS_URL", "HERMES_STT_POSTPROCESS", "HERMES_STT_POSTPROCESS_TIMEOUT",
    "HERMES_CHROMIUM_EXECUTABLE",
    "_HERMES_TELEMOST_ALLOW_LOCAL_TEST_URL",
)


def _root() -> Path:
    return Path(get_hermes_home()) / "workspace" / "telemost"


def auth_state_path() -> Path:
    return _root() / "auth.json"


def _active_file() -> Path:
    return _root() / ".active.json"


def _read_active() -> Optional[dict[str, Any]]:
    data = read_json(_active_file())
    return data if isinstance(data, dict) else None


def _write_active(data: dict[str, Any]) -> None:
    atomic_write_json(_active_file(), data)


def _bot_argv() -> list[str]:
    return [sys.executable, "-u", "-P", "-c", _BOT_BOOTSTRAP, str(Path(__file__).resolve().parent)]


def _pid_fingerprint(pid: int) -> Optional[int]:
    if not pid or pid <= 0:
        return None
    try:
        import psutil
        return int(psutil.Process(pid).create_time() * 1000)
    except Exception:
        return None


def _pid_is_recorded_bot(pid: int, record: dict[str, Any]) -> bool:
    if not pid or pid <= 0:
        return False
    try:
        import psutil
        if not psutil.pid_exists(pid):
            return False
        recorded_fp = record.get("pid_create_ms")
        if isinstance(recorded_fp, int):
            live_fp = _pid_fingerprint(pid)
            return live_fp is not None and abs(live_fp - recorded_fp) <= 1000
        cmdline = psutil.Process(pid).cmdline()
        return bool(cmdline and cmdline[1:] == _bot_argv()[1:])
    except Exception:
        return False


def _plugin_settings() -> dict[str, str]:
    out = {
        "stt_url": "http://127.0.0.1:8765/v1/audio/transcriptions",
        "stt_model": "gigaam-v4",
        "language": "ru",
        "tts_url": "http://127.0.0.1:8774/tts",
        "tts_voice": "ru_m5",
    }
    try:
        from hermes_cli.config import load_config_readonly
        cfg = load_config_readonly()
        node: Any = cfg
        for k in ("plugins", "entries", "yandex-telemost", "settings"):
            node = node.get(k) if isinstance(node, dict) else None
        if isinstance(node, dict):
            for k in ("stt_url", "stt_model", "language", "tts_url", "tts_voice"):
                if isinstance(node.get(k), str) and node[k].strip():
                    out[k] = node[k].strip()
    except Exception:
        pass
    return out


def start(
    url: str,
    *,
    out_dir: Optional[Path] = None,
    headed: bool = False,
    auth_state: Optional[str] = None,
    guest_name: str = "Hermes Agent",
    duration: Optional[str] = None,
    language: Optional[str] = None,
    save_participant_wavs: bool = True,
    session_id: Optional[str] = None,
) -> dict[str, Any]:
    """Spawn the detached Telemost bot subprocess for *url*."""
    from .telemost_bot import is_safe_telemost_url, meeting_id_from_url

    if not is_safe_telemost_url(url):
        return {
            "ok": False,
            "error": f"refusing: only https://telemost.yandex.ru/j/... URLs are allowed. got: {url!r}",
        }
    prior = _read_active()
    if prior and _pid_is_recorded_bot(int(prior.get("pid", 0)), prior):
        stop(reason="replaced by new telemost_join")

    meeting_id = meeting_id_from_url(url)
    out = Path(out_dir) if out_dir else (_root() / meeting_id)
    out.mkdir(parents=True, exist_ok=True)
    for stale in ("transcript.txt", "transcript.md", "segments.jsonl", "status.json", "stop.signal", "flush.signal"):
        with contextlib.suppress(OSError):
            (out / stale).unlink()
    say_q_dir = out / "say_queue"
    if say_q_dir.is_dir():
        for stale_q in say_q_dir.glob("*"):
            with contextlib.suppress(OSError):
                stale_q.unlink()

    settings = _plugin_settings()
    env: dict[str, str] = {
        k: os.environ[k] for k in _PASSTHROUGH_ENV_KEYS if os.environ.get(k)
    }
    env["HERMES_HOME"] = str(get_hermes_home())
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["HERMES_TELEMOST_URL"] = url
    env["HERMES_TELEMOST_OUT_DIR"] = str(out)
    env["HERMES_TELEMOST_GUEST_NAME"] = guest_name
    env["HERMES_TELEMOST_STT_URL"] = settings["stt_url"]
    env["HERMES_TELEMOST_STT_MODEL"] = settings["stt_model"]
    env["HERMES_TELEMOST_LANGUAGE"] = (language if language is not None else settings["language"])
    env["HERMES_TELEMOST_TTS_URL"] = settings["tts_url"]
    env["HERMES_TELEMOST_TTS_VOICE"] = settings["tts_voice"]
    env["HERMES_TELEMOST_SAVE_WAVS"] = "1" if save_participant_wavs else "0"
    if headed:
        env["HERMES_TELEMOST_HEADED"] = "1"
    if auth_state:
        env["HERMES_TELEMOST_AUTH_STATE"] = auth_state
    if duration:
        env["HERMES_TELEMOST_DURATION"] = duration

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
        proc = subprocess.Popen(
            _bot_argv(),
            stdin=subprocess.DEVNULL,
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            env=env,
            **popen_kwargs,
        )
    record = {
        "pid": proc.pid,
        "pid_create_ms": _pid_fingerprint(proc.pid),
        "meeting_id": meeting_id,
        "out_dir": str(out),
        "url": url,
        "started_at": time.time(),
        "session_id": session_id,
        "log_path": str(log_path),
    }
    _write_active(record)
    return {"ok": True, **record}


def status() -> dict[str, Any]:
    active = _read_active()
    if not active:
        return dict(_NO_ACTIVE)
    pid = int(active.get("pid", 0))
    alive = _pid_is_recorded_bot(pid, active)
    out_dir = Path(active.get("out_dir", ""))
    bot_status = read_json(out_dir / "status.json")
    if not isinstance(bot_status, dict):
        bot_status = {}
    return {
        "ok": True,
        **bot_status,
        "alive": alive,
        "pid": pid,
        "botPid": bot_status.get("pid", pid),
        "meetingId": active.get("meeting_id"),
        "url": active.get("url"),
        "startedAt": active.get("started_at"),
        "outDir": active.get("out_dir"),
        "sessionId": active.get("session_id"),
    }


def _request_live_flush(active: dict[str, Any], out_dir: Path, timeout: float = 2.0) -> None:
    """If the bot is actively in-call, trigger an immediate WebAudio + STT flush before reading."""
    pid = int(active.get("pid") or 0)
    if not _pid_is_recorded_bot(pid, active):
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
    *,
    last: Optional[int] = None,
    fmt: str = "dialogue",
    speaker: Optional[str] = None,
    flush_live: bool = True,
) -> dict[str, Any]:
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
    lines: list[str] = []
    if tp.is_file():
        lines = [
            ln for ln in tp.read_text(encoding="utf-8-sig", errors="replace").splitlines() if ln.strip()
        ]
        if speaker_needle:
            lines = [
                ln for ln in lines
                if "] " in ln and speaker_needle in ln.split("] ", 1)[1].split(":", 1)[0].lower()
            ]
    return {
        "ok": True,
        "meetingId": meeting_id,
        "format": "dialogue",
        "lines": lines[-last:] if last else lines,
        "total": len(lines),
        "path": str(tp),
        "markdownPath": str(out_dir / "transcript.md"),
        "participantsAudioDir": str(out_dir / "participants"),
    }


def _kill_tree_best_effort(pid: int) -> None:
    with contextlib.suppress(Exception):
        import psutil
        proc = psutil.Process(pid)
        for child in proc.children(recursive=True):
            with contextlib.suppress(Exception):
                child.kill()
        proc.kill()


def stop(*, reason: str = "requested") -> dict[str, Any]:
    """Gracefully signal the bot to flush final utterances, leave Telemost, and exit."""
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
        if os.name != "nt":
            with contextlib.suppress(ProcessLookupError, OSError):
                os.kill(pid, signal.SIGTERM)
        # Give up to 15s so in-flight utterances finish transcribing through STT
        for _ in range(30):
            if not _pid_is_recorded_bot(pid, active):
                break
            time.sleep(0.5)
        else:
            if _pid_is_recorded_bot(pid, active):
                _kill_tree_best_effort(pid)

    if stop_file is not None:
        with contextlib.suppress(OSError):
            stop_file.unlink(missing_ok=True)
    _active_file().unlink(missing_ok=True)

    wavs: dict[str, Any] = {}
    if out_path and (out_path / "status.json").is_file():
        st = read_json(out_path / "status.json")
        if isinstance(st, dict) and isinstance(st.get("participantWavs"), dict):
            wavs = st["participantWavs"]
    return {
        "ok": True,
        "reason": reason,
        "meetingId": active.get("meeting_id"),
        "transcriptPath": str(out_path / "transcript.txt") if out_path else None,
        "markdownPath": str(out_path / "transcript.md") if out_path else None,
        "participantWavs": wavs,
    }


def say(
    text: str,
    *,
    voice: Optional[str] = None,
    wait_finish: bool = False,
    timeout: float = 35.0,
) -> dict[str, Any]:
    """Enqueue *text* to be synthesized and spoken aloud in the active Telemost meeting."""
    clean_text = (text or "").strip()
    if not clean_text:
        return {"ok": False, "error": "text is required"}
    active = _read_active()
    if not active:
        return dict(_NO_ACTIVE)
    pid = int(active.get("pid", 0))
    if not _pid_is_recorded_bot(pid, active):
        return {"ok": False, "error": "Telemost bot process is not running"}
    out_dir_raw = active.get("out_dir")
    if not out_dir_raw:
        return {"ok": False, "error": "active meeting record missing out_dir"}
    out_dir = Path(out_dir_raw)
    st = read_json(out_dir / "status.json")
    st_dict = st if isinstance(st, dict) else {}
    if not st_dict.get("inCall") or st_dict.get("exited"):
        return {
            "ok": False,
            "error": "Telemost bot is not in call yet — wait until status reports inCall=true",
            "inCall": bool(st_dict.get("inCall")),
            "lobbyWaiting": bool(st_dict.get("lobbyWaiting")),
        }

    req_id = max(int(time.time() * 1000), int(st_dict.get("lastSayAckId") or 0) + 1)
    say_dir = out_dir / "say_queue"
    say_dir.mkdir(parents=True, exist_ok=True)
    req_path = say_dir / f"{req_id:015d}.json"
    atomic_write_json(
        req_path,
        {"id": req_id, "text": clean_text, "voice": (voice or "").strip()},
    )

    deadline = time.time() + max(2.0, timeout)
    while time.time() < deadline:
        if not _pid_is_recorded_bot(pid, active):
            return {"ok": False, "error": "Telemost bot exited while speaking"}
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
        "error": "Timed out waiting for Telemost bot to start speech playback",
        "meetingId": active.get("meeting_id"),
    }
