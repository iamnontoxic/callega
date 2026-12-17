"""Yandex Telemost platform adapter preserving all Goloom SFU & iframe WebRTC invariants.

Preserved invariants:
  - Explicit URL allowlist: telemost.(360.)?yandex.(ru|com|by|kz)/(j/<id>|<digits>)
  - --disable-audio-output when background/headless
  - Child /private-join/ iframe resolution, excluding Yandex 360 wrapper shell ([data-testid='orb-global-bar'])
  - Pre-join: click 'Продолжить в браузере', NEVER click bare 'Войти', fill orb-textinput-input,
    mute turn-off-mic-button/turn-off-camera-button, click enter-conference-button
  - Goloom wss://goloom.strm.yandex.net/join signaling (hello, updateDescription, upsertDescription,
    removeDescription, slotsConfig.slots[].vad) + dynamic CSRC+VAD attribution WITHOUT sticky
    trackNames/midNames/streamNames cache on pooled audio_AA/audio_AB transceivers
  - Hidden NetEq sink data-internal-sink='1', 48kHz micBus, sendonly skip, GC-root, __flushAllTracks
"""

from __future__ import annotations

import asyncio
import os
import re
import time
from pathlib import Path
from typing import Any, Optional

from ..browser import build_webrtc_chrome_args, iter_live_frames, resolve_browser_executable
from ..models import PlatformId
from ..webrtc.base_injector import build_core_webrtc_js
from .base import AdapterCapabilities, PlatformAdapter

TELEMOST_URL_RE = re.compile(
    r"^https://telemost\.(?:360\.)?yandex\.(?:ru|com|by|kz)/"
    r"(?:j/[A-Za-z0-9_-]+|[0-9]{10,})(?:[/?#].*)?$"
)

_CONTINUE_IN_BROWSER_RE = re.compile(
    r"Продолжить в браузере|Открыть в браузере|Подключиться в браузере|Continue in browser|Open in browser",
    re.IGNORECASE,
)
# CRITICAL: Exclude bare 'Войти' so Yandex 360 account-login buttons are never clicked during guest join
_JOIN_BTN_RE = re.compile(
    r"^(?:Подключиться(?: к встрече)?|Войти на встречу|Присоединиться(?: к встрече)?|Join(?: meeting| call)?)$",
    re.IGNORECASE,
)
_MUTE_MIC_RE = re.compile(r"Выключить микрофон|Отключить микрофон|Turn off microphone|Mute microphone", re.IGNORECASE)
_MUTE_CAM_RE = re.compile(r"Выключить камеру|Отключить камеру|Выключить видео|Turn off camera|Stop video", re.IGNORECASE)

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

_TELEMOST_ADMISSION_PROBE_JS = r"""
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
  const hasCallRoot = !!document.querySelector('[data-testid="call-content"], .GoloomParticipantsRenderer');
  if (hasGlobalBar && !hasCallRoot) return false;
  const prejoin = document.querySelectorAll('[data-testid="join-call-screen"], [data-testid="enter-conference-button"]');
  if (Array.from(prejoin).some(isVis)) return false;
  return ['[data-testid="end-call-alt-button"]', '.GoloomParticipantsRenderer', '[data-testid="participants-button"]']
    .some((s) => Array.from(document.querySelectorAll(s)).some(isVis));
})();
"""

_TELEMOST_SET_MIC_JS = r"""
(wantMuted) => {
  const hasGlobalBar = !!document.querySelector('[data-testid="orb-global-bar"]');
  const hasCallRoot = !!document.querySelector('[data-testid="call-content"], .GoloomParticipantsRenderer');
  if (hasGlobalBar && !hasCallRoot) return null;
  const muteRe = /Выключить микрофон|Отключить микрофон|Turn off microphone/i;
  const unmuteRe = /Включить микрофон|Turn on microphone/i;
  const btns = Array.from(document.querySelectorAll(
    '[data-testid="turn-on-mic-button"], [data-testid="turn-off-mic-button"], button[aria-label*="микрофон" i]'
  ));
  for (const btn of btns) {
    const tid = (btn.getAttribute('data-testid') || '').trim();
    const lbl = (btn.getAttribute('aria-label') || btn.getAttribute('title') || '').trim();
    const isMuted = unmuteRe.test(lbl) || (!muteRe.test(lbl) && tid === 'turn-on-mic-button');
    const isLive = muteRe.test(lbl) || (!unmuteRe.test(lbl) && tid === 'turn-off-mic-button');
    if (!isMuted && !isLive) continue;
    if (wantMuted) {
      if (isMuted) return 'already_muted';
      btn.click(); return 'clicked_mute';
    } else {
      if (isLive) return 'already_unmuted';
      btn.click(); return 'clicked_unmute';
    }
  }
  return null;
}
"""

