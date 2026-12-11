"""Google Meet bot — Playwright + WebRTC per-speaker GigaAM-v4 STT, WebAudio TeraTTS v2, & live dialogue.

Standalone subprocess spawned by ``process_manager.py``; configured via ``HERMES_MEET_*`` env,
status + transcripts + per-speaker WAVs written under ``$HERMES_MEET_OUT_DIR`` (filesystem IPC).
"""

from __future__ import annotations

import base64
import collections
import concurrent.futures
import contextlib
import json
import os
import platform
import queue
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable, Optional
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from hermes_cli.browser_runtime import chromium_executable
from utils import atomic_json_write

from ._jsonfile import read_json, say_queue_lock
from .dialogue_engine import (
    DialogueResponder,
    compute_coalesce_delay,
    is_echo_of_spoken,
    is_meaningful_utterance,
)
from .stt_pipeline import (
    DialogueTranscriptStore,
    ParticipantAudioArchive,
    SttTranscriber,
    UtteranceSegment,
    probe_stt_services,
    synthesize_speech_wav,
    warmup_tts,
)
from .screen_capture import ScreenShareArchive, build_screen_capture_js
from .webrtc_injector import build_webrtc_init_script

# Short three-segment code, a lookup URL, or /new. Anything else is rejected.
MEET_URL_RE = re.compile(
    r"^https://meet\.google\.com/([a-z0-9]{3,}-[a-z0-9]{3,}-[a-z0-9]{3,}|lookup/[^/?#]+|new)"
    r"(?:[/?#].*)?$")

_FFMPEG_MISSING = "ffmpeg not found — install via `brew install ffmpeg` for realtime on macOS"

_STEALTH_INIT_JS = r"""
(() => {
  try {
    Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => undefined });
  } catch (_e) {}
})();
"""


def _log(msg: str) -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    sys.stdout.write(f"[{ts}] [meet_bot] {msg}\n")
    sys.stdout.flush()


def _is_safe_meet_url(url: str) -> bool:
    """True if *url* is a Google Meet URL we're willing to navigate to."""
    if not isinstance(url, str):
        return False
    clean = url.strip()
    if os.environ.get("_HERMES_MEET_ALLOW_LOCAL_TEST_URL") == "1" and clean.startswith(
        ("http://127.0.0.1:", "http://localhost:")
    ):
        return True
    return bool(MEET_URL_RE.match(clean))


def _force_english_ui(url: str) -> str:
    """*url* with Google's ``hl=en``, so Meet renders its English UI whatever the browser or account
    locale: every label this bot matches (join buttons, waiting room, denial, leave, captions) is English.
    Caption language is a separate, per-participant Meet setting and is not affected."""
    parts = urlsplit(url)
    query = dict(parse_qsl(parts.query))
    query["hl"] = "en"
    return urlunsplit(parts._replace(query=urlencode(query)))


def _meeting_id_from_url(url: str) -> str:
    """3-segment meeting code, or a timestamped id for ``/lookup/...`` and ``/new``."""
    m = re.search(r"meet\.google\.com/([a-z0-9]{3,}-[a-z0-9]{3,}-[a-z0-9]{3,})", url or "")
    return m.group(1) if m else f"meet-{int(time.time())}"


def _quiet(fn, *args, **kwargs):
    """Call *fn*, swallowing any exception (best-effort teardown steps)."""
    try:
        return fn(*args, **kwargs)
    except Exception:
        return None


