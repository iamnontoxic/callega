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
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Optional

from ._jsonfile import atomic_write_json
from .stt_pipeline import (
    DialogueTranscriptStore,
    ParticipantAudioArchive,
    SttTranscriber,
    UtteranceSegment,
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
_JOIN_BTN_RE = re.compile(
    r"^(?:Подключиться(?: к встрече)?|Войти(?: на встречу)?|Присоединиться|Join(?: meeting| call)?)$",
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
_LEAVE_CLICK_JS = r"""
(() => {
  const isVis = (el) => {
    if (!el) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const sel = 'button[aria-label*="Выйти" i], button[aria-label*="Покинуть" i], ' +
              'button[aria-label*="Завершить" i], button[aria-label*="Leave" i], ' +
              'button[title*="Выйти" i], button[title*="Покинуть" i], [data-test-id*="leave" i], [data-test-id*="hangup" i]';
  const btn = Array.from(document.querySelectorAll(sel)).find(isVis);
  if (btn) btn.click();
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
  const sels = [
    '[data-test-id*="leave" i], [data-test-id*="hangup" i]',
    'button[aria-label*="Выйти" i], button[aria-label*="Покинуть" i], button[aria-label*="Leave" i]',
    'button[title*="Выйти" i], button[title*="Покинуть" i]',
  ];
  return sels.some((s) => Array.from(document.querySelectorAll(s)).some(isVis));
})();
"""


def _mute_prejoin_av(page) -> None:
    for pattern in (_MUTE_CAM_RE, _MUTE_MIC_RE):
        btn = _visible(page.get_by_role("button", name=pattern))
        if btn is not None:
            _quiet(btn.click, timeout=2_000)


def _fill_guest_name(page, guest_name: str) -> bool:
    selectors = (
        'input[placeholder*="имя" i]',
        'input[placeholder*="name" i]',
        'input[aria-label*="имя" i]',
        'input[aria-label*="name" i]',
        '[data-test-id*="name" i] input',
        'input[name*="name" i]',
        'input[type="text"]',
    )
    for sel in selectors:
        box = _visible(page.locator(sel))
        if box is not None:
            cur = _quiet(box.input_value) or ""
            if cur.strip() != guest_name.strip():
                _quiet(box.fill, guest_name, timeout=2_000)
            return True
    return False


def _join_telemost(page, guest_name: str, state: BotState, timeout: float = 35.0) -> None:
    deadline = time.time() + timeout
    name_filled = False
    while time.time() < deadline:
        if bool(_quiet(page.evaluate, _ADMISSION_PROBE_JS)):
            return
        # 1. Dismiss 'Open desktop app?' interstitial if shown
        for role in ("button", "link"):
            cont = _visible(page.get_by_role(role, name=_CONTINUE_IN_BROWSER_RE))
            if cont is not None:
                _quiet(cont.click, timeout=2_500)
                time.sleep(0.4)
        # 2. Fill guest display name
        if not name_filled:
            name_filled = _fill_guest_name(page, guest_name)
        # 3. Mute mic & camera before clicking join
        _mute_prejoin_av(page)
        # 4. Click Join
        join_btn = _visible(page.get_by_role("button", name=_JOIN_BTN_RE))
        if join_btn is None:
            join_btn = _visible(page.locator('[data-test-id*="join" i], button:has-text("Подключиться")'))
        if join_btn is not None and _quiet(lambda: (join_btn.click(timeout=3_000), True)):
            time.sleep(0.6)
            if _visible(page.get_by_text(_LOBBY_RE)) is not None:
                state.set(lobbyWaiting=True)
            return
        time.sleep(0.5)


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
        save_wavs=env("HERMES_TELEMOST_SAVE_WAVS", "1").lower() not in {"0", "false", "no"},
        lobby_timeout=float(env("HERMES_TELEMOST_LOBBY_TIMEOUT", "300")),
    )


def _drain_page_utterances(page, utt_queue: queue.Queue, state: BotState, *, flush_first: bool = False) -> None:
    if flush_first:
        _quiet(page.evaluate, "window.__hermesTelemostFlushAll && window.__hermesTelemostFlushAll()")
    payload = _quiet(page.evaluate, "window.__hermesTelemostDrain && window.__hermesTelemostDrain()")
    if not isinstance(payload, dict):
        return
    utterances = payload.get("utterances") or []
    participants = payload.get("participants") or []
    active_tracks = int(payload.get("activeTracks") or 0)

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

    known = list(dict.fromkeys([*(state.get("participants") or []), *(str(p) for p in participants if p)]))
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
        return 2
    if cfg.out_dir is None:
        sys.stderr.write("yandex_telemost bot: HERMES_TELEMOST_OUT_DIR is required\n")
        return 2

    meeting_id = meeting_id_from_url(cfg.url)
    state = BotState(out_dir=cfg.out_dir, meeting_id=meeting_id, url=cfg.url)
    archive = ParticipantAudioArchive(cfg.out_dir / "participants", sample_rate=16000)
    store = DialogueTranscriptStore(cfg.out_dir, meeting_id=meeting_id, url=cfg.url)
    transcriber = SttTranscriber(
        stt_url=cfg.stt_url, stt_model=cfg.stt_model, language=cfg.language
    )

    stop_flag = {"stop": False}
    _sigs = [signal.SIGTERM, signal.SIGINT]
    if hasattr(signal, "SIGBREAK"):
        _sigs.append(signal.SIGBREAK)
    for sig in _sigs:
        signal.signal(sig, lambda _s, _f: stop_flag.__setitem__("stop", True))

    try:
        from playwright.sync_api import sync_playwright
    except ImportError as exc:
        state.set(error=f"playwright not installed: {exc}", exited=True)
        return 3

    utt_queue: queue.Queue[Optional[dict[str, Any]]] = queue.Queue()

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
                state.set(
                    utterancesTranscribed=int(state.get("utterancesTranscribed") or 0) + (1 if text else 0),
                    utterancesPending=utt_queue.qsize(),
                    transcriptLines=turns_total,
                    lastUtteranceAt=time.time() if text else state.get("lastUtteranceAt"),
                    sttBackend=transcriber.last_backend,
                    participantWavs=archive.summary(),
                )
            except Exception as exc:
                state.set(error=f"STT error ({job.get('speaker')}): {exc}", utterancesPending=utt_queue.qsize())
            finally:
                utt_queue.task_done()

    worker = threading.Thread(target=_stt_worker, name="telemost-stt-worker", daemon=True)
    worker.start()

    chrome_args = [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        "--autoplay-policy=no-user-gesture-required",
        "--disable-blink-features=AutomationControlled",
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

    try:
        with sync_playwright() as pw:
            launch_kw: dict[str, Any] = {
                "headless": not cfg.headed,
                "args": chrome_args,
            }
            chrom_exe = find_chromium_executable()
            if chrom_exe:
                launch_kw["executable_path"] = chrom_exe
            browser = pw.chromium.launch(**launch_kw)
            context = browser.new_context(**context_args)
            context.add_init_script(build_webrtc_init_script(cfg.guest_name))
            page = context.new_page()
            try:
                page.goto(cfg.url, wait_until="domcontentloaded", timeout=35_000)
            except Exception as exc:
                state.set(error=f"navigate failed: {exc}", exited=True)
                utt_queue.put(None)
                worker.join(timeout=5)
                return 4

            state.set(joinAttemptedAt=time.time())
            _join_telemost(page, cfg.guest_name, state)

            deadline = (time.time() + cfg.duration_s) if cfg.duration_s else None
            lobby_deadline = time.time() + cfg.lobby_timeout
            last_state_probe = 0.0
            others_seen = False
            alone_since: Optional[float] = None

            while not _stop_requested(stop_flag, cfg.out_dir):
                now = time.time()
                if deadline and now >= deadline:
                    state.set(leaveReason="duration_expired")
                    break

                if (now - last_state_probe) >= 2.0:
                    last_state_probe = now
                    if page.is_closed():
                        state.set(leaveReason="page_closed")
                        break
                    if not state.get("inCall"):
                        in_lobby = _visible(page.get_by_text(_LOBBY_RE)) is not None
                        if not in_lobby and bool(_quiet(page.evaluate, _ADMISSION_PROBE_JS)):
                            _mute_prejoin_av(page)
                            state.set(inCall=True, lobbyWaiting=False, joinedAt=now)
                        elif _visible(page.get_by_text(_DENIED_RE)) is not None:
                            state.set(error="Telemost refused or meeting not found", leaveReason="denied")
                            break
                        elif now > lobby_deadline:
                            state.set(error="Lobby timeout waiting for host admission", leaveReason="lobby_timeout")
                            break
                    else:
                        if _visible(page.get_by_text(_ENDED_RE)) is not None:
                            state.set(leaveReason="call_ended")
                            break
                        tracks_now = int(state.get("activeTracks") or 0)
                        if tracks_now > 0:
                            others_seen = True
                            alone_since = None
                        elif others_seen:
                            alone_since = alone_since or now
                            if (now - alone_since) >= _ALONE_GRACE_S:
                                state.set(leaveReason="alone")
                                break

                _drain_page_utterances(page, utt_queue, state, flush_first=False)
                time.sleep(0.8)

            # Flush any active mid-sentence audio on each participant's track before leaving
            _drain_page_utterances(page, utt_queue, state, flush_first=True)
            _quiet(page.evaluate, _LEAVE_CLICK_JS)
            _quiet(context.close)
            _quiet(browser.close)

            utt_queue.put(None)
            worker.join(timeout=45.0)
            state.set(inCall=False, utterancesPending=0, participantWavs=archive.summary(), exited=True)
            return 0
    except Exception as exc:
        utt_queue.put(None)
        worker.join(timeout=10.0)
        state.set(error=f"unhandled: {exc}", exited=True)
        return 1


if __name__ == "__main__":  # pragma: no cover
    sys.exit(run_bot())