_TELEMOST_SET_CAMERA_JS = r"""
(wantEnabled) => {
  const hasGlobalBar = !!document.querySelector('[data-testid="orb-global-bar"], [data-test-id="orb-global-bar"]');
  const hasCallRoot = !!document.querySelector(
    '[data-testid="call-content"], [data-test-id="call-content"], ' +
    '[data-testid="join-call-screen"], [data-test-id="join-call-screen"], ' +
    '[data-testid="enter-conference-button"], [data-test-id="enter-conference-button"], ' +
    '.GoloomParticipantsRenderer'
  );
  if (hasGlobalBar && !hasCallRoot) return null;
  const offRe = /Выключить камеру|Отключить камеру|Выключить видео|Turn off camera|Stop video/i;
  const onRe = /Включить камеру|Включить видео|Turn on camera|Start video/i;
  const btns = Array.from(document.querySelectorAll(
    '[data-testid="turn-on-camera-button"], [data-testid="turn-off-camera-button"], ' +
    '[data-test-id="turn-on-camera-button"], [data-test-id="turn-off-camera-button"], ' +
    'button[aria-label*="камер" i], button[aria-label*="видео" i], button[aria-label*="camera" i]'
  ));
  for (const btn of btns) {
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
    const tid = (btn.getAttribute('data-testid') || btn.getAttribute('data-test-id') || '').trim();
    const lbl = (btn.getAttribute('aria-label') || btn.getAttribute('title') || '').trim();
    const isOff = onRe.test(lbl) || (!offRe.test(lbl) && tid === 'turn-on-camera-button');
    const isOn = offRe.test(lbl) || (!onRe.test(lbl) && tid === 'turn-off-camera-button');
    if (!isOff && !isOn) continue;
    if (wantEnabled) {
      if (isOn) return 'already_enabled';
      btn.click(); return 'clicked_enable';
    } else {
      if (isOff) return 'already_disabled';
      btn.click(); return 'clicked_disable';
    }
  }
  return null;
}
"""

_TELEMOST_LEAVE_JS = r"""
(() => {
  const hasGlobalBar = !!document.querySelector('[data-testid="orb-global-bar"]');
  const hasCallRoot = !!document.querySelector('[data-testid="call-content"], .GoloomParticipantsRenderer');
  if (hasGlobalBar && !hasCallRoot) return null;
  const btn = document.querySelector('[data-testid="end-call-alt-button"], button[aria-label*="Выйти из встречи" i]');
  if (btn) { btn.click(); return 'end-call-alt-button'; }
  return null;
})();
"""