def _resolve_browser_executable() -> Optional[str]:
    """Prefer explicit override, then system Google Chrome (avoids Meet anti-bot rejection), then bundled Chromium."""
    override = os.environ.get("HERMES_CHROMIUM_EXECUTABLE", "").strip()
    if override and Path(override).is_file():
        return override

    sys_name = platform.system().lower()
    candidates: list[Path] = []
    if sys_name == "windows":
        candidates.extend([
            Path("C:/Program Files/Google/Chrome/Application/chrome.exe"),
            Path("C:/Program Files (x86)/Google/Chrome/Application/chrome.exe"),
        ])
        local_app = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app:
            candidates.append(Path(local_app) / "Google" / "Chrome" / "Application" / "chrome.exe")
    elif sys_name == "darwin":
        candidates.append(Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"))
    else:
        for bin_name in ("google-chrome", "google-chrome-stable"):
            found = shutil.which(bin_name)
            if found and Path(found).is_file():
                return found

    for cand in candidates:
        if cand.is_file():
            return str(cand)

    bundled = _quiet(chromium_executable)
    return str(bundled) if bundled else None


def _build_chrome_args(*, headed: bool, legacy_openai_rt: bool = False) -> list[str]:
    """Build Chrome launch flags for WebRTC/WebAudio stability and offscreen background anti-bot operation."""
    args = [
        "--use-fake-ui-for-media-stream",
        "--autoplay-policy=no-user-gesture-required",
        "--disable-blink-features=AutomationControlled",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--disable-features=CalculateNativeWinOcclusion",
    ]
    if not legacy_openai_rt:
        args.insert(1, "--use-fake-device-for-media-stream")
    if not headed:
        args.extend([
            "--window-position=-32000,-32000",
            "--window-size=1280,800",
            "--disable-audio-output",
        ])
    return args


def _launch_browser(pw, cfg: SimpleNamespace, *, legacy_openai_rt: bool = False):
    """Launch Chrome/Chromium with ``headless=False`` (offscreen when ``not cfg.headed``) so Google Meet
    never trips its headless anti-bot gate; falls back to ``headless=True`` only when no GUI display exists."""
    exe = _resolve_browser_executable()
    chrome_args = _build_chrome_args(
        headed=bool(getattr(cfg, "headed", False)),
        legacy_openai_rt=legacy_openai_rt,
    )
    launch_kw: dict[str, Any] = {
        "args": chrome_args,
        "ignore_default_args": ["--enable-automation"],
    }
    if exe:
        launch_kw["executable_path"] = exe
    else:
        launch_kw["channel"] = "chromium"

    try:
        return pw.chromium.launch(headless=False, **launch_kw)
    except Exception as first_exc:
        if getattr(cfg, "headed", False):
            raise
        _log(f"Offscreen headed launch failed ({first_exc}); falling back to headless=True")
        fallback_args = [a for a in chrome_args if not a.startswith("--window-position=")]
        fallback_kw = {**launch_kw, "args": fallback_args}
        return pw.chromium.launch(headless=True, **fallback_kw)


# status.json keys in file order -> _BotState attribute + initial value.
_STATUS_FIELDS = (
    ("meetingId", "meeting_id", None), ("url", "url", None), ("inCall", "in_call", False),
    ("captioning", "captioning", False), ("captionsEnabledAttempted", "captions_enabled_attempted", False),
    ("captionsOn", "captions_on", False),
    ("lobbyWaiting", "lobby_waiting", False), ("joinAttemptedAt", "join_attempted_at", None),
    ("joinedAt", "joined_at", None), ("lastCaptionAt", "last_caption_at", None),
    ("transcriptLines", "transcript_lines", 0), ("transcriptPath", "transcript_path", None),
    ("error", "error", None), ("exited", "exited", False), ("pid", None, None),
    # realtime telemetry
    ("realtime", "realtime", False), ("realtimeReady", "realtime_ready", False),
    ("realtimeDevice", "realtime_device", None), ("audioBytesOut", "audio_bytes_out", 0),
    ("lastAudioOutAt", "last_audio_out_at", None), ("lastBargeInAt", "last_barge_in_at", None),
    ("leaveReason", "leave_reason", None), ("micState", "mic_state", None),
    ("captionLanguage", "caption_language", None), ("captionLanguageError", "caption_language_error", None),
    # WebRTC per-speaker STT, TeraTTS v2 & live dialogue telemetry
    ("participants", "participants", None), ("activeTracks", "active_tracks", 0),
    ("remoteSpeaking", "remote_speaking", False),
    ("utterancesQueued", "utterances_queued", 0), ("utterancesPending", "utterances_pending", 0),
    ("utterancesTranscribed", "utterances_transcribed", 0), ("utterancesSpoken", "utterances_spoken", 0),
    ("sttBackend", "stt_backend", None), ("ttsBackend", "tts_backend", None),
    ("participantWavs", "participant_wavs", None), ("flushAckAt", "flush_ack_at", None),
    ("lastSayAckId", "last_say_ack_id", 0), ("lastSayError", "last_say_error", None),
    ("lastSayDurationSec", "last_say_duration_sec", None),
    ("lastSpokenAt", "last_spoken_at", None), ("lastSpokenText", "last_spoken_text", None),
    ("autoReply", "auto_reply", False), ("dialogueStandby", "dialogue_standby", False),
    ("dialogueModel", "dialogue_model", None), ("dialogueBackend", "dialogue_backend", None),
    ("dialogueWarmup", "dialogue_warmup", None),
    ("dialogueTurns", "dialogue_turns", 0), ("dialogueReplies", "dialogue_replies", 0),
    ("lastDialogueReply", "last_dialogue_reply", None),
    ("lastSpeechEndToFirstAudioMs", "last_speech_end_to_first_audio_ms", None),
    ("lastSttLatencyMs", "last_stt_latency_ms", None),
    ("lastLlmFirstSentenceMs", "last_llm_first_sentence_ms", None),
    ("lastTtsFirstChunkMs", "last_tts_first_chunk_ms", None),
    ("lastReplyLatencyMs", "last_reply_latency_ms", None),
    ("lastBargeInStopLatencyMs", "last_barge_in_stop_latency_ms", None),
    # Event-driven screen-share capture (0 FPS while idle, dHash dedup)
    ("screenShareActive", "screen_share_active", False),
    ("screenPresenter", "screen_presenter", None),
    ("screenFramesCount", "screen_frames_count", 0),
    ("screenEventsCount", "screen_events_count", 0),
    ("lastScreenFrame", "last_screen_frame", None),
    ("screensDir", "screens_dir", None),
    ("screenCaptureAckAt", "screen_capture_ack_at", None),
)

_STATUS_KEY_TO_ATTR = {key: attr for key, attr, _ in _STATUS_FIELDS if attr}


class _BotState:
    """Thread-safe mutable state, flushed atomically to ``status.json`` on each change."""

    def __init__(self, out_dir: Path, meeting_id: str, url: str):
        self._lock = threading.RLock()
        defaults: dict[str, Any] = {attr: default for _, attr, default in _STATUS_FIELDS if attr}
        defaults["participants"] = []
        defaults["participant_wavs"] = {}
        self.__dict__.update(defaults)
        self.__dict__.update(
            out_dir=out_dir,
            meeting_id=meeting_id,
            url=url,
            _seen=set(),
            _speakingUntil=0.0,
            transcript_path=out_dir / "transcript.txt",
            status_path=out_dir / "status.json",
        )
        out_dir.mkdir(parents=True, exist_ok=True)
        self._flush()

    def get(self, key: str, default: Any = None) -> Any:
        attr = _STATUS_KEY_TO_ATTR.get(key, key)
        with self._lock:
            return self.__dict__.get(attr, default)

    def record_caption(self, speaker: str, text: str) -> None:
        """Append a caption line unless this exact (speaker, text) was already seen."""
        speaker, text = (speaker or "").strip() or "Unknown", (text or "").strip()
        key = f"{speaker}|{text}"
        with self._lock:
            if not text or key in self._seen:
                return
            self._seen.add(key)
            self.transcript_lines += 1
            self.last_caption_at = time.time()
            ts = time.strftime("%H:%M:%S", time.localtime(self.last_caption_at))
            with self.transcript_path.open("a", encoding="utf-8") as f:
                f.write(f"[{ts}] {speaker}: {text}\n")
            self._flush()

    def _flush(self) -> None:
        with self._lock:
            data = {key: getattr(self, attr) if attr else None for key, attr, _ in _STATUS_FIELDS}
            data.update(transcriptPath=str(self.transcript_path), pid=os.getpid())
            atomic_json_write(self.status_path, data)

    def set(self, **kwargs) -> None:
        with self._lock:
            for k, v in kwargs.items():
                attr = _STATUS_KEY_TO_ATTR.get(k, k)
                self.__dict__[attr] = v
            self._flush()


# JS injected into the Meet tab: MutationObserver on the caption container
# collects {speaker, text}; ``window.__hermesMeetDrain()`` pulls new entries.
_CAPTION_OBSERVER_JS = r"""
(() => {
  if (window.__hermesMeetInstalled) return;
  window.__hermesMeetInstalled = true;
  window.__hermesMeetQueue = [];

  const captionSelector = '[role="region"][aria-label*="aption" i], ' +
                          'div[jsname="YSxPC"], ' +  // legacy
                          'div[jsname="tgaKEf"]';    // current (Apr 2026)

  function pushEntry(speaker, text) {
    const spk = (speaker || '').trim();
    if (spk && window.__hermesMeetHintSpeaker) {
      try { window.__hermesMeetHintSpeaker(spk); } catch (_e) {}
    }
    if (!text || !text.trim()) return;
    window.__hermesMeetQueue.push({
      ts: Date.now(),
      speaker: spk,
      text: text.trim(),
    });
  }

  function scan(root) {
    if (!root) return;
    const rows = root.querySelectorAll('div[jsname="dsyhDe"], div.CNusmb, div.TBMuR');
    if (rows.length) {
      rows.forEach((row) => {
        const spkEl = row.querySelector('div.KcIKyf, div.zs7s8d, span[jsname="YSxPC"]');
        const txtEl = row.querySelector('div.bh44bd, span[jsname="tgaKEf"], div.iTTPOb');
        pushEntry(spkEl ? spkEl.innerText : '', txtEl ? txtEl.innerText : row.innerText);
      });
      return;
    }
    pushEntry('', (root.innerText || '').split(/\r?\n/).filter(Boolean).pop());
  }

  let region;
  const observer = new MutationObserver(() => scan(region));
  function attach() {
    const el = document.querySelector(captionSelector);
    if (el === region) return;
    observer.disconnect();
    region = el;
    if (!region) return;
    observer.observe(region, { childList: true, subtree: true, characterData: true });
    scan(region);
  }

  attach();
  setInterval(attach, 1500);

  window.__hermesMeetDrain = () => {
    const out = window.__hermesMeetQueue.slice();
    window.__hermesMeetQueue = [];
    return out;
  };
})();
"""

# Captions are turned on after admission by a real (trusted) Playwright click on the toolbar toggle while it
# offers the positive action. A synthetic ``KeyboardEvent`` is ``isTrusted: false`` and Meet ignores it, and in
# the lobby there is no toggle yet. Its label flips to "Turn off captions" once they are on. English only.
_CAPTIONS_ON_RE = re.compile(r"Turn on captions", re.IGNORECASE)
_CAPTIONS_OFF_RE = re.compile(r"Turn off captions", re.IGNORECASE)

# The waiting room also has a "Leave call" button, so the admission probe alone reported ``inCall`` while the
# bot still waited for the host. English only, like ``_DENIED_PROBE_JS``.
_LOBBY_TEXT_RE = re.compile(
    r"Asking to join|when someone lets you in|until a meeting host brings you into the call", re.IGNORECASE)

_LEAVE_CALL_JS = (
    "() => { const b = document.querySelector('button[aria-label*=\"eave call\"]');"
    " if (b) b.click(); }")

# True once past the lobby: leave button, caption region (once our observer is installed)
# or participant list visible.
_ADMISSION_PROBE_JS = r"""
    (() => {
      if (document.querySelector('button[aria-label*="eave call" i]')) return true;
      if (window.__hermesMeetInstalled && document.querySelector(
          '[role="region"][aria-label*="aption" i], div[jsname="YSxPC"], div[jsname="tgaKEf"]')) return true;
      return !!document.querySelector('[aria-label*="articipants" i]');
    })();
    """

# English only — what Meet shows when the host denies or removes a guest, or when Google turns the join
# away outright right after "Ask to join" (no knock reaches the host). Meet uses either apostrophe.
_DENIED_PROBE_JS = r"""
    (() => {
      const text = document.body ? document.body.innerText || '' : '';
      return /You can[’']t join this (?:video )?call|You were removed from the meeting|No one responded to your request to join/i.test(text);
    })();
    """

# English only — what Meet shows once the bot is out of a call it was in: removed by a participant, or the
# call is over (the host ended it for everyone, or the tab left it). The page then offers "Return to home screen".
_REMOVED_TEXT_RE = re.compile(r"You were removed from the meeting|You[’']ve been removed from the meeting",
                              re.IGNORECASE)
_CALL_ENDED_TEXT_RE = re.compile(
    r"You left the meeting|You[’']ve left the meeting|(?:The|This) (?:call|meeting) has ended|"
    r"ended the meeting for everyone", re.IGNORECASE)
# Meet's own line on the stage while nobody else is in the call. Meet may print a typographic apostrophe.
_ALONE_TEXT_RE = re.compile(r"You[’']re the only one here", re.IGNORECASE)
# Everyone else gone this long → the meeting is over for the bot; a brief drop-out and rejoin stays in.
_ALONE_GRACE_S = 120.0


def _out_of_call(page) -> str | None:
    """``removed`` / ``call_ended`` once Meet shows the bot is out of the call it was in, else None."""
    if _visible(page.get_by_text(_REMOVED_TEXT_RE)) is not None:
        return "removed"
    if (_visible(page.get_by_text(_CALL_ENDED_TEXT_RE)) is not None
            or _visible(page.get_by_role("button", name="Return to home screen")) is not None):
        return "call_ended"
    return None


def _probe(page, js: str) -> bool:
    """Evaluate a boolean JS probe; conservative — False on any error."""
    return bool(_quiet(page.evaluate, js))


def _visible(locator):
    """``locator.first`` if it exists and is visible, else None (swallows Playwright errors)."""
    return _quiet(lambda: locator.first if locator.first.count() and locator.first.is_visible() else None)


_WINMM_PCM_PUMP_CODE = r"""
import ctypes, sys, time
dev_id = int(sys.argv[1])
rate = int(sys.argv[2])
winmm = ctypes.windll.winmm
class WAVEFORMATEX(ctypes.Structure):
    _fields_ = [('wFormatTag', ctypes.c_ushort), ('nChannels', ctypes.c_ushort),
                ('nSamplesPerSec', ctypes.c_uint), ('nAvgBytesPerSec', ctypes.c_uint),
                ('nBlockAlign', ctypes.c_ushort), ('wBitsPerSample', ctypes.c_ushort),
                ('cbSize', ctypes.c_ushort)]
class WAVEHDR(ctypes.Structure):
    _fields_ = [('lpData', ctypes.c_char_p), ('dwBufferLength', ctypes.c_uint),
                ('dwBytesRecorded', ctypes.c_uint), ('dwUser', ctypes.c_size_t),
                ('dwFlags', ctypes.c_uint), ('dwLoops', ctypes.c_uint),
                ('lpNext', ctypes.c_void_p), ('reserved', ctypes.c_size_t)]
wfx = WAVEFORMATEX(1, 1, rate, rate * 2, 2, 16, 0)
hwo = ctypes.c_void_p()
if winmm.waveOutOpen(ctypes.byref(hwo), dev_id, ctypes.byref(wfx), 0, 0, 0) != 0:
    sys.exit(2)
ring = []
try:
    while True:
        chunk = sys.stdin.buffer.read(9600)
        if not chunk:
            break
        while len(ring) >= 8:
            hdr0, _buf0 = ring[0]
            if hdr0.dwFlags & 1:
                winmm.waveOutUnprepareHeader(hwo, ctypes.byref(hdr0), ctypes.sizeof(hdr0))
                ring.pop(0)
            else:
                time.sleep(0.01)
        buf = ctypes.create_string_buffer(chunk, len(chunk))
        hdr = WAVEHDR(ctypes.cast(buf, ctypes.c_char_p), len(chunk), 0, 0, 0, 0, None, 0)
        winmm.waveOutPrepareHeader(hwo, ctypes.byref(hdr), ctypes.sizeof(hdr))
        winmm.waveOutWrite(hwo, ctypes.byref(hdr), ctypes.sizeof(hdr))
        ring.append((hdr, buf))
    for hdr, _buf in ring:
        while not (hdr.dwFlags & 1):
            time.sleep(0.01)
        winmm.waveOutUnprepareHeader(hwo, ctypes.byref(hdr), ctypes.sizeof(hdr))
finally:
    winmm.waveOutReset(hwo)
    winmm.waveOutClose(hwo)
"""


def _stop_requested(stop_flag: dict, out_dir: Optional[Path]) -> bool:
    return bool(stop_flag.get("stop")) or bool(out_dir is not None and (out_dir / "stop.signal").is_file())


def _pcm_tail_loop(proc, pcm_path: Path, stop_flag: dict, poll_interval: float = 0.05) -> None:
    """Follow ``speaker.pcm`` as it grows and forward every appended chunk to the pump's stdin.
    The pump itself would hit EOF on the (empty) file at start-up and exit; this thread keeps
    feeding it until the stop flag is set or the pump dies."""
    try:
        with open(pcm_path, "rb") as f:
            while not _stop_requested(stop_flag, pcm_path.parent) and proc.poll() is None:
                chunk = f.read(65536)
                if not chunk:
                    time.sleep(poll_interval)
                    continue
                proc.stdin.write(chunk)
                proc.stdin.flush()
    except (OSError, ValueError):
        pass  # pump exited / pipe closed (BrokenPipeError, write on closed stdin): nothing left to stream to
    finally:
        _quiet(proc.stdin.close)


def _start_pcm_pump(rt: dict, bridge_info: dict, pcm_path: Path, state: _BotState,
                    stop_flag: dict) -> None:
    """Stream the growing ``speaker.pcm`` (24kHz s16le mono) into the device Chrome's fake mic reads.
    The pump reads raw PCM from stdin (``-``) so audio appended after start-up is still played —
    pointed at the file it would read the empty sink to EOF and exit before Realtime spoke."""
    bridge_info = bridge_info or {}
    platform_tag = bridge_info.get("platform")
    target = bridge_info.get("write_target")
    if platform_tag == "linux":
        cmd = ["paplay", "--raw", "--rate=24000", "--format=s16le", "--channels=1",
               f"--device={target or 'hermes_meet_sink'}", "-"]
        missing = "paplay not found — install pulseaudio-utils for realtime on Linux"
    elif platform_tag == "darwin":
        # User must have BlackHole as default input; ffmpeg targets it by audiotoolbox index.
        if not shutil.which("ffmpeg"):
            state.set(error=_FFMPEG_MISSING)
            return
        cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error",
               "-f", "s16le", "-ar", "24000", "-ac", "1", "-i", "-", "-f", "audiotoolbox",
               "-audio_device_index", _mac_audio_device_index(target or "BlackHole 2ch"), "-"]
        missing = _FFMPEG_MISSING
    elif platform_tag == "windows":
        dev_idx = str(target or "0").split(":", 1)[0]
        if not dev_idx.isdigit():
            dev_idx = "0"
        cmd = [sys.executable, "-P", "-c", _WINMM_PCM_PUMP_CODE, dev_idx, "24000"]
        missing = "Python interpreter missing for Windows WinMM PCM pump"
    else:
        return
    popen_kw = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)} if os.name == "nt" else {}
    try:
        rt["pcm_pump"] = subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **popen_kw)
    except FileNotFoundError:
        state.set(error=missing)
        return
    except Exception as e:
        if platform_tag not in {"darwin", "windows"}:
            raise
        state.set(error=f"{platform_tag} pcm pump failed to start: {e}")
        return
    rt["pcm_tail_thread"] = threading.Thread(
        target=_pcm_tail_loop, args=(rt["pcm_pump"], pcm_path, stop_flag), name="meet-pcm-tail", daemon=True)
    rt["pcm_tail_thread"].start()


def _start_realtime_speaker(rt: dict, cfg: _BotConfig, stop_flag: dict, state: _BotState) -> None:
    """Wire up the OpenAI Realtime session, the say-queue speaker thread and the PCM pump."""
    pcm_path, queue_path = cfg.out_dir / "speaker.pcm", cfg.out_dir / "say_queue.jsonl"
    pcm_path.write_bytes(b"")  # clean sink file per session
    queue_path.touch()  # so the speaker poller doesn't error on first iteration
    phase = "import"
    try:
        from .realtime.openai_client import RealtimeSession, RealtimeSpeaker
        phase = "connect"
        session = RealtimeSession(
            api_key=cfg.realtime_api_key, model=cfg.realtime_model, voice=cfg.realtime_voice,
            instructions=cfg.realtime_instructions, audio_sink_path=pcm_path, sample_rate=24000)
        session.connect()
    except Exception as e:
        state.set(error=f"realtime {phase} failed: {e}")
        return
    rt["session"] = session
    speaker = RealtimeSpeaker(session=session, queue_path=queue_path,
                              processed_path=cfg.out_dir / "say_processed.jsonl")

    def _speaker_loop():
        try:
            speaker.run_until_stopped(lambda: stop_flag.get("stop", False))
        except Exception as e:
            state.set(error=f"realtime speaker crashed: {e}")

    rt["speaker_thread"] = threading.Thread(target=_speaker_loop, name="meet-speaker", daemon=True)
    rt["speaker_thread"].start()
    _start_pcm_pump(rt, rt["bridge_info"], pcm_path, state, stop_flag)
    state.set(realtime_ready=True)


