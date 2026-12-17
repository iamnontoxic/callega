"""Google Meet platform adapter preserving all verified anti-bot & WebRTC invariants.

Preserved invariants:
  - Explicit URL allowlist (meet.google.com/xxx-xxxx-xxx, /lookup/..., /new) + ?hl=en
  - System Chrome preference + headless=False offscreen (--window-position=-32000,-32000)
    + --disable-audio-output + ignore_default_args=['--enable-automation']
  - Two-step 'Continue as guest' pre-join flow
  - NEVER click 'Switch here'; always mute A/V first -> 'Other ways to join' -> 'Join here too'
  - Hidden NetEq sink data-internal-sink='1', 48kHz micBus, sendonly skip, GC-root, __flushAllTracks
"""

from __future__ import annotations

import asyncio
import os
import re
import time
from pathlib import Path
from typing import Any, Optional
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from ..browser import build_webrtc_chrome_args, iter_live_frames, resolve_browser_executable
from ..models import PlatformId
from ..webrtc.base_injector import build_core_webrtc_js
from .base import AdapterCapabilities, PlatformAdapter

MEET_URL_RE = re.compile(
    r"^https://meet\.google\.com/([a-z0-9]{3,}-[a-z0-9]{3,}-[a-z0-9]{3,}|lookup/[^/?#]+|new)(?:[/?#].*)?$"
)

_MEET_PLATFORM_HOOK_JS = r"""
  // Google Meet platform hook: UI chrome & Material ligature filter + DOM participant tiles
  state.platformHooks.cleanName = (raw, baseClean) => {
    let s = baseClean(raw);
    if (!s) return '';
    s = s.replace(/\s*\((?:you|вы|presentation|презентация)\)\s*$/i, '').trim();
    if (!s) return '';
    if (/^(?:join now|ask to join|switch here|other ways to join|join here too|got it|dismiss|close|leave call|return to home screen|turn on microphone|turn off microphone|turn on camera|turn off camera|turn on captions|turn off captions|captions|settings|more options|meeting details|people|participants|chat with everyone|activities|host controls|present now|raise hand|send a reaction|pin to screen|unpin|mute|unmute|keep_off|mic_off|mic|videocam|videocam_off|more_vert|call_end|closed_caption)$/i.test(s)) {
      return '';
    }
    if (/^[a-z]+(?:_[a-z0-9]+)+$/.test(s)) return '';
    return s;
  };

  state.platformHooks.scanDom = () => {
    const tiles = document.querySelectorAll('[data-participant-id], [data-requested-participant-id]');
    if (tiles.length > 0) {
      state.domParticipants.clear();
    }
    tiles.forEach((tile) => {
      const selfEl = tile.querySelector('[data-self-name]');
      const txt = selfEl ? (selfEl.innerText || selfEl.getAttribute('data-self-name') || '') : (tile.innerText || '').split(/\r?\n/)[0];
      const nm = cleanName(txt);
      if (nm) state.domParticipants.add(nm);
    });
  };

  window.__hermesMeetFlushAll = window.__flushAllTracks;
  window.__hermesMeetPlayWav = window.__callegaPlayWav;
  window.__hermesMeetStopPlayback = window.__callegaStopPlayback;
  window.__hermesMeetDrainAudio = window.__callegaDrainAudio;
"""

_MEET_SET_MIC_JS = r"""
(wantMuted) => {
  const isVisible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVisible);
  const isMutedBtn = (el) => {
    const aria = (el.getAttribute('aria-label') || '').toLowerCase();
    const dm = el.getAttribute('data-is-muted');
    return aria.includes('turn on microphone') || aria.includes('включить микрофон') || (dm === 'true' && (aria.includes('microphone') || aria.includes('микрофон')));
  };
  const isLiveBtn = (el) => {
    const aria = (el.getAttribute('aria-label') || '').toLowerCase();
    const dm = el.getAttribute('data-is-muted');
    return aria.includes('turn off microphone') || aria.includes('выключить микрофон') || (dm === 'false' && (aria.includes('microphone') || aria.includes('микрофон')));
  };
  if (wantMuted) {
    if (buttons.find(isMutedBtn)) return 'already_muted';
    const live = buttons.find(isLiveBtn);
    if (live) { live.click(); return 'clicked_mute'; }
    return 'not_found';
  } else {
    if (buttons.find(isLiveBtn)) return 'already_unmuted';
    const muted = buttons.find(isMutedBtn);
    if (muted) { muted.click(); return 'clicked_unmute'; }
    return 'not_found';
  }
}
"""