_TELEMOST_PLATFORM_HOOK_JS = r"""
  // Yandex Telemost Goloom SFU platform hook: dynamic CSRC + slotsConfig.vad WITHOUT sticky track/mid cache
  function isPooledGoloomMid(mid) {
    return /^audio(?:[_-]|$)/i.test(String(mid || '').trim());
  }

  state.platformHooks.isPooledTrack = (rec, activeCsrc) => {
    if (rec && isPooledGoloomMid(rec.mid)) return true;
    if (state.goloomPeers.size > 0) return true;
    if (activeCsrc && state.sharedCsrcs.has(String(activeCsrc))) return true;
    return false;
  };

  state.platformHooks.cleanName = (raw, baseClean) => {
    const s = baseClean(raw);
    if (!s) return '';
    if (/^(подключиться|подключение\.{0,3}|ваше имя на встрече|групповой звонок|микрофон|камера|чат|демонстрация|участники(?:\s*\d+)?|ещё|еще|настройки|выйти|выйти из встречи|завершить|завершить звонок|войти|войдите в аккаунт|загружаем видео|загрузка видео)$/i.test(s)) {
      return '';
    }
    return s;
  };

  function upsertGoloomPeer(p) {
    if (!p || typeof p !== 'object') return;
    const id = String(p.id || p.participantId || p.userId || '');
    if (!id || (state.selfParticipantId && id === state.selfParticipantId)) return;
    const rawName = (p.meta && (p.meta.name || p.meta.displayName)) || p.displayName || p.name || '';
    const nm = cleanName(rawName);
    if (!nm) return;
    const prev = state.goloomPeers.get(id);
    const sendAudio = typeof p.sendAudio === 'boolean' ? p.sendAudio : Boolean(prev && prev.sendAudio);
    state.goloomPeers.set(id, { id, name: nm, sendAudio });
    state.peerNames.set(id, nm);
  }

  function handleGoloomSignaling(msg, isOutgoing) {
    if (!msg || typeof msg !== 'object') return;
    if (isOutgoing) {
      if (msg.hello && msg.hello.participantId) {
        state.selfParticipantId = String(msg.hello.participantId);
        state.goloomPeers.delete(state.selfParticipantId);
      }
      return;
    }
    // CRITICAL INVARIANT: Clear any static track/mid/stream caches once Goloom SFU signaling is active
    if (state.goloomPeers.size === 0 && (msg.updateDescription || msg.upsertDescription || msg.slotsConfig)) {
      state.trackNames.clear();
      state.midNames.clear();
      state.streamNames.clear();
      state.ssrcNames.clear();
    }
    const now = Date.now();
    if (msg.updateDescription && Array.isArray(msg.updateDescription.description)) {
      state.goloomPeers.clear();
      state.goloomCurrentVadPids.clear();
      for (const p of msg.updateDescription.description) upsertGoloomPeer(p);
    }
    if (msg.upsertDescription) {
      const list = Array.isArray(msg.upsertDescription.description)
        ? msg.upsertDescription.description : [msg.upsertDescription.description];
      for (const p of list) upsertGoloomPeer(p);
    }
    if (msg.removeDescription) {
      const rawIds = msg.removeDescription.descriptionId !== undefined ? msg.removeDescription.descriptionId : msg.removeDescription.id;
      const ids = Array.isArray(rawIds) ? rawIds : (rawIds ? [rawIds] : []);
      for (const rid of ids) {
        const sid = String(rid);
        state.goloomPeers.delete(sid);
        state.goloomCurrentVadPids.delete(sid);
      }
    }
    if (msg.slotsConfig && Array.isArray(msg.slotsConfig.slots)) {
      const vadTrue = new Set();
      for (const s of msg.slotsConfig.slots) {
        if (!s || s.selfView) continue;
        const ref = s.participant || s.participantAudioByMid || s.participantVideoByMid;
        const pid = ref && ref.participantId ? String(ref.participantId) : '';
        if (!pid || pid === state.selfParticipantId) continue;
        if (s.vad) {
          vadTrue.add(pid);
          state.goloomVadUntil.set(pid, now + 2200);
        }
      }
      if (vadTrue.size > 0) {
        state.goloomCurrentVadPids = vadTrue;
        state.goloomCurrentVadTs = now;
      }
    }
  }

  const OrigWS = window.WebSocket;
  if (OrigWS) {
    function WrappedWS(url, protocols) {
      const ws = protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
      const origSend = ws.send.bind(ws);
      ws.send = function(data) {
        try {
          if (typeof data === 'string' && data.charCodeAt(0) === 123) handleGoloomSignaling(JSON.parse(data), true);
        } catch (_e) {}
        return origSend(data);
      };
      ws.addEventListener('message', (ev) => {
        try {
          if (typeof ev.data === 'string' && ev.data.charCodeAt(0) === 123) handleGoloomSignaling(JSON.parse(ev.data), false);
        } catch (_e) {}
      });
      return ws;
    }
    WrappedWS.prototype = OrigWS.prototype;
    Object.assign(WrappedWS, OrigWS);
    window.WebSocket = WrappedWS;
  }

  // Dynamic Goloom CSRC + VAD speaker resolution (strictly NO sticky track/mid memoization)
  state.platformHooks.resolveSpeaker = (rec, isVoiced, fallbackFn) => {
    const now = Date.now();
    let activeCsrc = null;
    if (rec.receiver && rec.receiver.getContributingSources) {
      try {
        const csrcs = rec.receiver.getContributingSources() || [];
        if (csrcs.length > 0) activeCsrc = String(csrcs[0].source);
      } catch (_e) {}
    }
    const liveVadNames = new Set();
    if (state.goloomCurrentVadPids.size > 0 && (now - state.goloomCurrentVadTs) < 2400) {
      state.goloomCurrentVadPids.forEach((pid) => {
        const p = state.goloomPeers.get(pid);
        if (p && p.name && p.sendAudio !== false) liveVadNames.add(p.name);
      });
    }
    const singleVad = liveVadNames.size === 1 ? Array.from(liveVadNames)[0] : '';
    if (activeCsrc && !state.sharedCsrcs.has(activeCsrc) && state.csrcNames.has(activeCsrc)) {
      const cached = state.csrcNames.get(activeCsrc);
      if (singleVad && singleVad !== cached) {
        state.sharedCsrcs.add(activeCsrc);
        state.csrcNames.delete(activeCsrc);
      } else {
        return { name: cached, ssrc: activeCsrc, csrc: activeCsrc, confident: true };
      }
    }
    if (singleVad) {
      if (isVoiced && activeCsrc && !state.sharedCsrcs.has(activeCsrc)) bindCsrc(activeCsrc, singleVad);
      return { name: singleVad, ssrc: activeCsrc, csrc: activeCsrc, confident: true };
    }
    // Single unmuted peer deduction
    const unmuted = [];
    state.goloomPeers.forEach((p) => { if (p.sendAudio) unmuted.push(p.name); });
    if (unmuted.length === 1) {
      if (isVoiced && activeCsrc && !state.sharedCsrcs.has(activeCsrc)) bindCsrc(activeCsrc, unmuted[0]);
      return { name: unmuted[0], ssrc: activeCsrc, csrc: activeCsrc, confident: true };
    }
    return fallbackFn(rec, isVoiced);
  };

  window.__hermesTelemostFeedSignaling = (msg, isOutgoing) => {
    handleGoloomSignaling(msg, !!isOutgoing);
    return state.goloomPeers.size;
  };
  window.__hermesTelemostFlushAll = window.__flushAllTracks;
  window.__hermesTelemostPlayWavBase64 = window.__callegaPlayWav;
  window.__hermesTelemostStopPlayback = window.__callegaStopPlayback;
  window.__hermesTelemostDrain = window.__callegaDrainAudio;
"""