def _mac_audio_device_index(device_name: str) -> str:
    """ffmpeg ``-audio_device_index`` for *device_name* (case-insensitive; ``"0"`` if not found).
    ffmpeg prints the avfoundation device table on stderr as ``[N] Name``."""
    out = _quiet(subprocess.run, ["ffmpeg", "-f", "avfoundation", "-list_devices", "true", "-i", ""],
                 capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=10)
    needle = device_name.strip().lower()
    for line in (out.stderr if out else "").splitlines():
        m = re.search(r"\[(\d+)\]\s+(.+)$", line)
        if m and m.group(2).strip().lower() == needle:
            return m.group(1)
    return "0"


def _setup_realtime(rt: dict, api_key: str, state: _BotState) -> None:
    """Provision the virtual audio bridge; on any failure fall back to transcribe mode."""
    if not api_key:
        state.set(error="realtime mode requested but no API key in HERMES_MEET_REALTIME_KEY/OPENAI_API_KEY — falling back to transcribe")
        rt["enabled"] = False
        return
    try:
        from .audio_bridge import AudioBridge
        rt["bridge"] = AudioBridge()
        rt["bridge_info"] = rt["bridge"].setup()
        state.set(realtime=True, realtime_device=rt["bridge_info"].get("device_name"))
    except Exception as e:
        state.set(error=f"audio bridge setup failed: {e} — falling back to transcribe")
        rt["enabled"] = False


def _teardown_realtime(rt: dict) -> None:
    if rt.get("pcm_pump"):
        _quiet(rt["pcm_pump"].terminate)
        _quiet(rt["pcm_pump"].wait, timeout=3)
    for key, method, kw in (("pcm_tail_thread", "join", {"timeout": 1.0}),
                            ("speaker_thread", "join", {"timeout": 5.0}), ("session", "close", {}),
                            ("bridge", "teardown", {})):
        if rt.get(key) is not None:
            _quiet(getattr(rt[key], method), **kw)


_BotConfig = SimpleNamespace  # everything the bot reads from ``HERMES_MEET_*`` env vars


def _iter_frames(page) -> list[Any]:
    frames = getattr(page, "frames", None)
    return list(frames) if frames else [page]


def _config_from_env() -> _BotConfig:
    env = os.environ.get
    out_raw = env("HERMES_MEET_OUT_DIR", "").strip()
    mode = env("HERMES_MEET_MODE", "transcribe").strip().lower()
    realtime_backend = env("HERMES_MEET_REALTIME_BACKEND", "local").strip().lower() or "local"
    auto_reply_raw = env("HERMES_MEET_AUTO_REPLY", "").strip().lower()
    if auto_reply_raw in {"1", "true", "yes", "on"}:
        auto_reply = True
    elif auto_reply_raw in {"0", "false", "no", "off"}:
        auto_reply = False
    else:
        auto_reply = (mode == "realtime" and realtime_backend != "openai")
    return _BotConfig(
        url=env("HERMES_MEET_URL", "").strip(),
        out_dir=Path(out_raw) if out_raw else None,
        headed=env("HERMES_MEET_HEADED", "").lower() in {"1", "true", "yes"},
        auth_state=env("HERMES_MEET_AUTH_STATE", "").strip(),
        guest_name=env("HERMES_MEET_GUEST_NAME", "Hermes Agent"),
        caption_language=env("_HERMES_MEET_CAPTION_LANGUAGE", ""),
        duration_s=_parse_duration(env("HERMES_MEET_DURATION", "")),
        realtime=(mode == "realtime"),
        realtime_backend=realtime_backend,
        # HERMES_MEET_REALTIME_KEY is resolved by process_manager.start() via the parent's
        # profile secret scope; OPENAI_API_KEY only serves standalone `python -m` runs.
        realtime_api_key=env("HERMES_MEET_REALTIME_KEY") or env("OPENAI_API_KEY", ""),
        realtime_model=env("HERMES_MEET_REALTIME_MODEL", "gpt-realtime"),
        realtime_voice=env("HERMES_MEET_REALTIME_VOICE", "alloy"),
        realtime_instructions=env("HERMES_MEET_REALTIME_INSTRUCTIONS", ""),
        stt_url=env("HERMES_MEET_STT_URL", "http://127.0.0.1:8765/v1/audio/transcriptions").strip(),
        stt_model=env("HERMES_MEET_STT_MODEL", "gigaam-v4").strip(),
        language=env("HERMES_MEET_LANGUAGE", "ru").strip(),
        tts_url=env("HERMES_MEET_TTS_URL", "http://127.0.0.1:8774/tts").strip(),
        tts_voice=env("HERMES_MEET_TTS_VOICE", "ru_m5").strip(),
        save_wavs=env("HERMES_MEET_SAVE_WAVS", "1").strip().lower() not in {"0", "false", "no"},
        auto_reply=auto_reply,
        dialogue_prompt=env("HERMES_MEET_DIALOGUE_PROMPT", "").strip(),
        dialogue_model=env("HERMES_MEET_DIALOGUE_MODEL", "").strip(),
        lobby_timeout=float(env("HERMES_MEET_LOBBY_TIMEOUT", "300")),
    )


_SET_MIC_STATE_JS = r"""
(wantMuted) => {
  const isVisible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVisible);
  const findBtn = (pred) => buttons.find(pred) || null;
  const isMutedBtn = (el) => {
    const aria = (el.getAttribute('aria-label') || '').toLowerCase();
    const dm = el.getAttribute('data-is-muted');
    if (aria.includes('turn on microphone') || aria.includes('включить микрофон')) return true;
    if (dm === 'true' && (aria.includes('microphone') || aria.includes('микрофон'))) return true;
    return false;
  };
  const isLiveBtn = (el) => {
    const aria = (el.getAttribute('aria-label') || '').toLowerCase();
    const dm = el.getAttribute('data-is-muted');
    if (aria.includes('turn off microphone') || aria.includes('выключить микрофон')) return true;
    if (dm === 'false' && (aria.includes('microphone') || aria.includes('микрофон'))) return true;
    return false;
  };
  if (wantMuted) {
    if (findBtn(isMutedBtn)) return 'already_muted';
    const live = findBtn(isLiveBtn);
    if (live) { live.click(); return 'clicked_mute'; }
    return 'not_found';
  } else {
    if (findBtn(isLiveBtn)) return 'already_unmuted';
    const muted = findBtn(isMutedBtn);
    if (muted) { muted.click(); return 'clicked_unmute'; }
    return 'not_found';
  }
}
"""


def _set_mic_muted(page, muted: bool) -> str:
    """Toggle Google Meet's in-call microphone button across frames (unmute to speak, re-mute after)."""
    if page is None:
        return "no_page"
    for target in _iter_frames(page):
        res = _quiet(target.evaluate, _SET_MIC_STATE_JS, bool(muted))
        if isinstance(res, str) and res != "not_found":
            return res
    if muted:
        if _visible(page.locator('button[aria-label*="Turn on microphone" i]')) is not None:
            return "already_muted"
        btn = _visible(page.locator('button[aria-label*="Turn off microphone" i]'))
        if btn is not None and _quiet(lambda: (btn.click(timeout=2_000), True)):
            return "clicked_mute"
    else:
        if _visible(page.locator('button[aria-label*="Turn off microphone" i]')) is not None:
            return "already_unmuted"
        btn = _visible(page.locator('button[aria-label*="Turn on microphone" i]'))
        if btn is not None and _quiet(lambda: (btn.click(timeout=2_000), True)):
            return "clicked_unmute"
    return "not_found"


def _play_wav_in_call(page, wav_bytes: bytes, *, warmup_sec: float = 0.06) -> dict[str, Any]:
    """Decode and schedule *wav_bytes* onto the 48 kHz WebAudio virtual microphone bus in the Meet frame."""
    if page is None:
        return {"ok": False, "error": "no_page"}
    b64 = base64.b64encode(wav_bytes).decode("ascii")
    best: Optional[dict[str, Any]] = None
    for target in _iter_frames(page):
        res = _quiet(
            target.evaluate,
            "([b64, w]) => window.__hermesMeetPlayWav ? window.__hermesMeetPlayWav(b64, { warmupSec: w }) : null",
            [b64, float(warmup_sec)],
        )
        if isinstance(res, dict) and res.get("ok"):
            if int(res.get("sendersReady") or 0) > 0:
                return res
            if best is None:
                best = res
    return best or {"ok": False, "error": "virtual_mic_not_installed"}


def _stop_playback_in_call(page) -> int:
    """Immediately stop all active/queued WebAudio TTS BufferSourceNodes across frames (barge-in)."""
    if page is None:
        return 0
    stopped = 0
    for target in _iter_frames(page):
        n = _quiet(target.evaluate, "() => window.__hermesMeetStopPlayback ? window.__hermesMeetStopPlayback() : 0")
        if isinstance(n, (int, float)):
            stopped += int(n)
    return stopped


def _is_speaking_in_call(page) -> bool:
    if page is None:
        return False
    for target in _iter_frames(page):
        if _quiet(target.evaluate, "() => Boolean(window.__hermesMeetIsSpeaking && window.__hermesMeetIsSpeaking())"):
            return True
    return False


_FALLBACK_SPEAKER_RE = re.compile(
    r"^(?:unknown|participant(?:_[-A-Za-z0-9]+)?|speaker[_\s]*\d*|участник)$",
    re.IGNORECASE,
)


def _is_fallback_speaker_label(name: str) -> bool:
    s = (name or "").strip()
    return (not s) or bool(_FALLBACK_SPEAKER_RE.match(s))


def _drain_webrtc_utterances(
    page,
    utt_queue: queue.Queue,
    state: _BotState,
    *,
    flush_first: bool = False,
    recent_caption_speakers: Optional[collections.deque[tuple[float, str]]] = None,
    bot_guest_name: str = "Hermes Agent",
) -> tuple[bool, int, float]:
    """Drain segmented 16 kHz PCM utterances from ``window.__hermesMeetDrainAudio()`` across frames."""
    targets = _iter_frames(page)
    if flush_first:
        for target in targets:
            _quiet(target.evaluate, "() => window.__hermesMeetFlushAll && window.__hermesMeetFlushAll()")

    active_tracks = 0
    remote_speaking = False
    remote_voiced_ms = 0.0
    participants: list[str] = []
    enqueued = 0
    now = time.time()

    for target in targets:
        res = _quiet(target.evaluate, "() => window.__hermesMeetDrainAudio ? window.__hermesMeetDrainAudio() : null")
        if not isinstance(res, dict):
            continue
        active_tracks += int(res.get("activeTracks") or 0)
        if res.get("remoteSpeaking"):
            remote_speaking = True
        rv = float(res.get("remoteVoicedMs") or 0.0)
        if rv > remote_voiced_ms:
            remote_voiced_ms = rv
        for p in res.get("participants") or ():
            if isinstance(p, str) and p.strip():
                participants.append(p.strip())
        for u in res.get("utterances") or ():
            if not isinstance(u, dict):
                continue
            b64 = u.get("pcmBase64")
            if not isinstance(b64, str) or not b64:
                continue
            try:
                pcm_bytes = base64.b64decode(b64)
            except Exception:
                continue
            if not pcm_bytes:
                continue
            speaker = str(u.get("speaker") or "").strip()
            if _is_fallback_speaker_label(speaker) and recent_caption_speakers:
                recent_humans = list(dict.fromkeys(
                    spk for ts, spk in recent_caption_speakers
                    if (now - ts) <= 4.5 and _looks_like_human_speaker(spk, bot_guest_name)
                ))
                if len(recent_humans) == 1:
                    speaker = recent_humans[0]
                elif recent_humans:
                    speaker = recent_humans[-1]
            if not speaker:
                speaker = "Participant"
            start_ms = int(u.get("startMs") or int(now * 1000))
            end_ms = int(u.get("speechEndMs") or u.get("endMs") or int(now * 1000))
            utt_queue.put({
                "seq": int(u.get("seq") or 0),
                "track_id": str(u.get("trackId") or ""),
                "speaker": speaker,
                "start_ms": start_ms,
                "end_ms": end_ms,
                "speech_end_ts": end_ms / 1000.0,
                "sample_rate": int(u.get("sampleRate") or 16000),
                "pcm_bytes": pcm_bytes,
            })
            enqueued += 1

    prev_parts = list(state.get("participants") or [])
    known = list(dict.fromkeys([*prev_parts, *participants]))
    state.set(
        activeTracks=active_tracks,
        participants=known,
        remoteSpeaking=remote_speaking,
        utterancesQueued=int(state.get("utterancesQueued") or 0) + enqueued,
        utterancesPending=utt_queue.qsize(),
    )
    return remote_speaking, active_tracks, remote_voiced_ms


