"""Unit and Playwright headless Chromium tests for Driverless Animated Virtual Camera Avatar."""

from __future__ import annotations

import asyncio
import io
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from callega_core.adapters import GoogleMeetAdapter, YandexTelemostAdapter
from callega_core.adapters.base import AdapterCapabilities, PlatformAdapter
from callega_core.adapters.google_meet import _MEET_SET_CAMERA_JS
from callega_core.adapters.yandex_telemost import _TELEMOST_SET_CAMERA_JS
from callega_core.browser import build_webrtc_chrome_args, resolve_browser_executable
from callega_core.models import BotStatus, JoinCommand, MeetingConfig
from callega_core.runner import BotSessionRunner
from callega_core.screen import build_screen_capture_js
from callega_core.webrtc.base_injector import build_core_webrtc_js


def test_build_core_webrtc_js_virtual_camera_enabled_and_disabled():
    js_on = build_core_webrtc_js(
        bot_guest_name="Каллега",
        virtual_camera_avatar=True,
        avatar_fps=22,
        avatar_width=640,
        avatar_height=360,
        bot_language="ru",
    )
    for marker in (
        "VIRTUAL_CAMERA_AVATAR = true",
        "AVATAR_FPS = 22",
        "AVATAR_W = 640",
        "AVATAR_H = 360",
        "createAnalyser()",
        "analyser.fftSize = 128",
        "analyser.smoothingTimeConstant = 0.76",
        "ensureAvatarBus",
        "window.__callegaAvatar",
        "window.__callegaPlayWakeChime",
        "callega-virtual-cam",
        "Callega Virtual Camera",
        "_callegaVirtualAvatar = true",
        "Формулирует…",
        "Слушает",
        "Говорит",
        "Запись идёт",
    ):
        assert marker in js_on, f"Missing marker {marker!r} in enabled WebRTC JS"

    js_off = build_core_webrtc_js(
        bot_guest_name="Callega",
        virtual_camera_avatar=False,
        avatar_fps=20,
        avatar_width=720,
        avatar_height=720,
        bot_language="en",
    )
    assert "VIRTUAL_CAMERA_AVATAR = false" in js_off
    assert "AVATAR_W = 720" in js_off
    assert "AVATAR_H = 720" in js_off
    assert "canvas.width = 16; canvas.height = 16;" in js_off
    assert "t.enabled = false;" in js_off


def test_models_virtual_camera_defaults_and_strict_validation():
    cfg = MeetingConfig(url="https://meet.google.com/abc-defg-hij")
    assert cfg.virtual_camera_avatar is True

    cfg_off = MeetingConfig(url="https://meet.google.com/abc-defg-hij", virtual_camera_avatar=False)
    assert cfg_off.virtual_camera_avatar is False

    status = BotStatus()
    assert status.camera_avatar_active is False

    cmd_default = JoinCommand.model_validate({"type": "join", "url": "https://meet.google.com/abc-defg-hij"})
    assert cmd_default.virtual_camera_avatar is True

    cmd_false = JoinCommand.model_validate(
        {"type": "join", "url": "https://meet.google.com/abc-defg-hij", "virtual_camera_avatar": False}
    )
    assert cmd_false.virtual_camera_avatar is False

    # extra="forbid" MUST stay strictly enforced on JoinCommand
    with pytest.raises(ValidationError):
        JoinCommand.model_validate(
            {
                "type": "join",
                "url": "https://meet.google.com/abc-defg-hij",
                "unexpected_field": 123,
            }
        )


def test_screen_capture_js_excludes_virtual_camera_self_video():
    js = build_screen_capture_js()
    assert "vt._callegaVirtualAvatar" in js
    assert "localTrackIds.has(vt.id)" in js
    assert "callega virtual camera" in js


