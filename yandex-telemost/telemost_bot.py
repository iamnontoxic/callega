"""Headless Yandex Telemost bot — per-participant WebRTC voice capture + STT dialogue builder."""

from __future__ import annotations

import base64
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
from typing import Any, Optional

from ._jsonfile import atomic_write_json, read_json
from .stt_pipeline import (
    DialogueTranscriptStore,
    ParticipantAudioArchive,
    SttTranscriber,
    UtteranceSegment,
    synthesize_speech_wav,
    warmup_tts,
)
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
        lobby_timeout=float(env("HERMES_TELEMOST_LOBBY_TIMEOUT", "300")),
    )


def _drain_page_utterances(page, utt_queue: queue.Queue, state: BotState, *, flush_first: bool = False) -> None:
    frames = _all_live_frames(page)
    if not frames:
        return
    utterances: list[Any] = []
    participants: list[str] = []
    active_tracks = 0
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

    if not any_payload:
        return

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
        utterancesQueued=int(state.get("utterancesQueued") or 0) + enqueued,
        utterancesPending=utt_queue.qsize(),
    )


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
    store = DialogueTranscriptStore(cfg.out_dir, meeting_id=meeting_id, url=cfg.url)
    transcriber = SttTranscriber(
        stt_url=cfg.stt_url, stt_model=cfg.stt_model, language=cfg.language
    )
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
                if cfg.save_wavs:
                    wav_path = archive.append_utterance(job["speaker"], job["pcm_bytes"])
                    wav_file_str = str(wav_path)
                text = transcriber.transcribe_pcm(
                    job["pcm_bytes"], sample_rate=job["sample_rate"], tmp_dir=cfg.out_dir
                )
                turns_total = store.turn_count()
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
                    _log(f"STT [{job['speaker']}] ({transcriber.last_backend}): {text}")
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

                    if state.get("micState") == "speaking":
                        has_more = say_dir.is_dir() and any(say_dir.glob("*.json"))
                        spk_until = float(state.get("_speakingUntil") or 0.0)
                        if not has_more and time.time() >= spk_until and not _is_speaking_in_any_frame(page):
                            mute_act = _set_mic_muted(page, True)
                            _log(f"TTS playback finished; re-muted mic ({mute_act})")
                            state.set(micState="muted")

                flush_sig = cfg.out_dir / "flush.signal"
                if flush_sig.exists():
                    try:
                        flush_sig.unlink(missing_ok=True)
                    except OSError:
                        pass
                    _drain_page_utterances(page, utt_queue, state, flush_first=True)
                    wait_end = time.time() + 2.2
                    while utt_queue.unfinished_tasks > 0 and time.time() < wait_end:
                        time.sleep(0.03)
                    state.set(flushAckAt=time.time(), utterancesPending=utt_queue.qsize())
                else:
                    _drain_page_utterances(page, utt_queue, state, flush_first=False)
                time.sleep(0.08)

            if _stop_requested(stop_flag, cfg.out_dir) and not state.get("leaveReason"):
                _log("Stop signal received; flushing audio tracks and leaving meeting")
                state.set(leaveReason="stop_requested")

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