class LiveDialogueController:
    """Continuous voice dialogue pipeline: streaming LLM sentences -> TeraTTS v2 prefetch + instant barge-in."""

    def __init__(
        self,
        *,
        cfg: SimpleNamespace,
        state: _BotState,
        store: DialogueTranscriptStore,
        archive: ParticipantAudioArchive,
        utt_queue: queue.Queue,
        responder: Optional[DialogueResponder] = None,
        tts_fn: Optional[Callable[..., tuple[bytes, str]]] = None,
        warmup_tts_fn: Optional[Callable[..., bool]] = None,
        probe_stt_fn: Optional[Callable[..., dict[str, bool]]] = None,
        coalesce_sec: float = 0.28,
        coalesce_incomplete_sec: float = 0.75,
        max_coalesce_sec: float = 1.35,
        barge_in_echo_grace_sec: float = 0.35,
        echo_window_sec: float = 4.5,
    ) -> None:
        self.out_dir: Path = cfg.out_dir
        self.guest_name: str = (getattr(cfg, "guest_name", "Hermes Agent") or "Hermes Agent").strip()
        self.stt_url: str = getattr(cfg, "stt_url", "http://127.0.0.1:8765/v1/audio/transcriptions")
        self.postprocess_url: str = os.environ.get(
            "HERMES_STT_POSTPROCESS_URL", "http://127.0.0.1:8767/postprocess"
        ).strip()
        self.tts_url: str = getattr(cfg, "tts_url", "http://127.0.0.1:8774/tts")
        self.voice: str = (getattr(cfg, "tts_voice", "ru_m5") or "ru_m5").strip()
        self.enabled: bool = bool(getattr(cfg, "auto_reply", False))
        self.model: str = str(getattr(cfg, "dialogue_model", "") or "").strip()
        self.state = state
        self.store = store
        self.archive = archive
        self.utt_queue = utt_queue
        self.tts_fn = tts_fn or synthesize_speech_wav
        self.warmup_tts_fn = warmup_tts_fn or warmup_tts
        self.probe_stt_fn = probe_stt_fn or probe_stt_services
        self.responder = responder or DialogueResponder(
            bot_name=self.guest_name,
            system_prompt=str(getattr(cfg, "dialogue_prompt", "") or ""),
            model=self.model,
        )
        self.coalesce_sec = float(coalesce_sec)
        self.coalesce_incomplete_sec = float(coalesce_incomplete_sec)
        self.max_coalesce_sec = float(max_coalesce_sec)
        self.barge_in_echo_grace_sec = float(barge_in_echo_grace_sec)
        self.echo_window_sec = float(echo_window_sec)

        self._lock = threading.Lock()
        self._gen_token = 0
        self._cancel_event = threading.Event()
        self._in_flight_gen = False
        self._auto_speaking = False
        self._playback_started_at = 0.0
        self._next_chunk_gate_at = 0.0
        self._next_seg_start_ms = 0
        self._remote_speaking_streak = 0
        self._stt_barge_in_pending = False
        self._stt_barge_detected_perf: Optional[float] = None
        self._pending_turns: list[tuple[str, str]] = []
        self._pending_speech_end_ts = 0.0
        self._pending_stt_ms: Optional[int] = None
        self._first_turn_at = 0.0
        self._last_turn_at = 0.0
        self._play_queue: collections.deque[dict[str, Any]] = collections.deque()
        self._gen_turns: dict[int, list[tuple[str, str]]] = {}
        self._gen_played_sentences: dict[int, list[str]] = {}
        self._gen_committed: set[int] = set()
        self._recent_spoken: collections.deque[tuple[float, str]] = collections.deque(maxlen=16)
        self._last_cfg_sig: Any = None
        self._last_cfg_check_at = 0.0
        self._warming = False

    def _finalize_gen_history(self, gen_token: int) -> None:
        turns: Optional[list[tuple[str, str]]] = None
        played: list[str] = []
        with self._lock:
            if gen_token <= 0 or gen_token in self._gen_committed:
                return
            turns = self._gen_turns.pop(gen_token, None)
            played = list(self._gen_played_sentences.pop(gen_token, []))
            self._gen_committed.add(gen_token)
            if len(self._gen_committed) > 64:
                for old_g in sorted(self._gen_committed)[:-32]:
                    self._gen_committed.discard(old_g)
        if turns:
            self.responder.commit_turn(turns, played)

    def start(self) -> None:
        self.state.set(
            autoReply=self.enabled,
            dialogueStandby=self.responder.standby,
            dialogueModel=self.model or "auto",
            dialogueBackend=self.responder.last_backend,
        )
        was_enabled = self.enabled
        self.reload_config_if_changed(force=True)
        if self.enabled and was_enabled:
            self.responder.seed_from_segments(self.out_dir / "segments.jsonl")
            self._start_background_warmup()

    def shutdown(self) -> None:
        prev_gen = 0
        with self._lock:
            self._cancel_event.set()
            prev_gen = self._gen_token
            self._gen_token += 1
            self._in_flight_gen = False
            self._auto_speaking = False
            self._play_queue.clear()
            self._pending_turns.clear()
        self._finalize_gen_history(prev_gen)

    def interrupt_for_manual_say(self, page) -> None:
        was_active = False
        prev_gen = 0
        with self._lock:
            if self._in_flight_gen or self._auto_speaking or bool(self._play_queue):
                was_active = True
                self._cancel_event.set()
                prev_gen = self._gen_token
                self._gen_token += 1
                self._in_flight_gen = False
                self._auto_speaking = False
                self._play_queue.clear()
        if prev_gen:
            self._finalize_gen_history(prev_gen)
        if was_active and page is not None:
            _stop_playback_in_call(page)

    def _start_background_warmup(self) -> None:
        with self._lock:
            if self._warming:
                return
            self._warming = True

        def _warm() -> None:
            t0 = time.perf_counter()
            try:
                with concurrent.futures.ThreadPoolExecutor(
                    max_workers=3, thread_name_prefix="meet-warmup"
                ) as pool:
                    fut_tts = pool.submit(self.warmup_tts_fn, self.tts_url)
                    fut_stt = pool.submit(self.probe_stt_fn, self.stt_url, self.postprocess_url)
                    fut_llm = pool.submit(self.responder.warmup)
                    try:
                        tts_ok = bool(fut_tts.result(timeout=38.0))
                    except Exception:
                        tts_ok = False
                    try:
                        stt_res = dict(fut_stt.result(timeout=6.0) or {})
                    except Exception:
                        stt_res = {"stt": False, "postprocess": False}
                    try:
                        llm_ok = bool(fut_llm.result(timeout=15.0))
                    except Exception:
                        llm_ok = False
                warm_ms = int(round((time.perf_counter() - t0) * 1000))
                summary = {
                    "tts": tts_ok,
                    "stt": bool(stt_res.get("stt")),
                    "postprocess": bool(stt_res.get("postprocess")),
                    "llm": llm_ok,
                    "elapsedMs": warm_ms,
                }
                self.state.set(
                    dialogueBackend=self.responder.last_backend or self.state.get("dialogueBackend"),
                    dialogueWarmup=summary,
                )
                _log(
                    f"Dialogue warmup complete in {warm_ms}ms: tts={tts_ok} "
                    f"stt={summary['stt']} postprocess={summary['postprocess']} "
                    f"llm={llm_ok} backend={self.responder.last_backend}"
                )
            finally:
                with self._lock:
                    self._warming = False

        threading.Thread(target=_warm, name="meet-dialogue-warmup", daemon=True).start()

    def reload_config_if_changed(self, page=None, *, force: bool = False) -> None:
        now = time.time()
        if not force and (now - self._last_cfg_check_at) < 0.12:
            return
        self._last_cfg_check_at = now
        cfg_path = self.out_dir / "dialogue_config.json"
        if not cfg_path.is_file():
            return
        obj = read_json(cfg_path)
        if not isinstance(obj, dict):
            return
        sig = (
            obj.get("enabled"),
            obj.get("standby"),
            obj.get("system_prompt"),
            obj.get("voice"),
            obj.get("model"),
            obj.get("updatedAt"),
        )
        if sig == self._last_cfg_sig:
            return
        self._last_cfg_sig = sig

        was_enabled = self.enabled
        if obj.get("enabled") is not None:
            self.enabled = bool(obj["enabled"])
        upd_kw: dict[str, Any] = {}
        if obj.get("system_prompt") is not None:
            upd_kw["system_prompt"] = str(obj["system_prompt"])
        if obj.get("model") is not None:
            self.model = str(obj["model"]).strip()
            upd_kw["model"] = self.model
        if obj.get("standby") is not None:
            upd_kw["standby"] = bool(obj["standby"])
        if upd_kw:
            self.responder.update_config(**upd_kw)
        if obj.get("voice"):
            self.voice = str(obj["voice"]).strip() or self.voice

        if not was_enabled and self.enabled:
            seeded = self.responder.seed_from_segments(self.out_dir / "segments.jsonl")
            _log(
                f"Dialogue hot-enabled (seeded={seeded} segments, voice={self.voice!r}, model={self.model or 'auto'})"
            )
            self._start_background_warmup()
        elif was_enabled and not self.enabled:
            _log("Dialogue hot-disabled")
            was_auto_speaking = False
            prev_gen = 0
            with self._lock:
                self._cancel_event.set()
                prev_gen = self._gen_token
                self._gen_token += 1
                self._in_flight_gen = False
                was_auto_speaking = self._auto_speaking
                self._auto_speaking = False
                self._stt_barge_in_pending = False
                self._remote_speaking_streak = 0
                self._play_queue.clear()
                self._pending_turns.clear()
            self._finalize_gen_history(prev_gen)
            if was_auto_speaking and page is not None:
                _stop_playback_in_call(page)
                _set_mic_muted(page, True)
                self.state.set(micState="muted", _speakingUntil=0.0)

        self.state.set(
            autoReply=self.enabled,
            dialogueStandby=self.responder.standby,
            dialogueModel=self.model or "auto",
            dialogueBackend=self.responder.last_backend or self.state.get("dialogueBackend"),
        )

    def record_bot_speech(self, text: str, *, speaking_until: Optional[float] = None) -> None:
        clean = (text or "").strip()
        if not clean:
            return
        now = time.time()
        end_ts = max(
            now,
            float(speaking_until or 0.0),
            float(self.state.get("_speakingUntil") or 0.0),
        )
        expire_at = max(now + self.echo_window_sec, end_ts + 2.5)
        with self._lock:
            self._recent_spoken.append((expire_at, clean))

    def is_echo(self, text: str) -> bool:
        now = time.time()
        with self._lock:
            recent = [phrase for exp, phrase in self._recent_spoken if exp >= now]
        if not recent:
            return False
        return is_echo_of_spoken(text, recent)

    def has_pending_speech(self) -> bool:
        with self._lock:
            if any(item.get("gen") == self._gen_token for item in self._play_queue):
                return True
            return bool(self._auto_speaking and self._in_flight_gen)

    def on_playback_finished(self) -> None:
        with self._lock:
            if not self._in_flight_gen and not self._play_queue:
                self._auto_speaking = False
                self._remote_speaking_streak = 0

    def on_human_segment(
        self,
        speaker: str,
        text: str,
        *,
        speech_end_ts: Optional[float] = None,
        stt_latency_ms: Optional[int] = None,
    ) -> bool:
        if not self.enabled:
            return False
        spk = (speaker or "").strip() or "Участник"
        txt = (text or "").strip()
        if spk.lower() == self.guest_name.lower():
            return False
        if not is_meaningful_utterance(txt):
            return False
        if self.is_echo(txt):
            _log(f"Dialogue suppressed speakerphone echo [{spk}]: {txt}")
            return False
        now = time.time()
        eff_speech_end = (
            float(speech_end_ts)
            if (speech_end_ts is not None and 0 < (now - float(speech_end_ts)) < 60.0)
            else now
        )
        interrupted_gen = 0
        with self._lock:
            if not self._pending_turns:
                self._first_turn_at = now
            self._last_turn_at = now
            self._pending_speech_end_ts = eff_speech_end
            if stt_latency_ms is not None:
                self._pending_stt_ms = int(max(0, stt_latency_ms))
            self._pending_turns.append((spk, txt))
            if self._in_flight_gen or self._auto_speaking or bool(self._play_queue):
                self._cancel_event.set()
                interrupted_gen = self._gen_token
                self._gen_token += 1
                self._in_flight_gen = False
                self._play_queue.clear()
                self._stt_barge_in_pending = True
                self._stt_barge_detected_perf = time.perf_counter()
        if interrupted_gen:
            self._finalize_gen_history(interrupted_gen)
        return True

    def trigger_barge_in(
        self,
        page,
        *,
        reason: str = "vad",
        detected_perf: Optional[float] = None,
    ) -> None:
        t0 = detected_perf if detected_perf is not None else time.perf_counter()
        interrupted_gen = 0
        with self._lock:
            self._cancel_event.set()
            interrupted_gen = self._gen_token
            self._gen_token += 1
            self._in_flight_gen = False
            self._auto_speaking = False
            self._remote_speaking_streak = 0
            self._stt_barge_in_pending = False
            self._stt_barge_detected_perf = None
            self._next_chunk_gate_at = 0.0
            self._play_queue.clear()
        self._finalize_gen_history(interrupted_gen)
        stopped = _stop_playback_in_call(page) if page is not None else 0
        mute_act = _set_mic_muted(page, True) if page is not None else None
        stop_ms = int(max(0, round((time.perf_counter() - t0) * 1000)))
        now = time.time()
        _log(
            f"Dialogue barge-in ({reason}): stoppedSources={stopped} "
            f"mic={mute_act} stopLatencyMs={stop_ms}"
        )
        self.state.set(
            micState="muted",
            _speakingUntil=0.0,
            lastBargeInAt=now,
            lastBargeInStopLatencyMs=stop_ms,
        )

    def _is_current(self, gen_token: int, cancel_ev: Optional[threading.Event] = None) -> bool:
        if cancel_ev is not None and cancel_ev.is_set():
            return False
        with self._lock:
            return self.enabled and self._gen_token == gen_token

    def _run_turn_pipeline(
        self,
        gen_token: int,
        cancel_ev: threading.Event,
        turns: list[tuple[str, str]],
        voice: str,
        dispatched_at: float,
        speech_end_ts: float,
        stt_ms: Optional[int],
    ) -> None:
        pool = concurrent.futures.ThreadPoolExecutor(
            max_workers=2,
            thread_name_prefix="meet-dlg-tts",
        )
        fut_q: queue.Queue[Optional[tuple[int, str, str, int, concurrent.futures.Future]]] = queue.Queue()
        t_llm_start = time.perf_counter()

        def _synth_one(sent: str) -> tuple[bytes, str, int]:
            if not self._is_current(gen_token, cancel_ev):
                raise RuntimeError("dialogue generation cancelled")
            t_s0 = time.perf_counter()
            audio_b, tts_tag = self.tts_fn(sent, tts_url=self.tts_url, voice=voice)
            synth_ms = int(max(0, round((time.perf_counter() - t_s0) * 1000)))
            return audio_b, tts_tag, synth_ms

        def _llm_producer() -> None:
            idx = 0
            llm_first_ms = 0
            try:
                for sent, llm_backend in self.responder.stream_reply_to_turns(
                    turns,
                    cancel_event=cancel_ev,
                    commit_history=False,
                ):
                    if not self._is_current(gen_token, cancel_ev):
                        break
                    if idx == 0:
                        llm_first_ms = int(max(0, round((time.perf_counter() - t_llm_start) * 1000)))
                    fut = pool.submit(_synth_one, sent)
                    fut_q.put((idx, sent, llm_backend, llm_first_ms, fut))
                    idx += 1
            except Exception as exc:
                if self._is_current(gen_token, cancel_ev):
                    _log(f"Dialogue LLM stream error: {exc}")
            finally:
                self.state.set(
                    dialogueStandby=self.responder.standby,
                    dialogueBackend=self.responder.last_backend or self.state.get("dialogueBackend"),
                )
                fut_q.put(None)

        threading.Thread(
            target=_llm_producer,
            name=f"meet-dlg-llm-{gen_token}",
            daemon=True,
        ).start()

        pending_futs: list[concurrent.futures.Future] = []
        emitted_any = False
        try:
            while self._is_current(gen_token, cancel_ev):
                try:
                    item = fut_q.get(timeout=0.04)
                except queue.Empty:
                    continue
                if item is None:
                    break
                idx, sent, llm_backend, llm_first_ms, fut = item
                pending_futs.append(fut)
                while not fut.done():
                    if not self._is_current(gen_token, cancel_ev):
                        fut.cancel()
                        return
                    time.sleep(0.02)
                if not self._is_current(gen_token, cancel_ev):
                    return
                audio_bytes, tts_backend, tts_synth_ms = fut.result()
                if not self._is_current(gen_token, cancel_ev):
                    return
                emitted_any = True
                latency_ms = int(max(0, round((time.time() - dispatched_at) * 1000))) if idx == 0 else None
                with self._lock:
                    if cancel_ev.is_set() or not self.enabled or self._gen_token != gen_token:
                        return
                    self._play_queue.append({
                        "gen": gen_token,
                        "idx": idx,
                        "text": sent,
                        "audio_bytes": audio_bytes,
                        "tts_backend": tts_backend,
                        "llm_backend": llm_backend,
                        "latency_ms": latency_ms,
                        "speech_end_ts": speech_end_ts,
                        "stt_ms": stt_ms,
                        "llm_first_ms": llm_first_ms if idx == 0 else None,
                        "tts_first_ms": tts_synth_ms if idx == 0 else None,
                    })
        except Exception as exc:
            if self._is_current(gen_token, cancel_ev):
                _log(f"Dialogue reply error: {exc}")
        finally:
            if cancel_ev.is_set():
                for f in pending_futs:
                    f.cancel()
            pool.shutdown(wait=False, cancel_futures=True)
            no_playback_needed = False
            with self._lock:
                if self._gen_token == gen_token:
                    self._in_flight_gen = False
                    if not emitted_any and not self._play_queue and not self._auto_speaking:
                        no_playback_needed = True
            if no_playback_needed and not cancel_ev.is_set():
                with self._lock:
                    self._gen_turns.pop(gen_token, None)
                    self._gen_played_sentences.pop(gen_token, None)
                    self._gen_committed.add(gen_token)

    def _drain_play_queue(self, page) -> None:
        while True:
            now = time.time()
            with self._lock:
                if not self.enabled or not self._play_queue:
                    break
                head = self._play_queue[0]
                if head["gen"] != self._gen_token or self._cancel_event.is_set():
                    self._play_queue.popleft()
                    continue
                if head["idx"] > 0 and now < self._next_chunk_gate_at:
                    break
                chunk = self._play_queue.popleft()

            idx = chunk["idx"]
            sent_text = chunk["text"]
            audio_bytes = chunk["audio_bytes"]
            tts_backend = chunk["tts_backend"]
            llm_backend = chunk["llm_backend"]

            mic_act = None
            if idx == 0 or self.state.get("micState") != "speaking":
                mic_act = _set_mic_muted(page, False) if page is not None else "already_unmuted"
                if mic_act == "clicked_unmute":
                    time.sleep(0.14)

            play_res = _play_wav_in_call(
                page,
                audio_bytes,
                warmup_sec=0.05 if idx == 0 else 0.03,
            )
            now_after = time.time()
            dur_s = float(play_res.get("durationSec") or 0.0)
            sched_s = float(play_res.get("scheduledSec") or (dur_s + 0.25))
            speaking_until = max(
                float(self.state.get("_speakingUntil") or 0.0),
                now_after + sched_s + 0.12,
            )
            self.record_bot_speech(sent_text, speaking_until=speaking_until)

            aborted = False
            played_join = sent_text
            finalize_now = False
            with self._lock:
                if self._gen_token != chunk["gen"] or self._cancel_event.is_set():
                    aborted = True
                else:
                    if idx == 0 or not self._auto_speaking:
                        self._auto_speaking = True
                        self._playback_started_at = now_after
                        self._remote_speaking_streak = 0
                    self._next_chunk_gate_at = max(now_after, (speaking_until - 0.12) - 0.28)
                    now_ms = int(now_after * 1000)
                    seg_start_ms = max(now_ms, self._next_seg_start_ms) if idx > 0 else now_ms
                    seg_end_ms = seg_start_ms + max(100, int(dur_s * 1000))
                    self._next_seg_start_ms = seg_end_ms
                    lst = self._gen_played_sentences.setdefault(chunk["gen"], [])
                    lst.append(sent_text)
                    played_join = " ".join(lst)
                    if not self._in_flight_gen and not self._play_queue:
                        finalize_now = True
            if aborted:
                if page is not None:
                    _stop_playback_in_call(page)
                    _set_mic_muted(page, True)
                break
            if finalize_now:
                self._finalize_gen_history(chunk["gen"])

            spoken_n = int(self.state.get("utterancesSpoken") or 0) + 1
            bytes_out = int(self.state.get("audioBytesOut") or 0) + len(audio_bytes)
            turns_total = self.store.add_segment(
                UtteranceSegment(
                    seq=1_000_000 + spoken_n,
                    speaker=self.guest_name,
                    text=sent_text,
                    start_ms=seg_start_ms,
                    end_ms=seg_end_ms,
                    track_id="tts-out",
                ),
                archive_summary=self.archive.summary(),
            )
            dlg_turns = int(self.state.get("dialogueTurns") or 0) + (1 if idx == 0 else 0)
            upd: dict[str, Any] = {
                "micState": "speaking",
                "_speakingUntil": speaking_until,
                "utterancesSpoken": spoken_n,
                "audioBytesOut": bytes_out,
                "lastAudioOutAt": now_after,
                "lastSpokenAt": now_after,
                "lastSpokenText": sent_text,
                "ttsBackend": tts_backend,
                "transcriptLines": turns_total,
                "dialogueTurns": dlg_turns,
                "dialogueReplies": dlg_turns,
                "dialogueBackend": llm_backend,
                "dialogueStandby": self.responder.standby,
                "lastDialogueReply": played_join,
            }
            if idx == 0:
                e2e_ms = int(max(0, round((now_after - float(chunk["speech_end_ts"])) * 1000)))
                upd["lastSpeechEndToFirstAudioMs"] = e2e_ms
                if chunk["stt_ms"] is not None:
                    upd["lastSttLatencyMs"] = chunk["stt_ms"]
                if chunk["llm_first_ms"] is not None:
                    upd["lastLlmFirstSentenceMs"] = chunk["llm_first_ms"]
                if chunk["tts_first_ms"] is not None:
                    upd["lastTtsFirstChunkMs"] = chunk["tts_first_ms"]
                if chunk["latency_ms"] is not None:
                    upd["lastReplyLatencyMs"] = chunk["latency_ms"]
                _log(
                    f"Dialogue latency: speechEndToFirstAudio={e2e_ms}ms "
                    f"(stt={chunk['stt_ms']}ms, llm1st={chunk['llm_first_ms']}ms, "
                    f"tts1st={chunk['tts_first_ms']}ms, dispatchToPlay={chunk['latency_ms']}ms)"
                )
            self.state.set(**upd)
            _log(
                f"Dialogue TTS [{idx + 1}] ({llm_backend} -> {tts_backend}, "
                f"{dur_s:.2f}s, mic={mic_act}): {sent_text}"
            )

    def tick(
        self,
        page,
        *,
        remote_speaking: bool = False,
        remote_voiced_ms: Optional[float] = None,
        has_manual_say: bool = False,
    ) -> None:
        self.reload_config_if_changed(page)
        now = time.time()
        sustained_voice = bool(remote_speaking) and (
            remote_voiced_ms is None or float(remote_voiced_ms) >= 220.0
        )
        do_barge = False
        barge_reason = ""
        barge_perf: Optional[float] = None
        with self._lock:
            if self._stt_barge_in_pending:
                self._stt_barge_in_pending = False
                barge_perf = self._stt_barge_detected_perf
                self._stt_barge_detected_perf = None
                do_barge = True
                barge_reason = "human_stt_segment"
            elif self._auto_speaking or self._in_flight_gen or bool(self._play_queue):
                in_grace = (
                    self._auto_speaking
                    and (now - self._playback_started_at) < self.barge_in_echo_grace_sec
                )
                if in_grace:
                    self._remote_speaking_streak = 0
                elif sustained_voice:
                    self._remote_speaking_streak += 1
                    if self._remote_speaking_streak >= 2:
                        barge_perf = time.perf_counter()
                        do_barge = True
                        barge_reason = f"remoteSpeaking_streak={self._remote_speaking_streak}"
                else:
                    self._remote_speaking_streak = 0
            else:
                self._remote_speaking_streak = 0

        if do_barge:
            self.trigger_barge_in(page, reason=barge_reason, detected_perf=barge_perf)

        if self.enabled:
            self._drain_play_queue(page)

        batch_to_dispatch: Optional[
            tuple[int, threading.Event, list[tuple[str, str]], str, float, float, Optional[int]]
        ] = None
        now_disp = time.time()
        with self._lock:
            if self.enabled and not self._in_flight_gen and self._pending_turns:
                elapsed_last = now_disp - self._last_turn_at
                elapsed_first = now_disp - self._first_turn_at
                more_incoming = (
                    sustained_voice
                    or (getattr(self.utt_queue, "unfinished_tasks", 0) > 0)
                    or (not self.utt_queue.empty())
                )
                combined_pending = " ".join(txt for _s, txt in self._pending_turns)
                target_coalesce = compute_coalesce_delay(
                    combined_pending,
                    complete_sec=self.coalesce_sec,
                    incomplete_sec=self.coalesce_incomplete_sec,
                )
                ready_normal = (not more_incoming) and (elapsed_last >= target_coalesce)
                ready_ceiling = (
                    ((not more_incoming) and elapsed_first >= self.max_coalesce_sec)
                    or (elapsed_last >= max(self.max_coalesce_sec, 2.2))
                )
                if ready_normal or ready_ceiling:
                    self._gen_token += 1
                    my_gen = self._gen_token
                    cancel_ev = threading.Event()
                    self._cancel_event = cancel_ev
                    self._in_flight_gen = True
                    turns_batch = list(self._pending_turns)
                    speech_end_ts = self._pending_speech_end_ts or self._last_turn_at
                    stt_ms = self._pending_stt_ms
                    self._pending_turns.clear()
                    self._pending_speech_end_ts = 0.0
                    self._pending_stt_ms = None
                    self._gen_turns[my_gen] = list(turns_batch)
                    self._gen_played_sentences[my_gen] = []
                    batch_to_dispatch = (
                        my_gen,
                        cancel_ev,
                        turns_batch,
                        self.voice,
                        now_disp,
                        speech_end_ts,
                        stt_ms,
                    )

        if batch_to_dispatch is not None:
            my_gen, cancel_ev, turns_batch, voice, disp_ts, speech_end_ts, stt_ms = batch_to_dispatch
            threading.Thread(
                target=self._run_turn_pipeline,
                args=(my_gen, cancel_ev, turns_batch, voice, disp_ts, speech_end_ts, stt_ms),
                name=f"meet-dialogue-turn-{my_gen}",
                daemon=True,
            ).start()

        if self.state.get("micState") == "speaking" and not has_manual_say and not self.has_pending_speech():
            spk_until = float(self.state.get("_speakingUntil") or 0.0)
            if time.time() >= spk_until and (page is None or not _is_speaking_in_call(page)):
                mute_act = _set_mic_muted(page, True) if page is not None else "already_muted"
                self.on_playback_finished()
                _log(f"TTS playback finished; re-muted mic ({mute_act})")
                self.state.set(micState="muted")