def test_adapter_camera_capabilities_and_prejoin_safety():
    base_caps = AdapterCapabilities()
    assert base_caps.driverless_camera_avatar is False

    gm = GoogleMeetAdapter()
    tm = YandexTelemostAdapter()
    assert gm.capabilities.driverless_camera_avatar is True
    assert tm.capabilities.driverless_camera_avatar is True

    # Default non-abstract set_camera_enabled returns False
    class _DummyAdapter(PlatformAdapter):
        platform_id = "google_meet"
        display_name = "Dummy"
        capabilities = AdapterCapabilities()

        def matches_url(self, url): return True
        def normalize_url(self, url): return url
        def extract_meeting_code(self, url): return "x"
        def browser_launch_options(self, *, headed, auth_profile_dir=None): return {}
        def build_platform_webrtc_js(self, bot_guest_name, *, virtual_camera_avatar=True, bot_language="ru"): return ""
        def screen_presenter_selectors(self): return []
        async def pre_join_and_admit(self, page, *, guest_name, use_saved_auth=False, enable_camera=False): return {}
        async def resolve_call_frame(self, page): return page
        async def probe_call_state(self, page): return {}
        async def set_mic_muted(self, page, muted): return False
        async def leave_call(self, page): return None
        async def run_interactive_auth(self, profile_dir, storage_state_path): return {}

    assert asyncio.run(_DummyAdapter().set_camera_enabled(object(), True)) is False

    # JS markers for Google Meet & Yandex Telemost camera controls
    assert "aria-disabled" in _MEET_SET_CAMERA_JS
    assert "включить камеру" in _MEET_SET_CAMERA_JS
    assert "turn on camera" in _MEET_SET_CAMERA_JS
    assert "orb-global-bar" in _TELEMOST_SET_CAMERA_JS
    assert "turn-on-camera-button" in _TELEMOST_SET_CAMERA_JS
    assert "turn-off-camera-button" in _TELEMOST_SET_CAMERA_JS

    # Verify GoogleMeetAdapter.pre_join_and_admit with enable_camera=True still uses Other ways -> Join here too
    clicked: list[str] = []
    menu_opened = {"open": False}

    class _Btn:
        def __init__(self, name: str, visible: bool = True):
            self._name = name
            self._visible = visible

        @property
        def first(self):
            return self

        def count(self):
            return 1 if self._visible else 0

        def is_visible(self):
            return self._visible

        def click(self, **_kw):
            clicked.append(self._name)
            if self._name == "Other ways to join":
                menu_opened["open"] = True

    class _Page:
        def get_by_role(self, role: str, name="", **_kw):
            lbl = name if isinstance(name, str) else getattr(name, "pattern", "")
            if lbl == "Switch here":
                return _Btn("Switch here", True)
            if lbl == "Other ways to join":
                return _Btn("Other ways to join", True)
            if lbl == "Join here too" and role == "menuitem":
                return _Btn("Join here too", menu_opened["open"])
            if "Turn off camera" in lbl:
                return _Btn("Turn off camera", True)
            return _Btn(lbl, False)

        def locator(self, _sel: str):
            return _Btn("none", False)

    res = asyncio.run(
        gm.pre_join_and_admit(_Page(), guest_name="Callega", use_saved_auth=True, enable_camera=True, timeout_sec=2.0)
    )
    assert res["joined"] is True
    assert "Switch here" not in clicked
    assert "Turn off camera" not in clicked
    assert clicked == ["Other ways to join", "Join here too"]


def test_runner_avatar_state_helpers_and_dedup():
    out = io.StringIO()
    runner = BotSessionRunner(out_stream=out, dry_run=True)
    runner.config = MeetingConfig(url="https://meet.google.com/abc-defg-hij", virtual_camera_avatar=True)
    runner.status.auto_reply = False
    assert runner._desired_idle_avatar_state() == "muted"

    runner.status.auto_reply = True
    runner._latched_stop = False
    runner.status.dialogue_standby = False
    assert runner._desired_idle_avatar_state() == "listening"

    runner.status.dialogue_standby = True
    assert runner._desired_idle_avatar_state() == "muted"
    runner.status.dialogue_standby = False

    pushed: list[tuple[str, str]] = []

    class _FakeFrame:
        url = "https://meet.google.com/abc-defg-hij"

        def is_detached(self):
            return False

        async def evaluate(self, _expr, arg=None):
            if isinstance(arg, list) and len(arg) == 2:
                pushed.append((arg[0], arg[1]))
            return {"ok": True}

    runner._page = SimpleNamespace(frames=[_FakeFrame()])
    asyncio.run(runner._push_browser_avatar_state("listening"))
    asyncio.run(runner._push_browser_avatar_state("listening"))  # deduped
    asyncio.run(runner._push_browser_avatar_state("thinking"))
    asyncio.run(runner._push_browser_avatar_state("speaking", "Ответ"))
    asyncio.run(runner._push_browser_avatar_state("muted"))
    assert pushed == [("listening", ""), ("thinking", ""), ("speaking", "Ответ"), ("muted", "")]


