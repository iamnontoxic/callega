"""Windows portability tests for the google_meet plugin."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest


def test_register_enables_tools_and_hooks_on_windows():
    import google_meet_plugin as plugin

    ctx = MagicMock()
    with patch.object(plugin, "_core_ships_google_meet", return_value=False), \
         patch.object(plugin.platform, "system", return_value="Windows"):
        plugin.register(ctx)

    registered_tools = [c.kwargs["name"] for c in ctx.register_tool.call_args_list]
    assert registered_tools == [
        "meet_join", "meet_status", "meet_transcript", "meet_screens", "meet_leave", "meet_say", "meet_dialogue"
    ]
    ctx.register_cli_command.assert_called_once()
    ctx.register_hook.assert_called_once()


def test_check_meet_requirements_accepts_windows():
    from google_meet_plugin import tools

    with patch("platform.system", return_value="Windows"), \
         patch("importlib.util.find_spec", return_value=SimpleNamespace()):
        assert tools.check_meet_requirements() is True


def test_audio_bridge_windows_detects_vb_cable():
    from google_meet_plugin import audio_bridge

    fake_devs = [(0, "Speakers (Realtek Audio)"), (2, "CABLE Input (VB-Audio Virtual Cable)")]
    with patch.object(audio_bridge.platform, "system", return_value="Windows"), \
         patch.object(audio_bridge, "_list_windows_waveout_devices", return_value=fake_devs):
        br = audio_bridge.AudioBridge()
        info = br.setup()

    assert info["platform"] == "windows"
    assert info["device_name"] == "CABLE Input (VB-Audio Virtual Cable)"
    assert info["write_target"].startswith("2:")


def test_audio_bridge_windows_raises_when_no_virtual_cable():
    from google_meet_plugin import audio_bridge

    fake_devs = [(0, "Speakers (Realtek Audio)")]
    with patch.object(audio_bridge.platform, "system", return_value="Windows"), \
         patch.object(audio_bridge, "_list_windows_waveout_devices", return_value=fake_devs):
        br = audio_bridge.AudioBridge()
        with pytest.raises(RuntimeError, match="VB-Cable"):
            br.setup()


def test_windows_graceful_stop_writes_sentinel_file(tmp_path):
    from google_meet_plugin import process_manager as pm

    out_dir = tmp_path / "abc-defg-hij"
    out_dir.mkdir(parents=True)
    pm._write_active({
        "pid": 22222,
        "meeting_id": "abc-defg-hij",
        "out_dir": str(out_dir),
        "url": "https://meet.google.com/abc-defg-hij",
        "started_at": 0,
    })

    observed_sentinel = []
    calls = {"n": 0}

    def _fake_is_bot(_pid, _rec):
        calls["n"] += 1
        if not observed_sentinel and (out_dir / "stop.signal").is_file():
            observed_sentinel.append((out_dir / "stop.signal").read_text(encoding="utf-8"))
        return calls["n"] < 3

    with patch.object(pm, "_pid_is_recorded_bot", side_effect=_fake_is_bot), \
         patch.object(pm.os, "name", "nt"), \
         patch.object(pm.time, "sleep", lambda _s: None):
        res = pm.stop(reason="win32 leave")

    assert res["ok"] is True
    assert observed_sentinel == ["win32 leave"]
    assert not (out_dir / "stop.signal").exists()
    assert pm._read_active() is None


def test_default_user_agent_matches_windows():
    from google_meet_plugin import meet_bot

    with patch.object(meet_bot.platform, "system", return_value="Windows"):
        ua = meet_bot._default_user_agent()
    assert "Windows NT 10.0; Win64; x64" in ua