def _mute_local_av(page, *, keep_mic: bool) -> str:
    """Turn the camera off, and the microphone too unless realtime needs it."""
    devices = ("camera",) if keep_mic else ("camera", "microphone")
    for device in devices:
        live = _visible(page.get_by_role("button", name=re.compile(rf"Turn off {device}", re.IGNORECASE)))
        if live is not None:
            _quiet(live.click, timeout=2_000)
    if keep_mic:
        return "live"
    if _visible(page.get_by_role("button", name=re.compile(r"Turn on microphone", re.IGNORECASE))) is not None:
        return "muted"
    return "unknown"


def _in_lobby(page) -> bool:
    """True while Meet shows the waiting-room text."""
    return _visible(page.get_by_text(_LOBBY_TEXT_RE)) is not None


def _enable_captions(page) -> bool | None:
    """Turn live captions on with a trusted click on the toggle while it reads 'Turn on captions'."""
    if _visible(page.get_by_role("button", name=_CAPTIONS_OFF_RE)) is not None:
        return True
    toggle = _visible(page.get_by_role("button", name=_CAPTIONS_ON_RE))
    if toggle is not None and _quiet(lambda: (toggle.click(timeout=3_000), True)):
        return False
    return None


def _visible_join_here_too(page):
    """Find Meet's 'Join here too' action (rendered as a button or menuitem under 'Other ways to join')."""
    for role in ("button", "menuitem"):
        target = _visible(page.get_by_role(role, name="Join here too", exact=False))
        if target is not None:
            return target
    return None