def test_playwright_headless_virtual_camera_avatar_e2e():
    """Real Playwright headless Chromium verification of virtual camera avatar, pixel animation, wake chime, and self-video exclusion."""
    playwright_async = pytest.importorskip("playwright.async_api")

    async def _run():
        async with playwright_async.async_playwright() as pw:
            exe = resolve_browser_executable(prefer_system_chrome=False)
            launch_opts = {
                "headless": True,
                "args": build_webrtc_chrome_args(headed=False),
            }
            if exe:
                launch_opts["executable_path"] = exe
            browser = await pw.chromium.launch(**launch_opts)
            try:
                # --- Case 1: virtual_camera_avatar=True (640x360 animated avatar + screen self-video exclusion) ---
                ctx = await browser.new_context()
                await ctx.add_init_script(
                    build_core_webrtc_js(
                        bot_guest_name="Каллега",
                        virtual_camera_avatar=True,
                        avatar_fps=22,
                        avatar_width=640,
                        avatar_height=360,
                        bot_language="ru",
                    )
                )
                await ctx.add_init_script(build_screen_capture_js())
                page = await ctx.new_page()
                await page.route(
                    "https://callega.local/**",
                    lambda route: route.fulfill(
                        status=200,
                        content_type="text/html; charset=utf-8",
                        body="<!doctype html><html><body style='margin:0;background:#000;'></body></html>",
                    ),
                )
                await page.goto("https://callega.local/room", wait_until="domcontentloaded")

                # 1. enumerateDevices() exposes spoofed videoinput & audioinput
                devs = await page.evaluate(
                    "async () => (await navigator.mediaDevices.enumerateDevices()).map(d => ({kind: d.kind, deviceId: d.deviceId, label: d.label, json: d.toJSON()}))"
                )
                assert any(
                    d["kind"] == "videoinput"
                    and d["deviceId"] == "callega-virtual-cam"
                    and d["label"] == "Callega Virtual Camera"
                    for d in devs
                ), f"Missing spoofed videoinput in {devs}"
                assert any(
                    d["kind"] == "audioinput"
                    and d["deviceId"] == "callega-virtual-mic"
                    and d["label"] == "Callega Virtual Microphone"
                    for d in devs
                ), f"Missing spoofed audioinput in {devs}"

                # 2. getUserMedia({video: true, audio: true}) returns live 640x360 virtual camera track
                gum_info = await page.evaluate(
                    """async () => {
                        const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
                        const vt = stream.getVideoTracks()[0];
                        const at = stream.getAudioTracks()[0];
                        window.__testSelfStream = stream;
                        const st = window.__callegaWebrtcState;
                        return {
                            hasVideo: !!vt,
                            hasAudio: !!at,
                            videoReady: vt ? vt.readyState : null,
                            videoEnabled: vt ? vt.enabled : null,
                            videoLabel: vt ? vt.label : null,
                            videoFlag: vt ? !!vt._callegaVirtualAvatar : false,
                            videoTrackedLocal: vt ? st.localTrackIds.has(vt.id) : false,
                            settings: vt && vt.getSettings ? vt.getSettings() : null,
                            caps: vt && vt.getCapabilities ? vt.getCapabilities() : null,
                            analyserFft: st.micBus && st.micBus.analyser ? st.micBus.analyser.fftSize : 0,
                        };
                    }"""
                )
                assert gum_info["hasVideo"] is True
                assert gum_info["hasAudio"] is True
                assert gum_info["videoReady"] == "live"
                assert gum_info["videoEnabled"] is True
                assert gum_info["videoLabel"] == "Callega Virtual Camera"
                assert gum_info["videoFlag"] is True
                assert gum_info["videoTrackedLocal"] is True
                assert gum_info["settings"]["width"] == 640
                assert gum_info["settings"]["height"] == 360
                assert gum_info["settings"]["deviceId"] == "callega-virtual-cam"
                assert gum_info["analyserFft"] == 128

                # 3. Avatar states, decision card, wake chime, and pixel change verification
                frame_muted = await page.evaluate(
                    """() => {
                        window.__callegaAvatar.setState('muted');
                        const c = document.querySelector('canvas[data-callega-avatar-canvas="1"]');
                        return { dataUrl: c.toDataURL('image/png'), st: window.__callegaAvatar.getState() };
                    }"""
                )
                assert frame_muted["st"]["state"] == "muted"
                assert frame_muted["st"]["trackLive"] is True

                chime_res = await page.evaluate("async () => await window.__callegaPlayWakeChime()")
                assert chime_res["ok"] is True
                assert chime_res["durationMs"] == 120

                await page.evaluate("() => window.__callegaAvatar.setState('speaking')")
                await page.evaluate("() => window.__callegaAvatar.setDecisionCard('Релиз подтверждён на пятницу')")
                await asyncio.sleep(0.18)
                frame_speaking_1 = await page.evaluate(
                    """() => {
                        const c = document.querySelector('canvas[data-callega-avatar-canvas="1"]');
                        return { dataUrl: c.toDataURL('image/png'), st: window.__callegaAvatar.getState() };
                    }"""
                )
                await asyncio.sleep(0.18)
                frame_speaking_2 = await page.evaluate(
                    """() => {
                        const c = document.querySelector('canvas[data-callega-avatar-canvas="1"]');
                        return { dataUrl: c.toDataURL('image/png'), st: window.__callegaAvatar.getState() };
                    }"""
                )
                assert frame_speaking_1["st"]["effectiveState"] == "speaking"
                assert frame_speaking_1["dataUrl"] != frame_muted["dataUrl"]
                assert frame_speaking_2["dataUrl"] != frame_speaking_1["dataUrl"]
                assert frame_speaking_2["st"]["frameCount"] > frame_speaking_1["st"]["frameCount"]

                # 4. Self-video exclusion: visible 640x360 <video> playing virtual camera must NOT be captured as a slide
                self_screen_res = await page.evaluate(
                    """async () => {
                        const v = document.createElement('video');
                        v.muted = true;
                        v.autoplay = true;
                        v.playsInline = true;
                        v.style.width = '640px';
                        v.style.height = '360px';
                        v.srcObject = window.__testSelfStream;
                        document.body.appendChild(v);
                        await v.play();
                        await new Promise(r => setTimeout(r, 120));
                        return {
                            vw: v.videoWidth,
                            vh: v.videoHeight,
                            drain: window.__callegaDrainScreens({ force: true }),
                        };
                    }"""
                )
                assert self_screen_res["vw"] == 640
                assert self_screen_res["vh"] == 360
                assert self_screen_res["drain"]["active"] is False
                assert self_screen_res["drain"]["frames"] == []

                # 5. Control check: a non-local 640x360 presentation <video> IS still captured
                remote_screen_res = await page.evaluate(
                    """async () => {
                        const slideCanvas = document.createElement('canvas');
                        slideCanvas.width = 640;
                        slideCanvas.height = 360;
                        const sctx = slideCanvas.getContext('2d');
                        sctx.fillStyle = '#ffffff';
                        sctx.fillRect(0, 0, 640, 360);
                        sctx.fillStyle = '#1d4ed8';
                        sctx.fillRect(40, 40, 560, 120);
                        const v2 = document.createElement('video');
                        v2.muted = true;
                        v2.autoplay = true;
                        v2.playsInline = true;
                        v2.style.width = '640px';
                        v2.style.height = '360px';
                        v2.srcObject = slideCanvas.captureStream(10);
                        document.body.appendChild(v2);
                        await v2.play();
                        await new Promise(r => setTimeout(r, 120));
                        return window.__callegaDrainScreens({ force: true });
                    }"""
                )
                assert remote_screen_res["active"] is True
                assert len(remote_screen_res["frames"]) == 1
                assert remote_screen_res["frames"][0]["width"] == 640
                assert remote_screen_res["frames"][0]["height"] == 360

                # 6. Smoke-test Google Meet & Telemost camera JS selectors in real DOM
                meet_cam_res = await page.evaluate(
                    """(fnSrc) => {
                        const fn = eval(fnSrc);
                        const disBtn = document.createElement('button');
                        disBtn.setAttribute('aria-label', 'Turn on camera');
                        disBtn.setAttribute('aria-disabled', 'true');
                        disBtn.style.width = '40px'; disBtn.style.height = '40px';
                        document.body.appendChild(disBtn);
                        const blockedRes = fn(true);
                        disBtn.remove();

                        let clicks = 0;
                        const onBtn = document.createElement('button');
                        onBtn.setAttribute('aria-label', 'Включить камеру');
                        onBtn.style.width = '40px'; onBtn.style.height = '40px';
                        onBtn.addEventListener('click', () => { clicks += 1; onBtn.setAttribute('aria-label', 'Выключить камеру'); });
                        document.body.appendChild(onBtn);
                        const r1 = fn(true);
                        const r2 = fn(true);
                        onBtn.remove();
                        return { blockedRes, r1, r2, clicks };
                    }""",
                    _MEET_SET_CAMERA_JS,
                )
                assert meet_cam_res == {
                    "blockedRes": "not_found_or_blocked",
                    "r1": "clicked_enable",
                    "r2": "already_enabled",
                    "clicks": 1,
                }

                telemost_cam_res = await page.evaluate(
                    """(fnSrc) => {
                        const fn = eval(fnSrc);
                        // Wrapper shell with orb-global-bar and no call root must return null
                        const bar = document.createElement('div');
                        bar.setAttribute('data-testid', 'orb-global-bar');
                        document.body.appendChild(bar);
                        const wrapperRes = fn(true);
                        bar.remove();

                        const root = document.createElement('div');
                        root.setAttribute('data-testid', 'call-content');
                        let clicks = 0;
                        const btn = document.createElement('button');
                        btn.setAttribute('data-testid', 'turn-on-camera-button');
                        btn.setAttribute('aria-label', 'Включить камеру');
                        btn.addEventListener('click', () => {
                            clicks += 1;
                            btn.setAttribute('data-testid', 'turn-off-camera-button');
                            btn.setAttribute('aria-label', 'Выключить камеру');
                        });
                        root.appendChild(btn);
                        document.body.appendChild(root);
                        const r1 = fn(true);
                        const r2 = fn(true);
                        root.remove();
                        return { wrapperRes, r1, r2, clicks };
                    }""",
                    _TELEMOST_SET_CAMERA_JS,
                )
                assert telemost_cam_res == {
                    "wrapperRes": None,
                    "r1": "clicked_enable",
                    "r2": "already_enabled",
                    "clicks": 1,
                }
                await ctx.close()

                # --- Case 2: virtual_camera_avatar=False preserves legacy 16x16 disabled video track ---
                ctx_off = await browser.new_context()
                await ctx_off.add_init_script(
                    build_core_webrtc_js(bot_guest_name="Callega", virtual_camera_avatar=False)
                )
                page_off = await ctx_off.new_page()
                await page_off.route(
                    "https://callega.local/**",
                    lambda route: route.fulfill(
                        status=200,
                        content_type="text/html; charset=utf-8",
                        body="<!doctype html><html><body></body></html>",
                    ),
                )
                await page_off.goto("https://callega.local/off", wait_until="domcontentloaded")
                off_info = await page_off.evaluate(
                    """async () => {
                        const devs = await navigator.mediaDevices.enumerateDevices();
                        const hasCam = devs.some(d => d.kind === 'videoinput' && d.deviceId === 'callega-virtual-cam');
                        const stream = await navigator.mediaDevices.getUserMedia({ video: true });
                        const vt = stream.getVideoTracks()[0];
                        return {
                            hasCam,
                            enabled: vt ? vt.enabled : null,
                            settings: vt && vt.getSettings ? vt.getSettings() : null,
                        };
                    }"""
                )
                assert off_info["hasCam"] is False
                assert off_info["enabled"] is False
                await ctx_off.close()

                # --- Case 3: SEC-1 & LOGIC-2 regression (placeholder injection + lazy bus + teardown) ---
                ctx_sec = await browser.new_context()
                await ctx_sec.add_init_script(
                    build_core_webrtc_js(
                        bot_guest_name="__CALLEGA_PLATFORM_HOOK__",
                        bot_language="__CALLEGA_BOT_GUEST_NAME__",
                        platform_hook_js="window.__callegaPlatformHookLoaded = true;",
                        virtual_camera_avatar=True,
                    )
                )
                page_sec = await ctx_sec.new_page()
                await page_sec.route(
                    "https://callega.local/**",
                    lambda route: route.fulfill(
                        status=200,
                        content_type="text/html; charset=utf-8",
                        body="<!doctype html><html><body></body></html>",
                    ),
                )
                await page_sec.goto("https://callega.local/sec", wait_until="domcontentloaded")
                sec_info = await page_sec.evaluate(
                    """async () => {
                        const hookLoaded = !!window.__callegaPlatformHookLoaded;
                        // Push muted BEFORE getUserMedia: must NOT eagerly create canvas/timer
                        const preSet = window.__callegaAvatar.setState('muted', { subtitle: 'Тихий' });
                        const canvasesBefore = document.querySelectorAll('[data-callega-avatar-canvas]').length;
                        // Now call getUserMedia -> bus initializes directly into saved 'muted' mode
                        const s1 = await navigator.mediaDevices.getUserMedia({ video: true });
                        const stAfterInit = window.__callegaAvatar.getState();
                        const canvasesAfter1 = document.querySelectorAll('[data-callega-avatar-canvas]').length;
                        // Simulate ended masterTrack and re-init -> old canvas must be removed (no leak)
                        window.__callegaWebrtcState.avatarBus.masterTrack.stop();
                        const s2 = await navigator.mediaDevices.getUserMedia({ video: true });
                        const canvasesAfter2 = document.querySelectorAll('[data-callega-avatar-canvas]').length;
                        s1.getTracks().forEach(t => t.stop());
                        s2.getTracks().forEach(t => t.stop());
                        return { hookLoaded, preSet, canvasesBefore, stAfterInit, canvasesAfter1, canvasesAfter2 };
                    }"""
                )
                assert sec_info["hookLoaded"] is True
                assert sec_info["preSet"]["initialized"] is False
                assert sec_info["canvasesBefore"] == 0
                assert sec_info["stAfterInit"]["initialized"] is True
                assert sec_info["stAfterInit"]["state"] == "muted"
                assert sec_info["canvasesAfter1"] == 1
                assert sec_info["canvasesAfter2"] == 1
                await ctx_sec.close()
            finally:
                await browser.close()

    asyncio.run(_run())