_MEET_SET_CAMERA_JS = r"""
(wantEnabled) => {
  const isVisible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const isDisabled = (el) => {
    if (!el) return true;
    if (el.disabled) return true;
    if (el.getAttribute('aria-disabled') === 'true') return true;
    return false;
  };
  const buttons = Array.from(document.querySelectorAll('button, [role="button"]'))
    .filter((el) => isVisible(el) && !isDisabled(el));
  const isOffBtn = (el) => {
    const aria = (el.getAttribute('aria-label') || '').toLowerCase();
    const dm = el.getAttribute('data-is-muted');
    return aria.includes('turn on camera')
      || aria.includes('включить камеру')
      || (dm === 'true' && (aria.includes('camera') || aria.includes('камер')));
  };
  const isOnBtn = (el) => {
    const aria = (el.getAttribute('aria-label') || '').toLowerCase();
    const dm = el.getAttribute('data-is-muted');
    return aria.includes('turn off camera')
      || aria.includes('выключить камеру')
      || (dm === 'false' && (aria.includes('camera') || aria.includes('камер')));
  };
  if (wantEnabled) {
    if (buttons.find(isOnBtn)) return 'already_enabled';
    const off = buttons.find(isOffBtn);
    if (off) { off.click(); return 'clicked_enable'; }
    return 'not_found_or_blocked';
  } else {
    if (buttons.find(isOffBtn)) return 'already_disabled';
    const on = buttons.find(isOnBtn);
    if (on) { on.click(); return 'clicked_disable'; }
    return 'not_found_or_blocked';
  }
}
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


class GoogleMeetAdapter(PlatformAdapter):
    """Google Meet adapter implementing ``PlatformAdapter``."""

    platform_id: PlatformId = "google_meet"
    display_name: str = "Google Meet"
    capabilities: AdapterCapabilities = AdapterCapabilities(
        per_speaker_audio=True,
        driverless_mic=True,
        driverless_camera_avatar=True,
        screen_share_capture=True,
        dom_captions_fallback=True,
        supports_saved_auth=True,
        requires_system_chrome=True,
    )

    def matches_url(self, url: str) -> bool:
        if not isinstance(url, str):
            return False
        clean = url.strip()
        if os.environ.get("CALLEGA_ALLOW_LOCAL_TEST_URL") == "1" and clean.startswith(
            ("http://127.0.0.1:", "http://localhost:")
        ):
            return True
        return bool(MEET_URL_RE.match(clean))

    def normalize_url(self, url: str) -> str:
        """Force ``hl=en`` so Google Meet pre-join, A/V, and leave ARIA labels are deterministic."""
        parts = urlsplit(url.strip())
        query = dict(parse_qsl(parts.query))
        query["hl"] = "en"
        return urlunsplit(parts._replace(query=urlencode(query)))

    def extract_meeting_code(self, url: str) -> str:
        m = re.search(r"meet\.google\.com/([a-z0-9]{3,}-[a-z0-9]{3,}-[a-z0-9]{3,})", url or "")
        return m.group(1) if m else f"meet-{int(time.time())}"

    def browser_launch_options(self, *, headed: bool, auth_profile_dir: Optional[Path] = None) -> dict[str, Any]:
        exe = resolve_browser_executable(prefer_system_chrome=True)
        args = build_webrtc_chrome_args(headed=headed, offscreen=not headed)
        opts: dict[str, Any] = {
            "headless": False,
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
            platform_hook_js=_MEET_PLATFORM_HOOK_JS,
            override_gum=True,
            pooled_sfu_mode=False,
            frame_size=2048,
            silence_split_ms=700,
            virtual_camera_avatar=virtual_camera_avatar,
            bot_language=bot_language,
        )

    def screen_presenter_selectors(self) -> list[str]:
        return ["[data-self-name]", "[data-participant-id] span.notranslate"]

    async def resolve_call_frame(self, page: Any) -> Any:
        return getattr(page, "main_frame", page)

    async def _mute_prejoin_av(
        self,
        page: Any,
        *,
        enable_camera: bool = False,
        try_enable_camera: bool = False,
    ) -> bool:
        pats: list[str] = [r"Turn off microphone|Выключить микрофон"]
        if not enable_camera:
            pats.insert(0, r"Turn off camera|Выключить камеру")
        for pat in pats:
            try:
                btn = await _first_visible(page.get_by_role("button", name=re.compile(pat, re.IGNORECASE)))
                if btn is not None:
                    await _maybe_await(btn.click(timeout=2000))
            except Exception:
                continue
        if enable_camera and try_enable_camera:
            try:
                return bool(await self.set_camera_enabled(page, True))
            except Exception:
                return False
        return False

    async def _find_join_here_too(self, page: Any) -> Any:
        for role in ("button", "menuitem"):
            try:
                target = await _first_visible(page.get_by_role(role, name="Join here too", exact=False))
                if target is not None:
                    return target
            except Exception:
                continue
        return None

    async def pre_join_and_admit(
        self,
        page: Any,
        *,
        guest_name: str,
        use_saved_auth: bool = False,
        enable_camera: bool = False,
        timeout_sec: float = 30.0,
    ) -> dict[str, Any]:
        """Navigate Google Meet pre-join: mute mic (and camera when enable_camera=False),
        'Continue as guest', guest name, 'Join now'/'Ask to join',
        or 'Other ways to join' -> 'Join here too' (NEVER clicking 'Switch here')."""
        deadline = time.monotonic() + timeout_sec
        guest_continued = False
        camera_toggled_once = False
        while True:
            cam_enabled = await self._mute_prejoin_av(
                page,
                enable_camera=enable_camera,
                try_enable_camera=enable_camera and not camera_toggled_once,
            )
            if enable_camera and cam_enabled:
                camera_toggled_once = True
            if not guest_continued and not use_saved_auth:
                try:
                    cont = await _first_visible(
                        page.get_by_role("button", name=re.compile(r"Continue as guest|Продолжить как гость", re.IGNORECASE))
                    )
                    if cont is not None:
                        await _maybe_await(cont.click(timeout=2500))
                        guest_continued = True
                        await asyncio.sleep(0.35)
                except Exception:
                    pass

            # Fill guest name input when visible
            for sel in (
                'input[aria-label*="Your name" i]',
                'input[aria-label*="Ваше имя" i]',
                'input[aria-label*="имя" i]',
                'input[aria-label*="name" i]',
            ):
                try:
                    box = await _first_visible(page.locator(sel))
                    if box is not None:
                        await _maybe_await(box.fill(guest_name, timeout=2000))
                        break
                except Exception:
                    continue

            # Same-account safety: NEVER click 'Switch here' -> always use 'Other ways to join' -> 'Join here too'
            join_here = await self._find_join_here_too(page)
            if join_here is not None:
                if await self._mute_prejoin_av(
                    page,
                    enable_camera=enable_camera,
                    try_enable_camera=enable_camera and not camera_toggled_once,
                ):
                    camera_toggled_once = True
                await _maybe_await(join_here.click(timeout=3000))
                return {"joined": True, "action": "join_here_too", "lobbyWaiting": False}

            try:
                switch_btn = await _first_visible(page.get_by_role("button", name="Switch here", exact=False))
            except Exception:
                switch_btn = None
            if switch_btn is not None:
                if await self._mute_prejoin_av(
                    page,
                    enable_camera=enable_camera,
                    try_enable_camera=enable_camera and not camera_toggled_once,
                ):
                    camera_toggled_once = True
                other_ways = await _first_visible(page.get_by_role("button", name="Other ways to join", exact=False))
                if other_ways is not None:
                    await _maybe_await(other_ways.click(timeout=3000))
                    await asyncio.sleep(0.25)
                    join_here = await self._find_join_here_too(page)
                    if join_here is not None:
                        await _maybe_await(join_here.click(timeout=3000))
                        return {"joined": True, "action": "other_ways_join_here_too", "lobbyWaiting": False}

            for label, pat in (
                ("Join now", r"Join now|Присоединиться сейчас"),
                ("Ask to join", r"Ask to join|Попросить присоединиться|Отправить запрос"),
            ):
                try:
                    btn = await _first_visible(page.get_by_role("button", name=re.compile(pat, re.IGNORECASE)))
                    if btn is not None:
                        if await self._mute_prejoin_av(
                            page,
                            enable_camera=enable_camera,
                            try_enable_camera=enable_camera and not camera_toggled_once,
                        ):
                            camera_toggled_once = True
                        await _maybe_await(btn.click(timeout=2500))
                        return {
                            "joined": label == "Join now",
                            "action": label,
                            "lobbyWaiting": label == "Ask to join",
                        }
                except Exception:
                    continue

            if time.monotonic() >= deadline:
                return {"joined": False, "action": "timeout", "lobbyWaiting": False}
            await asyncio.sleep(0.25)

    async def probe_call_state(self, page: Any) -> dict[str, Any]:
        in_call = False
        lobby = False
        mic_muted = True
        call_ended = False
        error_reason: Optional[str] = None
        try:
            leave_btn = await _first_visible(
                page.locator('button[aria-label*="Leave call" i], button[aria-label*="Покинуть" i], button[aria-label*="Завершить" i]')
            )
            in_call = leave_btn is not None
            if not in_call:
                lobby_el = await _first_visible(
                    page.get_by_text(re.compile(r"Asking to be let in|Waiting for|Запрос отправлен|Ожидание", re.IGNORECASE))
                )
                lobby = lobby_el is not None
            turn_off = await _first_visible(
                page.locator('button[aria-label*="Turn off microphone" i], button[aria-label*="Выключить микрофон" i]')
            )
            mic_muted = turn_off is None
            ended_el = await _first_visible(
                page.get_by_text(
                    re.compile(
                        r"You left the meeting|Return to home screen|You can't join this video call|Вы покинули встречу|Вернуться на главный экран|Не удается присоединиться",
                        re.IGNORECASE,
                    )
                )
            )
            if ended_el is not None:
                call_ended = True
        except Exception as exc:
            error_reason = str(exc)
        return {
            "inCall": in_call,
            "lobbyWaiting": lobby,
            "participantsCount": 0,
            "micMuted": mic_muted,
            "callEnded": call_ended,
            "errorReason": error_reason,
        }

    async def set_mic_muted(self, page: Any, muted: bool) -> bool:
        for fr in iter_live_frames(page):
            try:
                res = await _maybe_await(fr.evaluate(_MEET_SET_MIC_JS, bool(muted)))
                if isinstance(res, str) and res != "not_found":
                    return True
            except Exception:
                continue
        return False

    async def set_camera_enabled(self, page: Any, enabled: bool) -> bool:
        for fr in iter_live_frames(page):
            try:
                res = await _maybe_await(fr.evaluate(_MEET_SET_CAMERA_JS, bool(enabled)))
                if res in ("already_enabled", "clicked_enable", "already_disabled", "clicked_disable"):
                    return True
            except Exception:
                continue
        return False

    async def leave_call(self, page: Any) -> None:
        try:
            btn = await _first_visible(
                page.locator('button[aria-label*="Leave call" i], button[aria-label*="Покинуть" i], button[aria-label*="Завершить" i]')
            )
            if btn is not None:
                await _maybe_await(btn.click(timeout=2500))
        except Exception:
            pass

    async def run_interactive_auth(self, profile_dir: Path, storage_state_path: Path) -> dict[str, Any]:
        profile_dir.mkdir(parents=True, exist_ok=True)
        storage_state_path.parent.mkdir(parents=True, exist_ok=True)
        return {
            "platform": self.platform_id,
            "profileDir": str(profile_dir),
            "storageStatePath": str(storage_state_path),
            "mode": "native_chrome_cdp",
            "authUrl": "https://accounts.google.com/",
        }