def _set_caption_language(page, language: str) -> bool:
    """Select Meet's per-participant caption language from its English settings panel."""
    combo = page.get_by_role("combobox", name=re.compile(r"Meeting language", re.IGNORECASE)).first
    option = page.get_by_role("option", name=language, exact=True).first
    if not option.is_visible():
        if not combo.is_visible():
            region = _visible(page.locator('[role="region"][aria-label*="aption" i]'))
            if region is not None:
                _quiet(region.hover, timeout=1_000)
            settings = page.get_by_role("button", name=re.compile(r"Open caption settings", re.IGNORECASE)).first
            settings.click(timeout=2_000)
        combo.click(timeout=2_000)
    option.click(timeout=2_000)
    return True


def _find_guest_name_input(page, *, allow_generic_text: bool = False):
    """Locate Google Meet's guest display-name input across Meet pre-join DOM revisions."""
    box = _visible(page.locator('input[aria-label*="Your name" i]'))
    if box is None:
        box = _visible(page.locator('input[aria-label*="name" i]'))
    if box is None:
        box = _quiet(lambda: _visible(page.get_by_placeholder(re.compile(r"Your name|name", re.IGNORECASE))))
    if box is None and allow_generic_text:
        box = _quiet(lambda: _visible(page.locator('input[placeholder*="name" i]')))
        if box is None:
            box = _quiet(lambda: _visible(page.locator('input[type="text"]:not([aria-hidden="true"])')))
    return box


def _join(page, cfg: _BotConfig, state: _BotState, timeout: float = 30.0, *, keep_mic: bool = False) -> None:
    """Navigate Google Meet's pre-join flow (including Dec 2026 two-step 'Continue as guest' screen):
    dismiss popups, mute camera & mic, click 'Continue as guest' if present (waiting ~0.6-0.8s for the
    name input to mount), fill guest name, and click 'Join now' / 'Ask to join' (or 'Other ways to join'
    -> 'Join here too' without ever clicking 'Switch here')."""
    deadline = time.time() + timeout
    guest_continued = False
    name_filled = False
    is_real_page = getattr(page, "frames", None) is not None

    while True:
        # (0) Dismiss optional pre-join permission/info banners
        popup_btn = _visible(page.get_by_role(
            "button",
            name=re.compile(r"^(?:Got it|Continue without microphone(?: and camera)?)$", re.IGNORECASE),
        ))
        if popup_btn is not None:
            _quiet(popup_btn.click, timeout=2_000)

        # (a) Ensure camera & microphone are turned off on pre-join
        _mute_local_av(page, keep_mic=keep_mic)

        # (b) Two-step guest pre-join (Dec 2026): click 'Continue as guest' before name input & 'Ask to join' appear
        if not guest_continued:
            cont_guest = _visible(
                page.get_by_role("button", name=re.compile(r"Continue as guest", re.IGNORECASE))
            )
            if cont_guest is None and is_real_page:
                cont_guest = _quiet(lambda: _visible(page.locator('button[aria-label*="Continue as guest" i]')))
            if cont_guest is not None and _quiet(lambda: (cont_guest.click(timeout=2_500), True)):
                guest_continued = True
                _log("Clicked 'Continue as guest' on two-step Meet pre-join screen")
                wait_input_until = min(deadline, time.time() + 0.75)
                while time.time() < wait_input_until:
                    time.sleep(0.15)
                    if _find_guest_name_input(page, allow_generic_text=True) is not None:
                        break
                _mute_local_av(page, keep_mic=keep_mic)

        # (c) Fill guest display name ('Your name' / input[aria-label*='name' i] / input[type='text'])
        name_box = _find_guest_name_input(page, allow_generic_text=(guest_continued or is_real_page))
        if name_box is not None and hasattr(name_box, "fill"):
            cur_val = _quiet(lambda: name_box.input_value())
            if not name_filled or (isinstance(cur_val, str) and cur_val.strip() != cfg.guest_name.strip()):
                _quiet(name_box.fill, cfg.guest_name, timeout=2_000)
                name_filled = True
                if is_real_page or guest_continued:
                    time.sleep(0.15)

        # (d) Click 'Join now' or 'Ask to join'
        for label in ("Join now", "Ask to join"):
            btn = _visible(page.get_by_role("button", name=label, exact=False))
            if btn is None and is_real_page:
                btn = _quiet(lambda lbl=label: _visible(page.locator(f'button[aria-label*="{lbl}" i]')))
            if btn is not None:
                _mute_local_av(page, keep_mic=keep_mic)
            if btn is not None and _quiet(lambda b=btn: (b.click(timeout=2_000), True)):
                if is_real_page:
                    _log(f"Clicked pre-join button: {label!r}")
                if label == "Ask to join":
                    state.set(lobby_waiting=True)
                return

        join_here = _visible_join_here_too(page)
        if join_here is not None:
            _mute_local_av(page, keep_mic=keep_mic)
            if _quiet(lambda: (join_here.click(timeout=3_000), True)):
                return
        if _visible(page.get_by_role("button", name="Switch here", exact=False)) is not None:
            other_ways = _visible(page.get_by_role("button", name="Other ways to join", exact=False))
            if other_ways is not None:
                _mute_local_av(page, keep_mic=keep_mic)
                if _quiet(lambda: (other_ways.click(timeout=3_000), True)):
                    menu_deadline = min(deadline, time.time() + 5.0)
                    while True:
                        join_here = _visible_join_here_too(page)
                        if join_here is not None and _quiet(lambda: (join_here.click(timeout=3_000), True)):
                            return
                        if time.time() >= menu_deadline:
                            break
                        time.sleep(0.25)
        if time.time() >= deadline:
            return
        time.sleep(0.5)


def _ensure_mic_on(page) -> str:
    """Unmute the bot once admitted in legacy OS-cable realtime mode."""
    muted = _visible(page.locator('button[aria-label*="Turn on microphone" i]'))
    if muted is not None and _quiet(lambda: (muted.click(timeout=3_000), True)):
        return "unmuted_clicked"
    if _visible(page.locator('button[aria-label*="Turn off microphone" i]')) is not None:
        return "unmuted"
    return "unknown"