def test_runner_force_push_and_google_meet_camera_retry():
    """Regression for LOGIC-3 (force push on lobby->in_call) and LOGIC-4 (Meet pre-join camera retry)."""
    out = io.StringIO()
    runner = BotSessionRunner(out_stream=out, dry_run=True)
    runner.config = MeetingConfig(url="https://meet.google.com/abc-defg-hij", virtual_camera_avatar=True)
    pushed: list[tuple[str, str]] = []

    class _FakeFrame:
        url = "https://meet.google.com/abc-defg-hij"

        def is_detached(self):
            return False

        async def evaluate(self, _expr, arg=None):
            if isinstance(arg, list) and len(arg) == 2:
                pushed.append((arg[0], arg[1]))
            return {"ok": True}

    runner._page = SimpleNamespace(frames=[_FakeFrame()])
    asyncio.run(runner._push_browser_avatar_state("muted"))
    asyncio.run(runner._push_browser_avatar_state("muted"))
    asyncio.run(runner._push_browser_avatar_state("muted", force=True))
    assert pushed == [("muted", ""), ("muted", "")]

    gm = GoogleMeetAdapter()
    cam_calls = 0

    async def _fake_set_camera(page, enabled):
        del page, enabled
        nonlocal cam_calls
        cam_calls += 1
        return cam_calls >= 2

    gm.set_camera_enabled = _fake_set_camera  # type: ignore[method-assign]

    class _Btn:
        def __init__(self, visible: bool):
            self._visible = visible

        async def count(self):
            return 1 if self._visible else 0

        def nth(self, _idx: int):
            return self

        async def is_visible(self):
            return self._visible

        async def click(self, timeout=2500):
            return None

    class _Page:
        def get_by_role(self, role, name=None, exact=False):
            del role, exact
            label = name.pattern if hasattr(name, "pattern") else str(name or "")
            if "Join now" in label and cam_calls >= 2:
                return _Btn(True)
            return _Btn(False)

        def locator(self, *_args, **_kwargs):
            return _Btn(False)

    res = asyncio.run(
        gm.pre_join_and_admit(_Page(), guest_name="Callega", use_saved_auth=True, enable_camera=True, timeout_sec=3.0)
    )
    assert res["joined"] is True
    assert cam_calls == 2
