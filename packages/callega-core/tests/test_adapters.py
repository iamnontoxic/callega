"""Unit tests for PlatformAdapter, AdapterRegistry, URL allowlists, and WebRTC invariants."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from callega_core.adapters import (
    GoogleMeetAdapter,
    YandexTelemostAdapter,
    default_registry,
)
from callega_core.browser import flush_all_tracks_across_frames


def test_adapter_registry_and_url_allowlists():
    reg = default_registry()
    assert set(reg.list_platforms()) == {"google_meet", "yandex_telemost"}

    gm = reg.require_for_url("https://meet.google.com/abc-defg-hij")
    assert isinstance(gm, GoogleMeetAdapter)
    assert gm.normalize_url("https://meet.google.com/abc-defg-hij").endswith("?hl=en")
    assert gm.extract_meeting_code("https://meet.google.com/abc-defg-hij?authuser=0") == "abc-defg-hij"

    tm = reg.require_for_url("https://telemost.yandex.ru/j/12345678901234")
    assert isinstance(tm, YandexTelemostAdapter)
    assert tm.matches_url("https://telemost.360.yandex.ru/j/98765432109876?utm=1")
    assert tm.extract_meeting_code("https://telemost.yandex.ru/j/55443322110099") == "tm-55443322110099"

    for bad in (
        "https://evil.example.com/meet.google.com/abc-defg-hij",
        "http://telemost.yandex.ru/j/12345678901234",
        "javascript:alert(1)",
        "https://meet.google.com/",
    ):
        assert reg.resolve_for_url(bad) is None
        with pytest.raises(ValueError):
            reg.require_for_url(bad)


def test_google_meet_webrtc_and_browser_invariants():
    gm = GoogleMeetAdapter()
    opts_bg = gm.browser_launch_options(headed=False)
    assert opts_bg["headless"] is False
    assert "--disable-audio-output" in opts_bg["args"]
    assert "--window-position=-32000,-32000" in opts_bg["args"]
    assert opts_bg["ignore_default_args"] == ["--enable-automation"]

    opts_fg = gm.browser_launch_options(headed=True)
    assert "--disable-audio-output" not in opts_fg["args"]

    js = gm.build_platform_webrtc_js("Callega")
    assert "data-internal-sink" in js
    assert "sampleRate: 48000" in js
    assert "sendonly" in js
    assert "window.__callegaWebrtcState" in js
    assert "window.__flushAllTracks" in js


def test_yandex_telemost_webrtc_goloom_invariants_and_iframe_resolution():
    tm = YandexTelemostAdapter()
    opts_bg = tm.browser_launch_options(headed=False)
    assert opts_bg["headless"] is True
    assert "--disable-audio-output" in opts_bg["args"]

    js = tm.build_platform_webrtc_js("Callega")
    assert "data-internal-sink" in js
    assert "sampleRate: 48000" in js
    assert "sendonly" in js
    assert "window.__flushAllTracks" in js
    assert "isPooledGoloomMid" in js
    assert "slotsConfig" in js
    assert "state.trackNames.clear()" in js
    assert "getContributingSources" in js
    assert '[class*="TextName"]' in tm.screen_presenter_selectors()

    main_fr = SimpleNamespace(url="https://telemost.yandex.ru/j/1234567890", is_detached=lambda: False)
    child_fr = SimpleNamespace(url="https://telemost.yandex.ru/private-join/1234567890?foo=1", is_detached=lambda: False)
    fake_page = SimpleNamespace(main_frame=main_fr, frames=[main_fr, child_fr])

    resolved = asyncio.run(tm.resolve_call_frame(fake_page))
    assert resolved is child_fr


def test_google_meet_never_clicks_switch_here_uses_join_here_too():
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
            return _Btn(lbl, False)

        def locator(self, _sel: str):
            return _Btn("none", False)

    gm = GoogleMeetAdapter()
    res = asyncio.run(gm.pre_join_and_admit(_Page(), guest_name="Callega", use_saved_auth=True, timeout_sec=2.0))
    assert res["joined"] is True
    assert "Switch here" not in clicked
    assert clicked == ["Other ways to join", "Join here too"]


def test_flush_all_tracks_invoked_across_all_frames():
    calls: list[str] = []

    class _Frame:
        def __init__(self, url: str, count: int):
            self.url = url
            self._count = count

        def is_detached(self):
            return False

        async def evaluate(self, _expr: str):
            calls.append(self.url)
            return self._count

    page = SimpleNamespace(frames=[_Frame("https://telemost.yandex.ru/j/1", 1), _Frame("https://telemost.yandex.ru/private-join/1", 3)])
    total = asyncio.run(flush_all_tracks_across_frames(page))
    assert total == 4
    assert len(calls) == 2