def _process_local_say_requests(
    page,
    cfg: SimpleNamespace,
    state: _BotState,
    store: Optional[DialogueTranscriptStore],
    archive: Optional[ParticipantAudioArchive],
    dialogue: Optional[LiveDialogueController],
) -> bool:
    """Process pending local ``meet_say`` requests from ``say_queue/*.json`` (and ``say_queue.jsonl``)."""
    out_dir = getattr(cfg, "out_dir", None)
    if out_dir is None or not state.in_call:
        return False

    requests: list[tuple[Optional[Path], int, str, str]] = []
    say_dir = out_dir / "say_queue"
    if say_dir.is_dir():
        for req_file in sorted(say_dir.glob("*.json")):
            payload = read_json(req_file)
            try:
                req_file.unlink(missing_ok=True)
            except OSError:
                pass
            if not isinstance(payload, dict):
                continue
            req_id = int(payload.get("id") or int(time.time() * 1000))
            req_text = str(payload.get("text") or "").strip()
            req_voice = str(payload.get("voice") or "").strip()
            if req_text:
                requests.append((req_file, req_id, req_text, req_voice))

    jsonl_path = out_dir / "say_queue.jsonl"
    if jsonl_path.is_file():
        with contextlib.suppress(Exception):
            with say_queue_lock(jsonl_path):
                raw_lines = jsonl_path.read_text(encoding="utf-8").splitlines()
                if raw_lines:
                    jsonl_path.write_text("", encoding="utf-8")
                    for idx, raw_ln in enumerate(raw_lines, 1):
                        if not raw_ln.strip():
                            continue
                        item = json.loads(raw_ln)
                        if isinstance(item, dict) and str(item.get("text") or "").strip():
                            req_id = int(time.time() * 1000) + idx
                            requests.append((
                                None,
                                req_id,
                                str(item["text"]).strip(),
                                str(item.get("voice") or "").strip(),
                            ))

    if not requests:
        return False

    default_voice = getattr(cfg, "tts_voice", "ru_m5") or "ru_m5"
    tts_url = getattr(cfg, "tts_url", "http://127.0.0.1:8774/tts")
    guest_name = getattr(cfg, "guest_name", "Hermes Agent") or "Hermes Agent"

    for _p, req_id, req_text, req_voice in requests:
        eff_voice = req_voice or (dialogue.voice if dialogue is not None else default_voice)
        if dialogue is not None:
            dialogue.interrupt_for_manual_say(page)
        _log(f"Synthesizing meet_say (id={req_id}, voice={eff_voice!r}): {req_text[:120]}")
        try:
            synth_box: dict[str, Any] = {}

            def _run_synth(t=req_text, u=tts_url, v=eff_voice):
                try:
                    synth_box["res"] = synthesize_speech_wav(t, tts_url=u, voice=v)
                except Exception as s_exc:
                    synth_box["err"] = s_exc

            synth_thr = threading.Thread(target=_run_synth, name="meet-say-tts", daemon=True)
            synth_thr.start()
            mic_act = _set_mic_muted(page, False)
            if mic_act == "clicked_unmute":
                time.sleep(0.14)
            synth_thr.join(timeout=40.0)
            if "err" in synth_box:
                raise synth_box["err"]
            if "res" not in synth_box:
                raise RuntimeError("TTS synthesis timed out")
            audio_bytes, tts_backend = synth_box["res"]

            play_res = _play_wav_in_call(page, audio_bytes, warmup_sec=0.06)
            if not play_res.get("ok"):
                raise RuntimeError(f"WebAudio playback failed: {play_res.get('error')}")

            dur_s = float(play_res.get("durationSec") or 0.0)
            sched_s = float(play_res.get("scheduledSec") or (dur_s + 0.3))
            now_ts = time.time()
            speaking_until = max(float(state.get("_speakingUntil") or 0.0), now_ts + sched_s + 0.15)
            if dialogue is not None:
                dialogue.record_bot_speech(req_text, speaking_until=speaking_until)
                dialogue.responder.record_assistant_utterance(req_text)

            spoken_n = int(state.get("utterancesSpoken") or 0) + 1
            bytes_out = int(state.get("audioBytesOut") or 0) + len(audio_bytes)
            turns_total = state.transcript_lines
            if store is not None:
                now_ms = int(now_ts * 1000)
                turns_total = store.add_segment(
                    UtteranceSegment(
                        seq=1_000_000 + spoken_n,
                        speaker=guest_name,
                        text=req_text,
                        start_ms=now_ms,
                        end_ms=now_ms + max(100, int(dur_s * 1000)),
                        track_id="tts-out",
                    ),
                    archive_summary=archive.summary() if archive is not None else {},
                )
            state.set(
                micState="speaking",
                _speakingUntil=speaking_until,
                lastSayAckId=req_id,
                lastSayError=None,
                lastSayDurationSec=dur_s,
                utterancesSpoken=spoken_n,
                audioBytesOut=bytes_out,
                lastAudioOutAt=now_ts,
                lastSpokenAt=now_ts,
                lastSpokenText=req_text,
                ttsBackend=tts_backend,
                transcriptLines=turns_total,
            )
            _log(f"Playing meet_say ({tts_backend}, {dur_s:.2f}s, mic={mic_act})")
        except Exception as exc:
            _log(f"meet_say error (id={req_id}): {exc}")
            state.set(lastSayAckId=req_id, lastSayError=str(exc))
    return True


def _drain_screen_frames(
    page,
    screen_archive: ScreenShareArchive,
    state: _BotState,
    *,
    force: bool = False,
) -> None:
    """Poll the in-browser screen-share detector (0 FPS when idle) and persist unique keyframes."""
    frames = getattr(page, "frames", None) or [page]
    active_any = False
    presenter_any = ""
    ingested_any = False
    for fr in frames:
        res = _quiet(
            fr.evaluate,
            "(force) => window.__hermesMeetDrainScreens ? window.__hermesMeetDrainScreens({ force: Boolean(force) }) : null",
            force,
        )
        if not isinstance(res, dict):
            continue
        if res.get("active"):
            active_any = True
            if res.get("presenter"):
                presenter_any = str(res.get("presenter"))
        for item in (res.get("frames") or ()):
            if not isinstance(item, dict) or not item.get("dataUrl"):
                continue
            try:
                ev = screen_archive.ingest_frame(
                    str(item["dataUrl"]),
                    presenter=str(item.get("presenter") or presenter_any),
                    title=str(item.get("title") or ""),
                    ts_ms=item.get("tsMs"),
                    luma_diff=item.get("lumaDiff"),
                )
                if ev.get("ok"):
                    ingested_any = True
                    if ev.get("saved"):
                        _log(f"Screen keyframe saved [{ev.get('frameId')}] ({ev.get('presenter')}, {ev.get('width')}x{ev.get('height')})")
                    elif ev.get("reused"):
                        _log(f"Screen revisit reused [{ev.get('frameId')}] ({ev.get('presenter')})")
            except Exception as exc:
                _log(f"Screen capture ingest error: {exc}")
    prev_active = bool(state.get("screenShareActive"))
    screen_archive.set_active(active_any, presenter=presenter_any)
    if ingested_any or force or (active_any != prev_active):
        summ = screen_archive.summary()
        upd: dict[str, Any] = dict(
            screen_share_active=bool(summ.get("active")),
            screen_presenter=summ.get("presenter"),
            screen_frames_count=int(summ.get("uniqueFrames") or 0),
            screen_events_count=int(summ.get("totalEvents") or 0),
            last_screen_frame=summ.get("latestFrame"),
            screens_dir=summ.get("screensDir"),
        )
        if force:
            upd["screen_capture_ack_at"] = time.time()
        state.set(**upd)


def _drain_loop(
    page,
    cfg: _BotConfig,
    state: _BotState,
    rt: dict,
    stop_flag: dict,
    *,
    utt_queue: Optional[queue.Queue] = None,
    dialogue: Optional[LiveDialogueController] = None,
    store: Optional[DialogueTranscriptStore] = None,
    archive: Optional[ParticipantAudioArchive] = None,
    screen_archive: Optional[ScreenShareArchive] = None,
    stt_health: Optional[dict[str, Any]] = None,
) -> None:
    """Admission + WebRTC audio / caption / screen-share / dialogue drain loop."""
    deadline = (time.time() + cfg.duration_s) if getattr(cfg, "duration_s", None) else None
    lobby_deadline = time.time() + getattr(cfg, "lobby_timeout", 300.0)
    last_admission_check = last_captions_check = last_presence_check = last_screen_check = 0.0
    others_seen, alone_since = False, None
    legacy_realtime = bool(rt.get("enabled"))
    language = getattr(cfg, "caption_language", "")
    language_attempts = 0
    has_webrtc_runtime = (utt_queue is not None) and (getattr(page, "frames", None) is not None)
    poll_sleep = 0.10 if has_webrtc_runtime else 1.0
    recent_caption_speakers: collections.deque[tuple[float, str]] = collections.deque(maxlen=24)
    out_dir: Optional[Path] = getattr(cfg, "out_dir", None)

    while not _stop_requested(stop_flag, out_dir):
        now = time.time()
        if deadline and now > deadline:
            state.set(leave_reason="duration_expired")
            return
        if state.in_call and (now - last_presence_check) > 3.0:
            last_presence_check = now
            out = _out_of_call(page)
            if out is not None:
                state.set(leave_reason=out)
                return
            if _visible(page.get_by_text(_ALONE_TEXT_RE)) is None:
                others_seen, alone_since = True, None
            elif others_seen:
                alone_since = alone_since or now
                if now - alone_since >= _ALONE_GRACE_S:
                    state.set(leave_reason="alone")
                    return
        if not state.in_call and (now - last_admission_check) > (1.0 if has_webrtc_runtime else 3.0):
            last_admission_check = now
            if not _in_lobby(page) and _probe(page, _ADMISSION_PROBE_JS):
                mic_state = _mute_local_av(page, keep_mic=legacy_realtime)
                state.set(
                    in_call=True,
                    lobby_waiting=False,
                    joined_at=now,
                    mic_state=_ensure_mic_on(page) if legacy_realtime else mic_state,
                )
                if has_webrtc_runtime:
                    _log(f"Admitted to Google Meet call (micState={state.mic_state})")
            elif now > lobby_deadline:
                waited = int(lobby_deadline - state.join_attempted_at) if state.join_attempted_at else 0
                state.set(
                    error=f"lobby timeout — host never admitted the bot within {waited}s",
                    leave_reason="lobby_timeout",
                )
                return
            elif _probe(page, _DENIED_PROBE_JS):
                state.set(
                    error="Meet refused the join (host denied it, or Google turned the guest away)",
                    leave_reason="denied",
                )
                return
        if state.in_call and (not state.captions_on or language) and (now - last_captions_check) > 5.0:
            last_captions_check = now
            captions = _enable_captions(page)
            if captions is not None:
                state.set(captions_on=captions, captions_enabled_attempted=True)
            if captions is True and language:
                language_attempts += 1
                selected = _quiet(_set_caption_language, page, language)
                if selected or language_attempts >= 4:
                    if selected:
                        state.set(caption_language=language)
                    else:
                        state.set(
                            caption_language_error=f"Could not select {language!r}; using Meet's current language"
                        )
                    _install_caption_observer(page, state)
                    language = ""

        has_manual_say = False
        if has_webrtc_runtime and not legacy_realtime and out_dir is not None:
            _process_local_say_requests(page, cfg, state, store, archive, dialogue)
            say_dir = out_dir / "say_queue"
            has_manual_say = say_dir.is_dir() and any(say_dir.glob("*.json"))

        remote_speaking = False
        active_tracks = 0
        remote_voiced_ms: Optional[float] = None
        if has_webrtc_runtime and utt_queue is not None:
            flush_sig = (out_dir / "flush.signal") if out_dir is not None else None
            if flush_sig is not None and flush_sig.exists():
                with contextlib.suppress(OSError):
                    flush_sig.unlink(missing_ok=True)
                remote_speaking, active_tracks, remote_voiced_ms = _drain_webrtc_utterances(
                    page,
                    utt_queue,
                    state,
                    flush_first=True,
                    recent_caption_speakers=recent_caption_speakers,
                    bot_guest_name=cfg.guest_name,
                )
                wait_end = time.time() + 2.2
                while utt_queue.unfinished_tasks > 0 and time.time() < wait_end:
                    time.sleep(0.03)
                state.set(flushAckAt=time.time(), utterancesPending=utt_queue.qsize())
            else:
                remote_speaking, active_tracks, remote_voiced_ms = _drain_webrtc_utterances(
                    page,
                    utt_queue,
                    state,
                    flush_first=False,
                    recent_caption_speakers=recent_caption_speakers,
                    bot_guest_name=cfg.guest_name,
                )

        stt_unavailable = bool(stt_health and stt_health.get("consecutive_errors", 0) >= 2)
        use_caption_fallback = (
            (not has_webrtc_runtime)
            or (active_tracks == 0 and int(state.get("utterancesTranscribed") or 0) == 0)
            or stt_unavailable
        )
        try:
            queued = page.evaluate("window.__hermesMeetDrain && window.__hermesMeetDrain()")
            for entry in (e for e in (queued if isinstance(queued, list) else ()) if isinstance(e, dict)):
                speaker = str(entry.get("speaker", "")).strip()
                text_val = str(entry.get("text", "")).strip()
                if speaker:
                    recent_caption_speakers.append((now, speaker))
                if use_caption_fallback and text_val:
                    state.record_caption(speaker=speaker, text=text_val)
                if (
                    rt.get("session") is not None
                    and _looks_like_human_speaker(speaker, cfg.guest_name)
                    and _quiet(rt["session"].cancel_response)
                ):
                    state.set(last_barge_in_at=now)
        except Exception:
            if page.is_closed():
                state.set(leave_reason="page_closed")
                return

        if dialogue is not None:
            if state.in_call:
                dialogue.tick(
                    page,
                    remote_speaking=remote_speaking,
                    remote_voiced_ms=remote_voiced_ms,
                    has_manual_say=has_manual_say,
                )
            else:
                dialogue.reload_config_if_changed(page)
        elif has_webrtc_runtime and state.get("micState") == "speaking" and not has_manual_say:
            spk_until = float(state.get("_speakingUntil") or 0.0)
            if time.time() >= spk_until and not _is_speaking_in_call(page):
                mute_act = _set_mic_muted(page, True)
                _log(f"Manual TTS finished; re-muted mic ({mute_act})")
                state.set(micState="muted")

        if screen_archive is not None and state.in_call:
            scr_sig = (out_dir / "screen_capture.signal") if out_dir is not None else None
            force_scr = bool(scr_sig is not None and scr_sig.exists())
            if force_scr and scr_sig is not None:
                with contextlib.suppress(OSError):
                    scr_sig.unlink(missing_ok=True)
            if force_scr or (now - last_screen_check) >= 1.0:
                last_screen_check = now
                _drain_screen_frames(page, screen_archive, state, force=force_scr)

        if rt.get("session") is not None:
            state.set(
                audio_bytes_out=rt["session"].audio_bytes_out,
                last_audio_out_at=rt["session"].last_audio_out_at,
            )
        time.sleep(poll_sleep)


