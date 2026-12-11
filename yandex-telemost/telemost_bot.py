"""Headless Yandex Telemost bot — per-participant WebRTC voice capture + STT dialogue builder."""

from __future__ import annotations

import base64
import collections
import concurrent.futures
import os
import platform
import queue
import re
import signal
import sys
import threading
import time
import traceback
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable, Optional

_HERMES_CORE_ROOT = os.environ.get("HERMES_CORE_ROOT", "").strip()
if _HERMES_CORE_ROOT and _HERMES_CORE_ROOT not in sys.path:
    sys.path.insert(0, _HERMES_CORE_ROOT)

from ._jsonfile import atomic_write_json, read_json
from .dialogue_engine import (
    DialogueResponder,
    compute_coalesce_delay,
    is_echo_of_spoken,
    is_meaningful_utterance,
    split_spoken_sentences,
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

TELEMOST_URL_RE = re.compile(
    r"^https://telemost\.(?:360\.)?yandex\.(?:ru|com|by|kz)/"
    r"(?:j/[A-Za-z0-9_-]+|[0-9]{10,})(?:[/?#].*)?$"
)

_DURATION_UNITS = {"h": 3600.0, "m": 60.0, "s": 1.0}
_ALONE_GRACE_S = 120.0


def is_safe_telemost_url(url: str) -> bool:
    """True when *url* is an explicit Yandex Telemost meeting URL."""
    if not isinstance(url, str):
        return False
    s = url.strip()
    if os.environ.get("_HERMES_TELEMOST_ALLOW_LOCAL_TEST_URL") == "1" and s.startswith("http://127.0.0.1:"):
        return True
    return bool(TELEMOST_URL_RE.match(s))


def meeting_id_from_url(url: str) -> str:
    m = re.search(r"telemost\.(?:360\.)?yandex\.[a-z]+/(?:j/)?([A-Za-z0-9_-]{6,})", url or "")
    return f"tm-{m.group(1)}" if m else f"tm-{int(time.time())}"


def parse_duration(raw: str) -> Optional[float]:
    if not raw:
        return None
    raw = raw.strip().lower()
    mult = _DURATION_UNITS.get(raw[-1:])
    try:
        return float(raw[:-1]) * mult if mult else float(raw)
    except ValueError:
        return None


def default_user_agent() -> str:
    sys_name = platform.system().lower()
    if sys_name == "windows":
        os_part = "Windows NT 10.0; Win64; x64"
    elif sys_name == "darwin":
        os_part = "Macintosh; Intel Mac OS X 10_15_7"
    else:
        os_part = "X11; Linux x86_64"
    return f"Mozilla/5.0 ({os_part}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


def find_chromium_executable() -> Optional[str]:
    """Locate Hermes PM-installed Chromium first, falling back to Playwright's bundled binary."""
    roots: list[Path] = []
    env_home = os.environ.get("HERMES_HOME", "").strip()
    if env_home:
        roots.append(Path(env_home))
    local_app = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app:
        roots.append(Path(local_app) / "hermes")
    roots.append(Path.home() / ".hermes")

    rel_candidates = (
        Path("chrome-win64") / "chrome.exe",
        Path("chrome-win") / "chrome.exe",
        Path("chrome-linux") / "chrome",
        Path("chrome-linux64") / "chrome",
        Path("chrome-mac") / "Chromium.app" / "Contents" / "MacOS" / "Chromium",
        Path("chrome-mac-arm64") / "Google Chrome for Testing.app" / "Contents" / "MacOS" / "Google Chrome for Testing",
    )
    for root in roots:
        tools_dir = root / "tools"
        if not tools_dir.is_dir():
            continue
        for chrom_dir in sorted(tools_dir.glob("chromium-*"), reverse=True):
            for rel in rel_candidates:
                exe = chrom_dir / rel
                if exe.is_file():
                    return str(exe)
    env_exe = os.environ.get("HERMES_CHROMIUM_EXECUTABLE", "").strip()
    if env_exe and Path(env_exe).is_file():
        return env_exe
    return None


def _log(msg: str) -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    try:
        sys.stdout.write(f"[{ts}] [telemost_bot] {msg}\n")
        sys.stdout.flush()
    except Exception:
        pass


def _quiet(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except Exception:
        return None


def _visible(locator):
    return _quiet(lambda: locator.first if locator.first.count() and locator.first.is_visible() else None)


class BotState:
    """Thread-safe meeting status writer flushed atomically to ``status.json``."""

    def __init__(self, out_dir: Path, meeting_id: str, url: str) -> None:
        self._lock = threading.Lock()
        self.out_dir = out_dir
        self.status_path = out_dir / "status.json"
        self.data: dict[str, Any] = {
            "meetingId": meeting_id,
            "url": url,
            "inCall": False,
            "lobbyWaiting": False,
            "joinAttemptedAt": None,
            "joinedAt": None,
            "activeTracks": 0,
            "participants": [],
            "participantWavs": {},
            "utterancesQueued": 0,
            "utterancesPending": 0,
            "utterancesTranscribed": 0,
            "transcriptLines": 0,
            "lastUtteranceAt": None,
            "sttBackend": None,
            "transcriptPath": str(out_dir / "transcript.txt"),
            "markdownPath": str(out_dir / "transcript.md"),
            "segmentsPath": str(out_dir / "segments.jsonl"),
            "participantsAudioDir": str(out_dir / "participants"),
            "micState": "muted",
            "utterancesSpoken": 0,
            "lastSpokenAt": None,
            "lastSpokenText": None,
            "lastSayAckId": 0,
            "lastSayDurationSec": 0.0,
            "lastSayError": None,
            "ttsBackend": None,
            "remoteSpeaking": False,
            "autoReply": False,
            "dialogueStandby": False,
            "dialogueBackend": None,
            "dialogueTurns": 0,
            "dialogueReplies": 0,
            "dialogueModel": None,
            "lastDialogueReply": None,
            "lastReplyLatencyMs": None,
            "lastSpeechEndToFirstAudioMs": None,
            "lastSttLatencyMs": None,
            "lastLlmFirstSentenceMs": None,
            "lastTtsFirstChunkMs": None,
            "lastBargeInAt": None,
            "lastBargeInStopLatencyMs": None,
            "dialogueWarmup": None,
            "screenShareActive": False,
            "screenPresenter": None,
            "screenFramesCount": 0,
            "screenEventsCount": 0,
            "lastScreenFrame": None,
            "screensDir": str(out_dir / "screens"),
            "screenCaptureAckAt": None,
            "leaveReason": None,
            "error": None,
            "exited": False,
            "pid": os.getpid(),
        }
        out_dir.mkdir(parents=True, exist_ok=True)
        self.flush()

    def set(self, **kwargs: Any) -> None:
        with self._lock:
            self.data.update(kwargs)
            self.data["pid"] = os.getpid()
            snapshot = dict(self.data)
        atomic_write_json(self.status_path, snapshot)

    def get(self, key: str, default: Any = None) -> Any:
        with self._lock:
            return self.data.get(key, default)

    def flush(self) -> None:
        self.set()


_CONTINUE_IN_BROWSER_RE = re.compile(
    r"Продолжить в браузере|Открыть в браузере|Подключиться в браузере|Continue in browser|Open in browser",
    re.IGNORECASE,
)
# Exclude bare 'Войти' so Yandex 360 account-login buttons are never clicked during guest join
_JOIN_BTN_RE = re.compile(
    r"^(?:Подключиться(?: к встрече)?|Войти на встречу|Присоединиться(?: к встрече)?|Join(?: meeting| call)?)$",
    re.IGNORECASE,
)
_MUTE_MIC_RE = re.compile(
    r"Выключить микрофон|Отключить микрофон|Turn off microphone|Mute microphone",
    re.IGNORECASE,
)
_MUTE_CAM_RE = re.compile(
    r"Выключить камеру|Отключить камеру|Выключить видео|Turn off camera|Stop video",
    re.IGNORECASE,
)
_LOBBY_RE = re.compile(
    r"Организатор скоро впустит|Жд[её]м,? когда организатор|Ожидание подтверждения|в комнате ожидания|Waiting for (?:the )?host",
    re.IGNORECASE,
)
_DENIED_RE = re.compile(
    r"Организатор отклонил|Не удалось подключиться|Такой встречи нет|Ссылка устарела|доступ запрещ[её]н|denied your request",
    re.IGNORECASE,
)
_ENDED_RE = re.compile(
    r"Встреча заверш(?:илась|ена)|Конференция завершена|Вы вышли из встречи|Вас удалили|Meeting (?:has )?ended|You left the meeting",
    re.IGNORECASE,
)
_WRAPPER_SHELL_PROBE_JS = r"""
(() => {
  const hasGlobalBar = !!document.querySelector('[data-testid="orb-global-bar"], [data-test-id="orb-global-bar"]');
  if (!hasGlobalBar) return false;
  const hasCallRoot = !!document.querySelector(
    '[data-testid="call-content"], [data-test-id="call-content"], ' +
    '[data-testid="join-call-screen"], [data-test-id="join-call-screen"], ' +
    '[data-testid="enter-conference-button"], [data-test-id="enter-conference-button"], ' +
    '.GoloomParticipantsRenderer, [data-telemost-in-call="1"]'
  );
  return !hasCallRoot;
})();
"""
_JOIN_CONNECTING_PROBE_JS = r"""
(() => {
  const btn = document.querySelector('[data-testid="enter-conference-button"], [data-test-id="enter-conference-button"]');
  if (!btn) return false;
  return !!btn.querySelector('[data-testid="orb-spinner"], [data-test-id="orb-spinner"], [aria-label="Loading" i]');
})();
"""
_FEEDBACK_MODAL_PROBE_JS = r"""
(() => {
  const isVis = (el) => {
    if (!el) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const els = document.querySelectorAll(
    '[data-testid="telemost-feedback-modal"], [data-test-id="telemost-feedback-modal"], ' +
    '[data-testid="telemost-feedback-submit"], [data-test-id="telemost-feedback-submit"]'
  );
  return Array.from(els).some(isVis);
})();
"""
_LEAVE_CLICK_JS = r"""
(() => {
  const isVis = (el) => {
    if (!el) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const hasGlobalBar = !!document.querySelector('[data-testid="orb-global-bar"], [data-test-id="orb-global-bar"]');
  const hasCallRoot = !!document.querySelector(
    '[data-testid="call-content"], [data-test-id="call-content"], .GoloomParticipantsRenderer, [data-telemost-in-call="1"]'
  );
  if (hasGlobalBar && !hasCallRoot) return null;
  const sels = [
    '[data-testid="end-call-alt-button"], [data-test-id="end-call-alt-button"]',
    '[data-testid*="end-call" i], [data-test-id*="end-call" i]',
    '[data-testid*="leave" i], [data-test-id*="leave" i], [data-testid*="hangup" i], [data-test-id*="hangup" i]',
    'button[aria-label*="Выйти из встречи" i], button[aria-label*="Выйти" i], button[aria-label*="Покинуть" i], button[aria-label*="Leave" i]',
    'button[title*="Выйти из встречи" i], button[title*="Выйти" i], button[title*="Покинуть" i]',
    'button[aria-label*="Завершить" i]',
  ];
  for (const s of sels) {
    const btn = Array.from(document.querySelectorAll(s)).find(isVis);
    if (btn) {
      const desc = btn.getAttribute('data-testid') || btn.getAttribute('data-test-id') || btn.getAttribute('aria-label') || btn.innerText || s;
      btn.click();
      return String(desc).trim();
    }
  }
  return null;
})();
"""
_ADMISSION_PROBE_JS = r"""
(() => {
  if (document.documentElement && document.documentElement.getAttribute('data-telemost-in-call') === '1') return true;
  const isVis = (el) => {
    if (!el) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const hasGlobalBar = !!document.querySelector('[data-testid="orb-global-bar"], [data-test-id="orb-global-bar"]');
  const hasCallRoot = !!document.querySelector(
    '[data-testid="call-content"], [data-test-id="call-content"], .GoloomParticipantsRenderer'
  );
  if (hasGlobalBar && !hasCallRoot) return false;
  const prejoinEls = document.querySelectorAll(
    '[data-testid="join-call-screen"], [data-test-id="join-call-screen"], ' +
    '[data-testid="enter-conference-button"], [data-test-id="enter-conference-button"]'
  );
  if (Array.from(prejoinEls).some(isVis)) return false;
  const sels = [
    '[data-testid="end-call-alt-button"], [data-test-id="end-call-alt-button"]',
    '.GoloomParticipantsRenderer',
    '[data-testid="participants-button"], [data-test-id="participants-button"]',
    '[data-testid*="end-call" i], [data-test-id*="end-call" i]',
    '[data-testid*="leave" i], [data-test-id*="leave" i], [data-testid*="hangup" i], [data-test-id*="hangup" i]',
    'button[aria-label*="Выйти из встречи" i], button[aria-label*="Покинуть" i], button[aria-label*="Leave" i]',
    'button[title*="Выйти из встречи" i], button[title*="Покинуть" i]',
  ];
  return sels.some((s) => Array.from(document.querySelectorAll(s)).some(isVis));
})();
"""


def _all_live_frames(page) -> list[Any]:
    raw_frames = getattr(page, "frames", None)
    if not isinstance(raw_frames, (list, tuple)) or not raw_frames:
        return [page]
    out: list[Any] = []
    for fr in raw_frames:
        try:
            if hasattr(fr, "is_detached") and fr.is_detached():
                continue
            f_url = getattr(fr, "url", "") or ""
            if f_url in ("", "about:blank"):
                continue
            out.append(fr)
        except Exception:
            continue
    return out


def _is_call_child_frame(page, frame) -> bool:
    main_fr = getattr(page, "main_frame", None)
    if main_fr is not None and frame == main_fr:
        return False
    f_url = (getattr(frame, "url", "") or "").lower()
    if "/private-join/" in f_url:
        return True
    if "telemost." in f_url and not bool(_quiet(frame.evaluate, _WRAPPER_SHELL_PROBE_JS)):
        return True
    return False


def _candidate_call_frames(page) -> list[Any]:
    frames = _all_live_frames(page)
    child_calls = [fr for fr in frames if _is_call_child_frame(page, fr)]
    if child_calls:
        child_calls.sort(key=lambda fr: 0 if "/private-join/" in (getattr(fr, "url", "") or "").lower() else 1)
        return child_calls
    main_fr = getattr(page, "main_frame", None)
    fallback = [fr for fr in frames if main_fr is None or fr == main_fr]
    return [fr for fr in fallback if not bool(_quiet(fr.evaluate, _WRAPPER_SHELL_PROBE_JS))]


def _frames_have_text(frames: list[Any], pattern: re.Pattern) -> bool:
    return any(_visible(fr.get_by_text(pattern)) is not None for fr in frames)


def _probe_in_call(page) -> Optional[Any]:
    for fr in _candidate_call_frames(page):
        if bool(_quiet(fr.evaluate, _ADMISSION_PROBE_JS)):
            return fr
    return None


_SET_MIC_STATE_JS = r"""
(wantMuted) => {
  const isVis = (el) => {
    if (!el) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const hasGlobalBar = !!document.querySelector('[data-testid="orb-global-bar"], [data-test-id="orb-global-bar"]');
  const hasCallRoot = !!document.querySelector(
    '[data-testid="call-content"], [data-test-id="call-content"], .GoloomParticipantsRenderer, [data-telemost-in-call="1"]'
  );
  if (hasGlobalBar && !hasCallRoot) return null;

  const muteRe = /Выключить микрофон|Отключить микрофон|Turn off microphone|Mute microphone/i;
  const unmuteRe = /Включить микрофон|Turn on microphone|Unmute microphone/i;
  const candidates = Array.from(document.querySelectorAll(
    '[data-testid="turn-on-mic-button"], [data-test-id="turn-on-mic-button"], ' +
    '[data-testid="turn-off-mic-button"], [data-test-id="turn-off-mic-button"], ' +
    '[data-testid="call-toolbar"] button, [data-test-id="call-toolbar"] button, ' +
    'button[aria-label*="микрофон" i], button[title*="микрофон" i], button[aria-label*="microphone" i]'
  )).filter(isVis);

  for (const btn of candidates) {
    const tid = (btn.getAttribute('data-testid') || btn.getAttribute('data-test-id') || '').trim();
    if (tid === 'mute-audio') continue;
    const label = (btn.getAttribute('aria-label') || btn.getAttribute('title') || btn.innerText || '').trim();
    const isCurrentlyMuted = unmuteRe.test(label) || (!muteRe.test(label) && tid === 'turn-on-mic-button');
    const isCurrentlyLive = muteRe.test(label) || (!unmuteRe.test(label) && tid === 'turn-off-mic-button');
    if (!isCurrentlyMuted && !isCurrentlyLive) continue;
    if (wantMuted) {
      if (isCurrentlyMuted) return 'already_muted';
      btn.click();
      return 'clicked_mute';
    } else {
      if (isCurrentlyLive) return 'already_unmuted';
      btn.click();
      return 'clicked_unmute';
    }
  }
  return null;
}
"""


def _set_mic_muted(page, want_muted: bool) -> Optional[str]:
    def _try_frames() -> Optional[str]:
        frames = _candidate_call_frames(page)
        ordered = sorted(frames, key=lambda f: 0 if _is_call_child_frame(page, f) else 1)
        for fr in ordered:
            act = _quiet(fr.evaluate, _SET_MIC_STATE_JS, bool(want_muted))
            if act:
                return str(act)
        return None

    res = _try_frames()
    if res is None and hasattr(page, "mouse"):
        _quiet(page.mouse.move, 640, 740)
        time.sleep(0.08)
        res = _try_frames()
    return res


def _play_wav_in_call_frame(page, audio_bytes: bytes, *, warmup_sec: float = 0.05) -> dict[str, Any]:
    b64_audio = base64.b64encode(audio_bytes).decode("ascii")
    frames = _candidate_call_frames(page) or _all_live_frames(page)
    ordered = sorted(frames, key=lambda f: 0 if _is_call_child_frame(page, f) else 1)
    last_err = "no call frame with WebAudio bridge"
    for fr in ordered:
        res = _quiet(
            fr.evaluate,
            "({ b64, warmupSec }) => window.__hermesTelemostPlayWavBase64 ? window.__hermesTelemostPlayWavBase64(b64, { warmupSec }) : null",
            {"b64": b64_audio, "warmupSec": float(warmup_sec)},
        )
        if isinstance(res, dict):
            if res.get("ok"):
                return res
            last_err = str(res.get("error") or last_err)
    raise RuntimeError(last_err)


def _is_speaking_in_any_frame(page) -> bool:
    for fr in (_candidate_call_frames(page) or _all_live_frames(page)):
        if bool(_quiet(fr.evaluate, "window.__hermesTelemostIsSpeaking ? window.__hermesTelemostIsSpeaking() : false")):
            return True
    return False


def _stop_playback_in_call_frame(page) -> int:
    stopped = 0
    frames = list(dict.fromkeys([*_all_live_frames(page), *_candidate_call_frames(page)]))
    for fr in frames:
        n = _quiet(fr.evaluate, "window.__hermesTelemostStopPlayback ? window.__hermesTelemostStopPlayback() : 0")
        if isinstance(n, int):
            stopped += n
    return stopped


def _click_leave(page) -> Optional[str]:
    for fr in _candidate_call_frames(page):
        clicked = _quiet(fr.evaluate, _LEAVE_CLICK_JS)
        if clicked:
            _log(f"Clicked leave button ({clicked!r}) in frame {(getattr(fr, 'url', '') or '')[:100]}")
            return str(clicked)
    return None


def _target_frames(target) -> list[Any]:
    if hasattr(target, "frames"):
        return _candidate_call_frames(target)
    return [target]


def _mute_prejoin_av(target) -> None:
    mute_specs = (
        ("[data-testid='turn-off-camera-button'], [data-test-id='turn-off-camera-button']", _MUTE_CAM_RE, "camera"),
        ("[data-testid='turn-off-mic-button'], [data-test-id='turn-off-mic-button']", _MUTE_MIC_RE, "mic"),
    )
    for fr in _target_frames(target):
        for css_sel, pattern, label in mute_specs:
            btn = _visible(fr.locator(css_sel))
            if btn is not None:
                aria = (_quiet(btn.get_attribute, "aria-label") or _quiet(btn.get_attribute, "title") or "").strip()
                if aria and not pattern.search(aria):
                    btn = None
            if btn is None:
                btn = _visible(fr.get_by_role("button", name=pattern))
            if btn is not None and _quiet(lambda b=btn: (b.click(timeout=2_000), True)):
                _log(f"Muted {label} in frame {(getattr(fr, 'url', '') or '')[:100]}")


def _fill_guest_name(target, guest_name: str) -> bool:
    selectors = (
        'input[data-testid="orb-textinput-input"], input[data-test-id="orb-textinput-input"]',
        'input[placeholder*="имя" i]',
        'input[placeholder*="name" i]',
        'input[aria-label*="имя" i]',
        'input[aria-label*="name" i]',
        '[data-testid*="name" i] input, [data-test-id*="name" i] input',
        'input[name*="name" i]',
        '[data-testid="join-call-screen"] input, [data-test-id="join-call-screen"] input',
        'input[type="text"]',
    )
    for fr in _target_frames(target):
        for sel in selectors:
            box = _visible(fr.locator(sel))
            if box is not None:
                cur = (_quiet(box.input_value) or "").strip()
                if cur != guest_name.strip():
                    _quiet(box.fill, guest_name, timeout=2_000)
                    _log(f"Filled guest name {guest_name!r} (was {cur!r}) via {sel} in {(getattr(fr, 'url', '') or '')[:90]}")
                return True
    return False


def _join_telemost(
    page,
    guest_name: str,
    state: BotState,
    timeout: float = 65.0,
    *,
    stop_flag: Optional[dict] = None,
    out_dir: Optional[Path] = None,
) -> Optional[Any]:
    t0 = time.time()
    deadline = t0 + timeout
    last_continue_click = 0.0
    join_clicked_at = 0.0
    last_progress_log = 0.0
    name_filled = False

    while time.time() < deadline:
        if stop_flag is not None and _stop_requested(stop_flag, out_dir):
            _log("Stop signal received during pre-join; aborting join loop")
            return None
        now = time.time()
        admitted_fr = _probe_in_call(page)
        if admitted_fr is not None:
            _mute_prejoin_av(admitted_fr)
            state.set(inCall=True, lobbyWaiting=False, joinedAt=now)
            _log(f"Admitted to call (inCall=True) after {now - t0:.1f}s in frame {(getattr(admitted_fr, 'url', '') or '')[:100]}")
            return admitted_fr

        live_frames = _all_live_frames(page)
        if _frames_have_text(live_frames, _DENIED_RE):
            _log("Detected denied/invalid meeting banner during join")
            return None

        call_frames = _candidate_call_frames(page)
        if join_clicked_at > 0 and _frames_have_text(call_frames or live_frames, _LOBBY_RE):
            state.set(lobbyWaiting=True)
            _log("Entered waiting room (lobbyWaiting=True); waiting for host admission")
            return None

        # 1. Dismiss 'Continue in browser' interstitial on wrapper frame until call iframe mounts
        has_child_call = any(_is_call_child_frame(page, f) for f in call_frames)
        if not has_child_call and join_clicked_at == 0.0 and (now - last_continue_click) >= 2.5:
            for fr in live_frames:
                clicked_cont = False
                for role in ("button", "link"):
                    cont = _visible(fr.get_by_role(role, name=_CONTINUE_IN_BROWSER_RE))
                    if cont is not None and _quiet(lambda c=cont: (c.click(timeout=2_500), True)):
                        last_continue_click = time.time()
                        clicked_cont = True
                        _log(f"Clicked 'Continue in browser' ({role}) in frame {(getattr(fr, 'url', '') or '')[:100]}")
                        time.sleep(0.5)
                        break
                if clicked_cont:
                    break

        # 2-4. Inside candidate call frame(s) (e.g. /private-join/...), fill guest name, mute A/V, click Join
        for fr in call_frames:
            if _fill_guest_name(fr, guest_name):
                name_filled = True
            _mute_prejoin_av(fr)
            if bool(_quiet(fr.evaluate, _JOIN_CONNECTING_PROBE_JS)):
                continue
            if (now - join_clicked_at) < 6.0:
                continue
            join_btn = _visible(
                fr.locator('[data-testid="enter-conference-button"], [data-test-id="enter-conference-button"]')
            )
            if join_btn is None:
                join_btn = _visible(fr.get_by_role("button", name=_JOIN_BTN_RE))
            if join_btn is not None and _quiet(lambda jb=join_btn: (jb.click(timeout=3_000), True)):
                join_clicked_at = time.time()
                _log(f"Clicked conference join button in frame {(getattr(fr, 'url', '') or '')[:100]}")
                time.sleep(0.8)
                break

        if (now - last_progress_log) >= 6.0:
            last_progress_log = now
            urls = [(getattr(f, "url", "") or "")[:80] for f in live_frames]
            _log(
                f"Join wait: elapsed={now - t0:.1f}s frames={len(live_frames)} call_frames={len(call_frames)} "
                f"name_filled={name_filled} join_clicked={join_clicked_at > 0} urls={urls}"
            )
        time.sleep(0.5)

    _log(f"Join loop timed out after {timeout:.1f}s without entering call")
    return None


def _stop_requested(stop_flag: dict, out_dir: Optional[Path]) -> bool:
    return bool(stop_flag.get("stop")) or bool(out_dir is not None and (out_dir / "stop.signal").is_file())


def _config_from_env() -> SimpleNamespace:
    env = os.environ.get
    out_raw = env("HERMES_TELEMOST_OUT_DIR", "").strip()
    return SimpleNamespace(
        url=env("HERMES_TELEMOST_URL", "").strip(),
        out_dir=Path(out_raw) if out_raw else None,
        headed=env("HERMES_TELEMOST_HEADED", "").lower() in {"1", "true", "yes"},
        auth_state=env("HERMES_TELEMOST_AUTH_STATE", "").strip(),
        guest_name=env("HERMES_TELEMOST_GUEST_NAME", "Hermes Agent").strip() or "Hermes Agent",
        duration_s=parse_duration(env("HERMES_TELEMOST_DURATION", "")),
        language=env("HERMES_TELEMOST_LANGUAGE", "ru").strip(),
        stt_url=env("HERMES_TELEMOST_STT_URL", "http://127.0.0.1:8765/v1/audio/transcriptions").strip(),
        stt_model=env("HERMES_TELEMOST_STT_MODEL", "gigaam-v4").strip(),
        tts_url=env("HERMES_TELEMOST_TTS_URL", "http://127.0.0.1:8774/tts").strip(),
        tts_voice=env("HERMES_TELEMOST_TTS_VOICE", "ru_m5").strip() or "ru_m5",
        save_wavs=env("HERMES_TELEMOST_SAVE_WAVS", "1").lower() not in {"0", "false", "no"},
        auto_reply=env("HERMES_TELEMOST_AUTO_REPLY", "0").lower() in {"1", "true", "yes", "on"},
        dialogue_prompt=env("HERMES_TELEMOST_DIALOGUE_PROMPT", "").strip(),
        dialogue_model=env("HERMES_TELEMOST_DIALOGUE_MODEL", "").strip(),
        lobby_timeout=float(env("HERMES_TELEMOST_LOBBY_TIMEOUT", "300")),
    )


def _drain_page_utterances(page, utt_queue: queue.Queue, state: BotState, *, flush_first: bool = False) -> bool:
    frames = _all_live_frames(page)
    if not frames:
        return False
    utterances: list[Any] = []
    participants: list[str] = []
    active_tracks = 0
    remote_speaking = False
    any_payload = False

    for fr in frames:
        if flush_first:
            _quiet(fr.evaluate, "window.__hermesTelemostFlushAll && window.__hermesTelemostFlushAll()")
        payload = _quiet(fr.evaluate, "window.__hermesTelemostDrain && window.__hermesTelemostDrain()")
        if not isinstance(payload, dict):
            continue
        any_payload = True
        utterances.extend(payload.get("utterances") or [])
        participants.extend(str(p) for p in (payload.get("participants") or []) if p)
        active_tracks += int(payload.get("activeTracks") or 0)
        if payload.get("remoteSpeaking"):
            remote_speaking = True

    if not any_payload:
        return False

    enqueued = 0
    for item in utterances:
        if not isinstance(item, dict) or not item.get("pcmBase64"):
            continue
        try:
            pcm_bytes = base64.b64decode(item["pcmBase64"])
        except Exception:
            continue
        utt_queue.put({
            "seq": int(item.get("seq") or 0),
            "speaker": str(item.get("speaker") or "Участник"),
            "track_id": str(item.get("trackId") or ""),
            "start_ms": int(item.get("startMs") or int(time.time() * 1000)),
            "end_ms": int(item.get("endMs") or int(time.time() * 1000)),
            "speech_end_ms": int(item.get("speechEndMs") or item.get("endMs") or int(time.time() * 1000)),
            "sample_rate": int(item.get("sampleRate") or 16000),
            "pcm_bytes": pcm_bytes,
        })
        enqueued += 1

    prev_tracks = int(state.get("activeTracks") or 0)
    prev_parts = list(state.get("participants") or [])
    known = list(dict.fromkeys([*prev_parts, *participants]))
    if active_tracks != prev_tracks or known != prev_parts or enqueued > 0:
        _log(f"WebRTC drain: activeTracks={active_tracks} participants={known} newlyQueued={enqueued}")
    state.set(
        activeTracks=active_tracks,
        participants=known,
        remoteSpeaking=remote_speaking,
        utterancesQueued=int(state.get("utterancesQueued") or 0) + enqueued,
        utterancesPending=utt_queue.qsize(),
    )
    return remote_speaking


class LiveDialogueController:
    """In-daemon continuous voice dialogue pipeline with streaming LLM, sentence TTS & barge-in."""

    def __init__(
        self,
        *,
        cfg: SimpleNamespace,
        state: BotState,
        store: DialogueTranscriptStore,
        archive: ParticipantAudioArchive,
        utt_queue: queue.Queue,
        responder: Optional[DialogueResponder] = None,
        tts_fn: Optional[Callable[..., tuple[bytes, str]]] = None,
        warmup_tts_fn: Optional[Callable[..., bool]] = None,
        probe_stt_fn: Optional[Callable[..., dict[str, bool]]] = None,
        coalesce_sec: float = 0.28,
        coalesce_incomplete_sec: float = 0.75,
        max_coalesce_sec: float = 2.20,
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
                oldest = sorted(self._gen_committed)[:-32]
                for old_g in oldest:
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

    def _start_background_warmup(self) -> None:
        with self._lock:
            if self._warming:
                return
            self._warming = True

        def _warm() -> None:
            t0 = time.perf_counter()
            try:
                with concurrent.futures.ThreadPoolExecutor(
                    max_workers=3, thread_name_prefix="telemost-warmup"
                ) as pool:
                    fut_tts = pool.submit(self.warmup_tts_fn, self.tts_url)
                    fut_stt = pool.submit(self.probe_stt_fn, self.stt_url, self.postprocess_url)
                    fut_llm = pool.submit(self.responder.warmup)
                    tts_ok = False
                    stt_res: dict[str, bool] = {"stt": False, "postprocess": False}
                    llm_ok = False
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

        threading.Thread(target=_warm, name="telemost-dialogue-warmup", daemon=True).start()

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
                self._stt_barge_detected_perf = None
                self._remote_speaking_streak = 0
                self._play_queue.clear()
                self._pending_turns.clear()
            self._finalize_gen_history(prev_gen)
            if was_auto_speaking and page is not None:
                _stop_playback_in_call_frame(page)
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
        cur_gen = 0
        with self._lock:
            if not self._in_flight_gen and not self._play_queue:
                self._auto_speaking = False
                self._remote_speaking_streak = 0
                cur_gen = self._gen_token
        if cur_gen:
            self._finalize_gen_history(cur_gen)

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
            with self._lock:
                self._remote_speaking_streak = 0
            _log(f"Dialogue suppressed speakerphone echo [{spk}]: {txt}")
            return False
        now = time.time()
        eff_speech_end = (
            float(speech_end_ts)
            if (speech_end_ts is not None and -1.0 <= (now - float(speech_end_ts)) <= 30.0)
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
        stopped = _stop_playback_in_call_frame(page) if page is not None else 0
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
            thread_name_prefix="telemost-dlg-tts",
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
            name=f"telemost-dlg-llm-{gen_token}",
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
                # Standby/ignored turn: discard tracking cleanly without committing fake reply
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

            play_res = _play_wav_in_call_frame(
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
                    _stop_playback_in_call_frame(page)
                    _set_mic_muted(page, True)
                break
            if finalize_now:
                self._finalize_gen_history(chunk["gen"])

            spoken_n = int(self.state.get("utterancesSpoken") or 0) + 1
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

    def tick(self, page, *, remote_speaking: bool = False, has_manual_say: bool = False) -> None:
        self.reload_config_if_changed(page)
        now = time.time()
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
                elif remote_speaking:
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
                    remote_speaking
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
                    or (elapsed_last >= max(self.max_coalesce_sec, 2.5))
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
                name=f"telemost-dialogue-turn-{my_gen}",
                daemon=True,
            ).start()

        if self.state.get("micState") == "speaking" and not has_manual_say and not self.has_pending_speech():
            spk_until = float(self.state.get("_speakingUntil") or 0.0)
            if time.time() >= spk_until and (page is None or not _is_speaking_in_any_frame(page)):
                mute_act = _set_mic_muted(page, True) if page is not None else "already_muted"
                self.on_playback_finished()
                _log(f"TTS playback finished; re-muted mic ({mute_act})")
                self.state.set(micState="muted")


def run_bot() -> int:
    cfg = _config_from_env()
    if not is_safe_telemost_url(cfg.url):
        sys.stderr.write(f"yandex_telemost bot: refusing unsafe URL: {cfg.url!r}\n")
        sys.stderr.flush()
        return 2
    if cfg.out_dir is None:
        sys.stderr.write("yandex_telemost bot: HERMES_TELEMOST_OUT_DIR is required\n")
        sys.stderr.flush()
        return 2

    meeting_id = meeting_id_from_url(cfg.url)
    _log(
        f"Starting bot pid={os.getpid()} meeting_id={meeting_id} url={cfg.url} "
        f"guest_name={cfg.guest_name!r} headed={cfg.headed} stt_model={cfg.stt_model!r}"
    )
    state = BotState(out_dir=cfg.out_dir, meeting_id=meeting_id, url=cfg.url)
    archive = ParticipantAudioArchive(cfg.out_dir / "participants", sample_rate=16000)
    screen_archive = ScreenShareArchive(cfg.out_dir)
    store = DialogueTranscriptStore(cfg.out_dir, meeting_id=meeting_id, url=cfg.url)
    transcriber = SttTranscriber(
        stt_url=cfg.stt_url, stt_model=cfg.stt_model, language=cfg.language
    )
    if not cfg.auto_reply:
        threading.Thread(
            target=warmup_tts,
            args=(cfg.tts_url,),
            name="telemost-tts-warmup",
            daemon=True,
        ).start()

    stop_flag = {"stop": False}
    _sigs = [signal.SIGTERM, signal.SIGINT]
    if hasattr(signal, "SIGBREAK"):
        _sigs.append(signal.SIGBREAK)
    for sig in _sigs:
        signal.signal(sig, lambda _s, _f: stop_flag.__setitem__("stop", True))

    try:
        from playwright.sync_api import sync_playwright
    except ImportError as exc:
        _log(f"FATAL: playwright not installed: {exc}")
        state.set(error=f"playwright not installed: {exc}", exited=True)
        return 3

    utt_queue: queue.Queue[Optional[dict[str, Any]]] = queue.Queue()
    dialogue = LiveDialogueController(
        cfg=cfg, state=state, store=store, archive=archive, utt_queue=utt_queue
    )
    dialogue.responder.set_screen_context_provider(screen_archive.recent_context_lines)
    dialogue.start()
    stt_counter_lock = threading.Lock()
    transcribed_count = [0]

    def _stt_worker() -> None:
        while True:
            job = utt_queue.get()
            if job is None:
                utt_queue.task_done()
                break
            try:
                wav_file_str = ""
                t_stt0 = time.perf_counter()
                text = transcriber.transcribe_pcm(
                    job["pcm_bytes"], sample_rate=job["sample_rate"], tmp_dir=cfg.out_dir
                )
                stt_ms = int(max(0, round((time.perf_counter() - t_stt0) * 1000)))
                turns_total = store.turn_count()
                is_speaker_echo = (
                    bool(text)
                    and dialogue.enabled
                    and job["speaker"].strip().lower() != cfg.guest_name.strip().lower()
                    and dialogue.is_echo(text)
                )
                if is_speaker_echo:
                    _log(f"STT echo suppressed [{job['speaker']}] ({stt_ms}ms): {text}")
                else:
                    if cfg.save_wavs:
                        wav_path = archive.append_utterance(job["speaker"], job["pcm_bytes"])
                        wav_file_str = str(wav_path)
                    if text:
                        seg = UtteranceSegment(
                            seq=job["seq"],
                            speaker=job["speaker"],
                            text=text,
                            start_ms=job["start_ms"],
                            end_ms=job["end_ms"],
                            track_id=job["track_id"],
                            participant_wav=wav_file_str,
                        )
                        turns_total = store.add_segment(seg, archive_summary=archive.summary())
                        _log(f"STT [{job['speaker']}] ({transcriber.last_backend}, {stt_ms}ms): {text}")
                        speech_end_ms = int(job.get("speech_end_ms") or job["end_ms"])
                        dialogue.on_human_segment(
                            job["speaker"],
                            text,
                            speech_end_ts=(speech_end_ms / 1000.0),
                            stt_latency_ms=stt_ms,
                        )
                with stt_counter_lock:
                    if text:
                        transcribed_count[0] += 1
                    cur_transcribed = transcribed_count[0]
                state.set(
                    utterancesTranscribed=cur_transcribed,
                    utterancesPending=utt_queue.qsize(),
                    transcriptLines=turns_total,
                    lastUtteranceAt=time.time() if text else state.get("lastUtteranceAt"),
                    sttBackend=transcriber.last_backend,
                    participantWavs=archive.summary(),
                )
            except Exception as exc:
                _log(f"STT error ({job.get('speaker')}): {exc}")
                state.set(error=f"STT error ({job.get('speaker')}): {exc}", utterancesPending=utt_queue.qsize())
            finally:
                utt_queue.task_done()

    workers = [
        threading.Thread(target=_stt_worker, name=f"telemost-stt-worker-{idx}", daemon=True)
        for idx in range(2)
    ]
    for w in workers:
        w.start()

    chrome_args = [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        "--autoplay-policy=no-user-gesture-required",
        "--disable-blink-features=AutomationControlled",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
    ]
    if not cfg.headed and os.environ.get("HERMES_TELEMOST_ENABLE_AUDIO_OUTPUT") != "1":
        chrome_args.append("--disable-audio-output")
    context_args: dict[str, Any] = {
        "viewport": {"width": 1280, "height": 800},
        "user_agent": default_user_agent(),
        "locale": "ru-RU",
        "permissions": ["microphone", "camera"],
    }
    if cfg.auth_state and Path(cfg.auth_state).is_file():
        context_args["storage_state"] = cfg.auth_state
        _log(f"Using saved auth storage_state: {cfg.auth_state}")

    try:
        with sync_playwright() as pw:
            launch_kw: dict[str, Any] = {
                "headless": not cfg.headed,
                "args": chrome_args,
            }
            chrom_exe = find_chromium_executable()
            if chrom_exe:
                launch_kw["executable_path"] = chrom_exe
            _log(f"Launching Chromium executable={chrom_exe or 'bundled'} headless={not cfg.headed}")
            browser = pw.chromium.launch(**launch_kw)
            context = browser.new_context(**context_args)
            context.add_init_script(build_webrtc_init_script(cfg.guest_name))
            context.add_init_script(build_screen_capture_js(drain_global="__hermesTelemostDrainScreens"))
            page = context.new_page()
            _log(f"Navigating to {cfg.url}")
            try:
                page.goto(cfg.url, wait_until="domcontentloaded", timeout=35_000)
            except Exception as exc:
                _log(f"ERROR: navigate failed: {exc}")
                state.set(error=f"navigate failed: {exc}", exited=True)
                for _ in workers:
                    utt_queue.put(None)
                for w in workers:
                    w.join(timeout=5)
                return 4

            _log("DOM content loaded; starting pre-join flow")
            state.set(joinAttemptedAt=time.time())
            admitted_frame = _join_telemost(page, cfg.guest_name, state, stop_flag=stop_flag, out_dir=cfg.out_dir)
            joined_in_child_frame = bool(admitted_frame is not None and _is_call_child_frame(page, admitted_frame))
            missing_child_frame_ticks = 0

            deadline = (time.time() + cfg.duration_s) if cfg.duration_s else None
            lobby_deadline = time.time() + cfg.lobby_timeout
            last_state_probe = 0.0
            last_screen_probe = 0.0
            others_seen = False
            alone_since: Optional[float] = None

            while not _stop_requested(stop_flag, cfg.out_dir):
                now = time.time()
                if deadline and now >= deadline:
                    _log("Max meeting duration reached; leaving")
                    state.set(leaveReason="duration_expired")
                    break

                if (now - last_state_probe) >= 2.0:
                    last_state_probe = now
                    if page.is_closed():
                        _log("Browser page closed")
                        state.set(leaveReason="page_closed")
                        break
                    live_frames = _all_live_frames(page)
                    call_frames = _candidate_call_frames(page)
                    if not state.get("inCall"):
                        in_lobby = _frames_have_text(call_frames or live_frames, _LOBBY_RE)
                        admitted_now = None if in_lobby else _probe_in_call(page)
                        if admitted_now is not None:
                            _mute_prejoin_av(admitted_now)
                            joined_in_child_frame = _is_call_child_frame(page, admitted_now)
                            state.set(inCall=True, lobbyWaiting=False, joinedAt=now)
                            _log(f"Admitted from lobby/post-join into frame {(getattr(admitted_now, 'url', '') or '')[:100]}")
                        elif _frames_have_text(live_frames, _DENIED_RE):
                            _log("Telemost refused connection or meeting does not exist")
                            state.set(error="Telemost refused or meeting not found", leaveReason="denied")
                            break
                        elif now > lobby_deadline:
                            _log("Lobby timeout waiting for host admission")
                            state.set(error="Lobby timeout waiting for host admission", leaveReason="lobby_timeout")
                            break
                    else:
                        ended_banner = _frames_have_text(live_frames, _ENDED_RE) or any(
                            bool(_quiet(fr.evaluate, _FEEDBACK_MODAL_PROBE_JS)) for fr in live_frames
                        )
                        if ended_banner:
                            _log("Detected remote call end / feedback screen")
                            state.set(leaveReason="call_ended")
                            break
                        if joined_in_child_frame:
                            if not any(_is_call_child_frame(page, fr) for fr in call_frames):
                                missing_child_frame_ticks += 1
                                if missing_child_frame_ticks >= 2:
                                    _log("Call child iframe detached; marking call_ended")
                                    state.set(leaveReason="call_ended")
                                    break
                            else:
                                missing_child_frame_ticks = 0
                        tracks_now = int(state.get("activeTracks") or 0)
                        if tracks_now > 0:
                            others_seen = True
                            alone_since = None
                        elif others_seen:
                            alone_since = alone_since or now
                            if (now - alone_since) >= _ALONE_GRACE_S:
                                _log("Alone grace window elapsed; leaving call")
                                state.set(leaveReason="alone")
                                break

                if state.get("inCall"):
                    say_dir = cfg.out_dir / "say_queue"
                    pending_says = sorted(say_dir.glob("*.json")) if say_dir.is_dir() else []
                    for req_file in pending_says:
                        req_obj = read_json(req_file)
                        try:
                            req_file.unlink(missing_ok=True)
                        except OSError:
                            pass
                        if not isinstance(req_obj, dict):
                            continue
                        req_id = int(req_obj.get("id") or int(time.time() * 1000))
                        say_text = str(req_obj.get("text") or "").strip()
                        say_voice = str(req_obj.get("voice") or cfg.tts_voice).strip() or cfg.tts_voice
                        if not say_text:
                            state.set(lastSayAckId=req_id, lastSayError="empty text")
                            continue
                        try:
                            synth_box: dict[str, Any] = {}

                            def _run_synth(txt: str = say_text, vc: str = say_voice) -> None:
                                try:
                                    synth_box["res"] = synthesize_speech_wav(
                                        txt, tts_url=cfg.tts_url, voice=vc
                                    )
                                except Exception as s_exc:
                                    synth_box["err"] = s_exc

                            synth_th = threading.Thread(
                                target=_run_synth, name="telemost-tts-synth", daemon=True
                            )
                            synth_th.start()
                            mic_act = _set_mic_muted(page, False)
                            unmuted_at = time.time()
                            synth_th.join()
                            if "err" in synth_box:
                                if mic_act == "clicked_unmute":
                                    _set_mic_muted(page, True)
                                raise synth_box["err"]
                            audio_bytes, tts_backend = synth_box["res"]
                            if mic_act == "clicked_unmute":
                                rem_wait = 0.18 - (time.time() - unmuted_at)
                                if rem_wait > 0:
                                    time.sleep(rem_wait)
                            play_res = _play_wav_in_call_frame(page, audio_bytes, warmup_sec=0.05)
                            dur_s = float(play_res.get("durationSec") or 0.0)
                            sched_s = float(play_res.get("scheduledSec") or (dur_s + 0.35))
                            speaking_until = max(
                                float(state.get("_speakingUntil") or 0.0),
                                time.time() + sched_s + 0.15,
                            )
                            spoken_n = int(state.get("utterancesSpoken") or 0) + 1
                            now_ms = int(time.time() * 1000)
                            turns_total = store.add_segment(
                                UtteranceSegment(
                                    seq=1_000_000 + spoken_n,
                                    speaker=cfg.guest_name,
                                    text=say_text,
                                    start_ms=now_ms,
                                    end_ms=now_ms + max(100, int(dur_s * 1000)),
                                    track_id="tts-out",
                                ),
                                archive_summary=archive.summary(),
                            )
                            dialogue.record_bot_speech(say_text, speaking_until=speaking_until)
                            dialogue.responder.record_assistant_utterance(say_text)
                            _log(
                                f"TTS [{cfg.guest_name}] ({tts_backend}, {dur_s:.2f}s, mic={mic_act}, play={play_res}): {say_text}"
                            )
                            state.set(
                                micState="speaking",
                                _speakingUntil=speaking_until,
                                utterancesSpoken=spoken_n,
                                lastSpokenAt=time.time(),
                                lastSpokenText=say_text,
                                lastSayAckId=req_id,
                                lastSayDurationSec=dur_s,
                                lastSayError=None,
                                ttsBackend=tts_backend,
                                transcriptLines=turns_total,
                            )
                        except Exception as exc:
                            _log(f"TTS error (id={req_id}): {exc}")
                            state.set(lastSayAckId=req_id, lastSayError=str(exc))

                flush_sig = cfg.out_dir / "flush.signal"
                if flush_sig.exists():
                    try:
                        flush_sig.unlink(missing_ok=True)
                    except OSError:
                        pass
                    remote_speaking = _drain_page_utterances(page, utt_queue, state, flush_first=True)
                    wait_end = time.time() + 2.2
                    while utt_queue.unfinished_tasks > 0 and time.time() < wait_end:
                        time.sleep(0.03)
                    state.set(flushAckAt=time.time(), utterancesPending=utt_queue.qsize())
                else:
                    remote_speaking = _drain_page_utterances(page, utt_queue, state, flush_first=False)

                if state.get("inCall"):
                    scr_sig = cfg.out_dir / "screen_capture.signal"
                    force_scr = scr_sig.exists()
                    if force_scr:
                        try:
                            scr_sig.unlink(missing_ok=True)
                        except OSError:
                            pass
                    if force_scr or (now - last_screen_probe) >= 1.0:
                        last_screen_probe = now
                        active_any = False
                        presenter_any = ""
                        ingested_any = False
                        for fr in _all_live_frames(page):
                            sres = _quiet(
                                fr.evaluate,
                                "(force) => window.__hermesTelemostDrainScreens ? window.__hermesTelemostDrainScreens({ force: Boolean(force) }) : null",
                                force_scr,
                            )
                            if not isinstance(sres, dict):
                                continue
                            if sres.get("active"):
                                active_any = True
                                if sres.get("presenter"):
                                    presenter_any = str(sres.get("presenter"))
                            for item in (sres.get("frames") or ()):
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
                                except Exception as scr_exc:
                                    _log(f"Screen capture ingest error: {scr_exc}")
                        prev_active = bool(state.get("screenShareActive"))
                        screen_archive.set_active(active_any, presenter=presenter_any)
                        if ingested_any or force_scr or (active_any != prev_active):
                            summ = screen_archive.summary()
                            upd: dict[str, Any] = dict(
                                screenShareActive=bool(summ.get("active")),
                                screenPresenter=summ.get("presenter"),
                                screenFramesCount=int(summ.get("uniqueFrames") or 0),
                                screenEventsCount=int(summ.get("totalEvents") or 0),
                                lastScreenFrame=summ.get("latestFrame"),
                                screensDir=summ.get("screensDir"),
                            )
                            if force_scr:
                                upd["screenCaptureAckAt"] = time.time()
                            state.set(**upd)

                    say_dir = cfg.out_dir / "say_queue"
                    has_manual_say = say_dir.is_dir() and any(say_dir.glob("*.json"))
                    dialogue.tick(page, remote_speaking=remote_speaking, has_manual_say=has_manual_say)
                else:
                    dialogue.reload_config_if_changed(page)
                time.sleep(0.05 if dialogue.enabled else 0.08)

            if _stop_requested(stop_flag, cfg.out_dir) and not state.get("leaveReason"):
                _log("Stop signal received; flushing audio tracks and leaving meeting")
                state.set(leaveReason="stop_requested")

            dialogue.shutdown()
            # Flush any active mid-sentence audio on each participant's track before leaving
            _drain_page_utterances(page, utt_queue, state, flush_first=True)
            _click_leave(page)
            time.sleep(0.5)
            _quiet(context.close)
            _quiet(browser.close)

            for _ in workers:
                utt_queue.put(None)
            for w in workers:
                w.join(timeout=25.0)
            state.set(inCall=False, utterancesPending=0, participantWavs=archive.summary(), exited=True)
            _log(f"Bot exited cleanly (transcriptLines={state.get('transcriptLines')})")
            return 0
    except Exception as exc:
        _log(f"UNHANDLED ERROR: {exc}\n{traceback.format_exc()}")
        for _ in workers:
            utt_queue.put(None)
        for w in workers:
            w.join(timeout=5.0)
        state.set(error=f"unhandled: {exc}", exited=True)
        return 1


if __name__ == "__main__":  # pragma: no cover
    sys.exit(run_bot())