async def _maybe_await(val: Any) -> Any:
    if hasattr(val, "__await__"):
        return await val
    return val


async def _first_visible(locator: Any) -> Any:
    try:
        first = getattr(locator, "first", locator)
        cnt = await _maybe_await(first.count()) if hasattr(first, "count") else 1
        if cnt and await _maybe_await(first.is_visible()):
            return first
    except Exception:
        pass
    return None


class YandexTelemostAdapter(PlatformAdapter):
    """Yandex Telemost adapter implementing ``PlatformAdapter``."""

    platform_id: PlatformId = "yandex_telemost"
    display_name: str = "Яндекс Телемост"
    capabilities: AdapterCapabilities = AdapterCapabilities(
        per_speaker_audio=True,
        driverless_mic=True,
        driverless_camera_avatar=True,
        screen_share_capture=True,
        dom_captions_fallback=False,
        supports_saved_auth=True,
        requires_system_chrome=False,
    )

    def matches_url(self, url: str) -> bool:
        if not isinstance(url, str):
            return False
        clean = url.strip()
        if os.environ.get("CALLEGA_ALLOW_LOCAL_TEST_URL") == "1" and clean.startswith(
            ("http://127.0.0.1:", "http://localhost:")
        ):
            return True
        return bool(TELEMOST_URL_RE.match(clean))

    def normalize_url(self, url: str) -> str:
        return url.strip()

    def extract_meeting_code(self, url: str) -> str:
        m = re.search(r"telemost\.(?:360\.)?yandex\.[a-z]+/(?:j/)?([A-Za-z0-9_-]{6,})", url or "")
        return f"tm-{m.group(1)}" if m else f"tm-{int(time.time())}"

    def browser_launch_options(self, *, headed: bool, auth_profile_dir: Optional[Path] = None) -> dict[str, Any]:
        exe = resolve_browser_executable(prefer_system_chrome=False)
        args = build_webrtc_chrome_args(headed=headed, offscreen=False)
        opts: dict[str, Any] = {
            "headless": not headed,
            "args": args,
            "ignore_default_args": ["--enable-automation"],
        }
        if exe:
            opts["executable_path"] = exe
        if auth_profile_dir is not None:
            opts["user_data_dir"] = str(auth_profile_dir)
        return opts

    def build_platform_webrtc_js(
        self,
        bot_guest_name: str,
        *,
        virtual_camera_avatar: bool = True,
        bot_language: str = "ru",
    ) -> str:
        return build_core_webrtc_js(
            bot_guest_name=bot_guest_name,
            platform_hook_js=_TELEMOST_PLATFORM_HOOK_JS,
            override_gum=True,
            pooled_sfu_mode=True,
            frame_size=1024,
            silence_split_ms=680,
            virtual_camera_avatar=virtual_camera_avatar,
            bot_language=bot_language,
        )

    def screen_presenter_selectors(self) -> list[str]:
        return ['[class*="TextName"]', '[class*="ParticipantName"]']

    async def resolve_call_frame(self, page: Any) -> Any:
        """Prefer the child ``/private-join/`` iframe while excluding Yandex 360 wrapper shell frames."""
        frames = iter_live_frames(page)
        main_fr = getattr(page, "main_frame", None)
        for fr in frames:
            f_url = (getattr(fr, "url", "") or "").lower()
            if "/private-join/" in f_url:
                return fr
        for fr in frames:
            if main_fr is not None and fr == main_fr:
                continue
            f_url = (getattr(fr, "url", "") or "").lower()
            if "telemost." in f_url:
                try:
                    is_wrapper = bool(await _maybe_await(fr.evaluate(_WRAPPER_SHELL_PROBE_JS)))
                    if not is_wrapper:
                        return fr
                except Exception:
                    return fr
        return main_fr if main_fr is not None else page

    async def pre_join_and_admit(
        self,
        page: Any,
        *,
        guest_name: str,
        use_saved_auth: bool = False,
        enable_camera: bool = False,
        timeout_sec: float = 45.0,
    ) -> dict[str, Any]:
        """Dismiss 'Продолжить в браузере' on wrapper frame, then join inside ``/private-join/`` iframe."""
        deadline = time.monotonic() + timeout_sec
        camera_toggled_once = False
        while True:
            live_frames = iter_live_frames(page)
            call_fr = await self.resolve_call_frame(page)
            has_private_join = "/private-join/" in (getattr(call_fr, "url", "") or "").lower()

            if not has_private_join:
                for fr in live_frames:
                    for role in ("button", "link"):
                        try:
                            cont = await _first_visible(fr.get_by_role(role, name=_CONTINUE_IN_BROWSER_RE))
                            if cont is not None:
                                await _maybe_await(cont.click(timeout=2500))
                                await asyncio.sleep(0.4)
                                break
                        except Exception:
                            continue

            # Fill guest name & configure mic/camera inside call frame
            for sel in (
                'input[data-testid="orb-textinput-input"], input[data-test-id="orb-textinput-input"]',
                'input[placeholder*="имя" i]',
            ):
                try:
                    box = await _first_visible(call_fr.locator(sel))
                    if box is not None:
                        await _maybe_await(box.fill(guest_name, timeout=2000))
                        break
                except Exception:
                    continue

            av_toggles: list[tuple[str, re.Pattern[str]]] = [('[data-testid="turn-off-mic-button"]', _MUTE_MIC_RE)]
            if not enable_camera:
                av_toggles.insert(0, ('[data-testid="turn-off-camera-button"]', _MUTE_CAM_RE))
            for css, pat in av_toggles:
                try:
                    btn = await _first_visible(call_fr.locator(css))
                    if btn is not None:
                        aria = str(await _maybe_await(btn.get_attribute("aria-label")) or "")
                        if not aria or pat.search(aria):
                            await _maybe_await(btn.click(timeout=2000))
                except Exception:
                    continue

            if enable_camera and not camera_toggled_once:
                try:
                    cam_on = await _first_visible(
                        call_fr.locator('[data-testid="turn-on-camera-button"], [data-test-id="turn-on-camera-button"]')
                    )
                    if cam_on is not None:
                        await _maybe_await(cam_on.click(timeout=2000))
                        camera_toggled_once = True
                    else:
                        res = await _maybe_await(call_fr.evaluate(_TELEMOST_SET_CAMERA_JS, True))
                        if res:
                            camera_toggled_once = True
                except Exception:
                    pass

            # Click conference join button (NEVER matching bare 'Войти')
            try:
                join_btn = await _first_visible(
                    call_fr.locator('[data-testid="enter-conference-button"], [data-test-id="enter-conference-button"]')
                )
                if join_btn is None:
                    join_btn = await _first_visible(call_fr.get_by_role("button", name=_JOIN_BTN_RE))
                if join_btn is not None:
                    await _maybe_await(join_btn.click(timeout=3000))
                    return {"joined": True, "action": "enter-conference-button", "frameUrl": getattr(call_fr, "url", "")}
            except Exception:
                pass

            if time.monotonic() >= deadline:
                return {"joined": False, "action": "timeout", "frameUrl": getattr(call_fr, "url", "")}
            await asyncio.sleep(0.25)

    async def probe_call_state(self, page: Any) -> dict[str, Any]:
        call_fr = await self.resolve_call_frame(page)
        in_call = False
        error_reason: Optional[str] = None
        try:
            in_call = bool(await _maybe_await(call_fr.evaluate(_TELEMOST_ADMISSION_PROBE_JS)))
        except Exception as exc:
            error_reason = str(exc)
        return {
            "inCall": in_call,
            "lobbyWaiting": False,
            "participantsCount": 0,
            "micMuted": True,
            "callEnded": False,
            "errorReason": error_reason,
        }

    async def set_mic_muted(self, page: Any, muted: bool) -> bool:
        call_fr = await self.resolve_call_frame(page)
        try:
            res = await _maybe_await(call_fr.evaluate(_TELEMOST_SET_MIC_JS, bool(muted)))
            return bool(res)
        except Exception:
            return False

    async def set_camera_enabled(self, page: Any, enabled: bool) -> bool:
        call_fr = await self.resolve_call_frame(page)
        try:
            res = await _maybe_await(call_fr.evaluate(_TELEMOST_SET_CAMERA_JS, bool(enabled)))
            return res in ("already_enabled", "clicked_enable", "already_disabled", "clicked_disable")
        except Exception:
            return False

    async def leave_call(self, page: Any) -> None:
        call_fr = await self.resolve_call_frame(page)
        try:
            await _maybe_await(call_fr.evaluate(_TELEMOST_LEAVE_JS))
        except Exception:
            pass

    async def run_interactive_auth(self, profile_dir: Path, storage_state_path: Path) -> dict[str, Any]:
        profile_dir.mkdir(parents=True, exist_ok=True)
        storage_state_path.parent.mkdir(parents=True, exist_ok=True)
        return {
            "platform": self.platform_id,
            "profileDir": str(profile_dir),
            "storageStatePath": str(storage_state_path),
            "mode": "playwright_passport",
            "authUrl": "https://passport.yandex.ru/",
        }