def _default_user_agent() -> str:
    sys_name = platform.system().lower()
    if sys_name == "windows":
        os_part = "Windows NT 10.0; Win64; x64"
    elif sys_name == "darwin":
        os_part = "Macintosh; Intel Mac OS X 10_15_7"
    else:
        os_part = "X11; Linux x86_64"
    return f"Mozilla/5.0 ({os_part}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


_CONTEXT_ARGS = {
    "viewport": {"width": 1280, "height": 800},
    "user_agent": _default_user_agent(),
    "permissions": ["microphone", "camera"],
}


def _install_caption_observer(page, state: _BotState) -> None:
    try:
        page.evaluate(_CAPTION_OBSERVER_JS)
    except Exception as e:
        state.set(error=f"caption observer install failed: {e}")


def run_bot() -> int:
    cfg = _config_from_env()
    if not _is_safe_meet_url(cfg.url):
        sys.stderr.write(
            "google_meet bot: refusing to launch — HERMES_MEET_URL must be a "
            f"meet.google.com URL. got: {cfg.url!r}\n"
        )
        return 2
    if cfg.out_dir is None:
        sys.stderr.write("google_meet bot: HERMES_MEET_OUT_DIR is required\n")
        return 2

    meeting_id = _meeting_id_from_url(cfg.url)
    state = _BotState(out_dir=cfg.out_dir, meeting_id=meeting_id, url=cfg.url)

    stop_flag = {"stop": False}
    _sigs = [signal.SIGTERM, signal.SIGINT]
    if hasattr(signal, "SIGBREAK"):
        _sigs.append(signal.SIGBREAK)
    for sig in _sigs:
        signal.signal(sig, lambda _sig, _frame: stop_flag.__setitem__("stop", True))

    legacy_openai_rt = bool(cfg.realtime and getattr(cfg, "realtime_backend", "local") == "openai")
    rt = dict(enabled=legacy_openai_rt, bridge=None, bridge_info=None, session=None, speaker_thread=None)
    if rt["enabled"]:
        _setup_realtime(rt, cfg.realtime_api_key, state)
    elif cfg.realtime:
        state.set(realtime=True, realtime_ready=True, realtime_device="webaudio:virtual_mic")

    try:
        from playwright.sync_api import sync_playwright
    except ImportError as e:
        state.set(error=f"playwright not installed: {e}", exited=True)
        sys.stderr.write("google_meet bot: playwright is not installed. Run `hermes meet install`\n")
        if rt["bridge"]:
            rt["bridge"].teardown()
        return 3

    if rt["enabled"] and rt["bridge_info"] and rt["bridge_info"].get("platform") == "linux":
        os.environ["PULSE_SOURCE"] = rt["bridge_info"].get("device_name", "")

    context_args = dict(_CONTEXT_ARGS)
    if cfg.auth_state and Path(cfg.auth_state).is_file():
        context_args["storage_state"] = cfg.auth_state

    workers: list[threading.Thread] = []
    utt_queue: queue.Queue[Optional[dict[str, Any]]] = queue.Queue()
    dialogue: Optional[LiveDialogueController] = None
    archive: Optional[ParticipantAudioArchive] = None

    try:
        with sync_playwright() as pw:
            browser = _launch_browser(pw, cfg, legacy_openai_rt=bool(rt["enabled"]))
            context = browser.new_context(**context_args)
            if hasattr(context, "add_init_script"):
                _quiet(context.add_init_script, _STEALTH_INIT_JS)
                _quiet(
                    context.add_init_script,
                    build_webrtc_init_script(
                        bot_guest_name=cfg.guest_name,
                        override_get_user_media=(not rt["enabled"]),
                    ),
                )
                _quiet(
                    context.add_init_script,
                    build_screen_capture_js(drain_global="__hermesMeetDrainScreens"),
                )
            page = context.new_page()
            target_url = (
                cfg.url
                if cfg.url.startswith(("http://127.0.0.1:", "http://localhost:"))
                else _force_english_ui(cfg.url)
            )
            try:
                page.goto(target_url, wait_until="domcontentloaded", timeout=30_000)
            except Exception as e:
                _quiet(lambda: context.close())
                _quiet(lambda: browser.close())
                _teardown_realtime(rt)
                state.set(error=f"navigate failed: {e}", exited=True)
                return 4

            _log(
                f"Navigated to {cfg.url} (pid={os.getpid()}, headed={cfg.headed}, "
                f"auto_reply={cfg.auto_reply}, stt={cfg.stt_model}, tts_voice={cfg.tts_voice})"
            )
            archive = ParticipantAudioArchive(cfg.out_dir / "participants", sample_rate=16000)
            screen_archive = ScreenShareArchive(cfg.out_dir)
            store = DialogueTranscriptStore(cfg.out_dir, meeting_id=meeting_id, url=cfg.url)
            transcriber = SttTranscriber(
                stt_url=cfg.stt_url,
                stt_model=cfg.stt_model,
                language=cfg.language,
            )
            stt_health: dict[str, Any] = {"consecutive_errors": 0}
            dialogue = LiveDialogueController(
                cfg=cfg,
                state=state,
                store=store,
                archive=archive,
                utt_queue=utt_queue,
            )
            dialogue.responder.set_screen_context_provider(screen_archive.recent_context_lines)
            dialogue.start()
            if not cfg.auto_reply:
                threading.Thread(
                    target=warmup_tts,
                    args=(cfg.tts_url,),
                    name="meet-tts-warmup",
                    daemon=True,
                ).start()

            stt_lock = threading.Lock()
            transcribed_count = [0]

            def _stt_worker() -> None:
                while True:
                    job = utt_queue.get()
                    if job is None:
                        utt_queue.task_done()
                        break
                    try:
                        t_stt0 = time.perf_counter()
                        text = transcriber.transcribe_pcm(
                            job["pcm_bytes"],
                            sample_rate=job["sample_rate"],
                            tmp_dir=cfg.out_dir,
                        )
                        stt_ms = int(max(0, round((time.perf_counter() - t_stt0) * 1000)))
                        stt_health["consecutive_errors"] = transcriber.consecutive_errors
                        is_echo = (
                            bool(text)
                            and dialogue is not None
                            and dialogue.enabled
                            and job["speaker"].strip().lower() != cfg.guest_name.strip().lower()
                            and dialogue.is_echo(text)
                        )
                        if is_echo:
                            _log(f"STT echo suppressed [{job['speaker']}] ({stt_ms}ms): {text}")
                        else:
                            wav_str = ""
                            if cfg.save_wavs and text:
                                wav_path = archive.append_utterance(job["speaker"], job["pcm_bytes"])
                                wav_str = str(wav_path)
                            turns_total = store.turn_count()
                            if text:
                                turns_total = store.add_segment(
                                    UtteranceSegment(
                                        seq=job["seq"],
                                        speaker=job["speaker"],
                                        text=text,
                                        start_ms=job["start_ms"],
                                        end_ms=job["end_ms"],
                                        track_id=job["track_id"],
                                        participant_wav=wav_str,
                                    ),
                                    archive_summary=archive.summary(),
                                )
                                _log(f"STT [{job['speaker']}] ({stt_ms}ms): {text}")
                                if dialogue is not None:
                                    dialogue.on_human_segment(
                                        job["speaker"],
                                        text,
                                        speech_end_ts=job.get("speech_end_ts"),
                                        stt_latency_ms=stt_ms,
                                    )
                            with stt_lock:
                                transcribed_count[0] += 1
                                done_n = transcribed_count[0]
                            state.set(
                                utterancesTranscribed=done_n,
                                utterancesPending=utt_queue.qsize(),
                                transcriptLines=turns_total,
                                lastCaptionAt=time.time() if text else state.last_caption_at,
                                sttBackend=transcriber.last_backend,
                                participantWavs=archive.summary(),
                            )
                    except Exception as stt_exc:
                        stt_health["consecutive_errors"] = transcriber.consecutive_errors
                        _log(f"STT worker error: {stt_exc}")
                    finally:
                        utt_queue.task_done()

            workers = [
                threading.Thread(target=_stt_worker, name=f"meet-stt-{idx}", daemon=True)
                for idx in range(1, 3)
            ]
            for w in workers:
                w.start()

            _join(page, cfg, state, keep_mic=rt["enabled"])
            if not cfg.caption_language:
                _install_caption_observer(page, state)
            state.set(captioning=True, join_attempted_at=time.time())
            if rt["enabled"]:
                _start_realtime_speaker(rt, cfg, stop_flag, state)

            _drain_loop(
                page,
                cfg,
                state,
                rt,
                stop_flag,
                utt_queue=utt_queue,
                dialogue=dialogue,
                store=store,
                archive=archive,
                screen_archive=screen_archive,
                stt_health=stt_health,
            )

            if _stop_requested(stop_flag, cfg.out_dir) and not state.leave_reason:
                state.set(leave_reason="stop_requested")
            if dialogue is not None:
                dialogue.shutdown()
            if getattr(page, "frames", None) is not None:
                _drain_webrtc_utterances(page, utt_queue, state, flush_first=True, bot_guest_name=cfg.guest_name)
            _quiet(page.evaluate, _LEAVE_CALL_JS)
            _quiet(context.close)
            _quiet(browser.close)
            _teardown_realtime(rt)

            for _ in workers:
                utt_queue.put(None)
            for w in workers:
                w.join(timeout=20.0)

            state.set(
                in_call=False,
                captioning=False,
                utterancesPending=0,
                participantWavs=archive.summary() if archive is not None else {},
                exited=True,
            )
            _log(f"Bot exited cleanly (transcriptLines={state.transcript_lines}, leaveReason={state.leave_reason})")
            return 0
    except Exception as e:
        _log(f"UNHANDLED ERROR: {e}\n{traceback.format_exc()}")
        if dialogue is not None:
            _quiet(dialogue.shutdown)
        for _ in workers:
            utt_queue.put(None)
        for w in workers:
            w.join(timeout=5.0)
        _teardown_realtime(rt)
        state.set(error=f"unhandled: {e}", exited=True)
        return 1


def _looks_like_human_speaker(speaker: str, bot_guest_name: str) -> bool:
    """Whether a caption's speaker is probably a human rather than our own echo (Meet attributes
    our fake-mic audio to the bot's name; blank/unknown speakers are ambiguous — no barge-in)."""
    return bool(speaker and speaker.strip()) and (
        speaker.strip().lower() not in {"unknown", "you", bot_guest_name.strip().lower()})


_DURATION_UNITS = {"h": 3600.0, "m": 60.0, "s": 1.0}


def _parse_duration(raw: str) -> Optional[float]:
    """Parse ``30m`` / ``2h`` / ``90`` (seconds) → float seconds, or None."""
    if not raw:
        return None
    raw = raw.strip().lower()
    mult = _DURATION_UNITS.get(raw[-1:])
    try:
        return float(raw[:-1]) * mult if mult else float(raw)
    except ValueError:
        return None


if __name__ == "__main__":  # pragma: no cover — subprocess entry point
    sys.exit(run_bot())
