"""Unit tests for Google Meet v0.5.0: anti-bot Chrome launch, Dec 2026 two-step guest pre-join,
GigaAM-v4 STT multipart (no language field), Russian TTS normalization, sentence-streamed dialogue,
anti-noise / anti-echo protection, instant barge-in, and hot meet_dialogue switching.
"""

from __future__ import annotations

import io
import json
import queue
import re
import struct
import threading
import time
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from google_meet_plugin import meet_bot, process_manager as pm, tools
from google_meet_plugin.dialogue_engine import (
    DialogueResponder,
    compute_coalesce_delay,
    is_echo_of_spoken,
    iter_sentences_from_deltas,
)
from google_meet_plugin.stt_pipeline import (
    DialogueTranscriptStore,
    ParticipantAudioArchive,
    SttTranscriber,
    UtteranceSegment,
    normalize_for_tts_ru,
    synthesize_speech_wav,
)
from google_meet_plugin.webrtc_injector import build_webrtc_init_script


def _make_wav(duration_sec: float = 0.25, sample_rate: int = 24000) -> bytes:
    n_samples = int(duration_sec * sample_rate)
    pcm = struct.pack(f"<{n_samples}h", *([120] * n_samples))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# 1. Anti-bot browser launch (system Chrome preference, headless=False offscreen, fallback)
# ---------------------------------------------------------------------------

def test_anti_bot_browser_launch_offscreen_and_linux_fallback(tmp_path, monkeypatch):
    fake_chrome = tmp_path / "chrome.exe"
    fake_chrome.write_bytes(b"MZ")
    monkeypatch.setenv("HERMES_CHROMIUM_EXECUTABLE", str(fake_chrome))

    assert meet_bot._resolve_browser_executable() == str(fake_chrome)

    bg_args = meet_bot._build_chrome_args(headed=False, legacy_openai_rt=False)
    assert "--window-position=-32000,-32000" in bg_args
    assert "--window-size=1280,800" in bg_args
    assert "--disable-audio-output" in bg_args
    assert "--use-fake-device-for-media-stream" in bg_args
    assert "--disable-blink-features=AutomationControlled" in bg_args

    fg_args = meet_bot._build_chrome_args(headed=True, legacy_openai_rt=False)
    assert "--window-position=-32000,-32000" not in fg_args
    assert "--disable-audio-output" not in fg_args

    calls = []

    class _FakeChromium:
        def __init__(self, fail_headed=False):
            self.fail_headed = fail_headed

        def launch(self, **kw):
            calls.append(kw)
            if self.fail_headed and kw.get("headless") is False:
                raise RuntimeError("Missing X server or $DISPLAY")
            return SimpleNamespace(kw=kw)

    # Desktop/Windows normal case: headless=False even when cfg.headed is False
    pw_ok = SimpleNamespace(chromium=_FakeChromium(fail_headed=False))
    res = meet_bot._launch_browser(pw_ok, SimpleNamespace(headed=False))
    assert len(calls) == 1
    assert res.kw["headless"] is False
    assert res.kw["ignore_default_args"] == ["--enable-automation"]
    assert res.kw["executable_path"] == str(fake_chrome)
    assert "--disable-audio-output" in res.kw["args"]
    assert "--window-position=-32000,-32000" in res.kw["args"]

    # Headless Linux without X11 fallback: retries with headless=True and strips --window-position
    calls.clear()
    pw_no_x11 = SimpleNamespace(chromium=_FakeChromium(fail_headed=True))
    res_fb = meet_bot._launch_browser(pw_no_x11, SimpleNamespace(headed=False))
    assert len(calls) == 2
    assert calls[0]["headless"] is False
    assert res_fb.kw["headless"] is True
    assert all(not a.startswith("--window-position=") for a in res_fb.kw["args"])
    assert "--disable-audio-output" in res_fb.kw["args"]

    # Stealth webdriver undefined in both init scripts
    assert "navigator, 'webdriver'" in meet_bot._STEALTH_INIT_JS
    init_js = build_webrtc_init_script(bot_guest_name="Hermes Agent")
    assert "navigator, 'webdriver'" in init_js
    assert "__hermesMeetPlayWav" in init_js
    assert "__hermesMeetStopPlayback" in init_js
    assert "__hermesMeetDrainAudio" in init_js
    assert "__hermesMeetFlushAll" in init_js


# ---------------------------------------------------------------------------
# 2. Dec 2026 Two-step Google Meet guest pre-join ('Continue as guest' -> 'Your name' -> 'Ask to join')
# ---------------------------------------------------------------------------

def test_two_step_continue_as_guest_prejoin_flow(tmp_path):
    class _Loc:
        def __init__(self, visible_fn, click_fn=None, fill_fn=None, val_fn=None):
            self._vis = visible_fn
            self._click = click_fn or (lambda **_k: None)
            self._fill = fill_fn or (lambda *_a, **_k: None)
            self._val = val_fn or (lambda: "")

        @property
        def first(self):
            return self

        def count(self):
            return 1 if self._vis() else 0

        def is_visible(self):
            return bool(self._vis())

        def click(self, timeout=None):
            self._click()

        def fill(self, text, timeout=None):
            self._fill(text)

        def input_value(self):
            return self._val()

    class _TwoStepGuestPage:
        def __init__(self):
            self.frames = [self]
            self.popup_open = True
            self.camera_on = True
            self.mic_on = True
            self.guest_step_opened = False
            self.guest_name_val = ""
            self.asked_to_join = False
            self.events = []

        def get_by_role(self, role, name=None, exact=False):
            def _matches(label: str) -> bool:
                if hasattr(name, "search"):
                    return bool(name.search(label))
                return label == name if exact else (str(name or "").lower() in label.lower())

            if role == "button":
                if self.popup_open and _matches("Got it"):
                    return _Loc(lambda: self.popup_open, lambda: (setattr(self, "popup_open", False), self.events.append("dismiss:Got it")))
                if self.camera_on and _matches("Turn off camera"):
                    return _Loc(lambda: self.camera_on, lambda: (setattr(self, "camera_on", False), self.events.append("mute:camera")))
                if self.mic_on and _matches("Turn off microphone"):
                    return _Loc(lambda: self.mic_on, lambda: (setattr(self, "mic_on", False), self.events.append("mute:mic")))
                if not self.mic_on and _matches("Turn on microphone"):
                    return _Loc(lambda: not self.mic_on, lambda: None)
                if not self.guest_step_opened and _matches("Continue as guest"):
                    return _Loc(
                        lambda: not self.guest_step_opened,
                        lambda: (setattr(self, "guest_step_opened", True), self.events.append("click:Continue as guest")),
                    )
                if self.guest_step_opened and bool(self.guest_name_val.strip()) and _matches("Ask to join"):
                    return _Loc(
                        lambda: self.guest_step_opened and bool(self.guest_name_val.strip()),
                        lambda: (setattr(self, "asked_to_join", True), self.events.append("click:Ask to join")),
                    )
            return _Loc(lambda: False)

        def locator(self, sel):
            # Name input ONLY mounts after clicking 'Continue as guest'
            if ("Your name" in sel or 'type="text"' in sel or "name" in sel) and "button" not in sel:
                return _Loc(
                    lambda: self.guest_step_opened,
                    fill_fn=lambda txt: (setattr(self, "guest_name_val", txt), self.events.append(f"fill:{txt}")),
                    val_fn=lambda: self.guest_name_val,
                )
            return _Loc(lambda: False)

        def get_by_placeholder(self, pat):
            return _Loc(lambda: False)

    page = _TwoStepGuestPage()
    state = meet_bot._BotState(tmp_path, "vbk-jkex-xbd", "https://meet.google.com/vbk-jkex-xbd")
    cfg = meet_bot._BotConfig(guest_name="Hermes Agent")

    with patch("google_meet_plugin.meet_bot.time.sleep"):
        meet_bot._join(page, cfg, state, timeout=5.0, keep_mic=False)

    assert page.camera_on is False
    assert page.mic_on is False
    assert page.guest_step_opened is True
    assert page.guest_name_val == "Hermes Agent"
    assert page.asked_to_join is True
    assert state.lobby_waiting is True
    assert page.events.index("click:Continue as guest") < page.events.index("fill:Hermes Agent")
    assert page.events.index("fill:Hermes Agent") < page.events.index("click:Ask to join")


# ---------------------------------------------------------------------------
# 3. GigaAM-v4 STT multipart omits 'language' field (prevents HTTP 400)
# ---------------------------------------------------------------------------

def test_gigaam_stt_omits_language_multipart_field():
    captured_bodies: list[bytes] = []

    def _fake_post(url, body, headers, timeout=20.0):
        captured_bodies.append(bytes(body or b""))
        return 200, json.dumps({"text": "привет коллеги"}).encode("utf-8")

    pcm_16k = b"\x10\x00" * 8000  # 0.5s 16 kHz s16le
    tr_giga = SttTranscriber(
        stt_url="http://127.0.0.1:8765/v1/audio/transcriptions",
        stt_model="gigaam-v4",
        language="ru",
        postprocess_url="",
    )
    with patch("google_meet_plugin.stt_pipeline._http_post_keepalive", side_effect=_fake_post):
        txt = tr_giga.transcribe_pcm(pcm_16k, sample_rate=16000)
    assert txt == "привет коллеги"
    assert len(captured_bodies) == 1
    assert b'name="model"' in captured_bodies[0]
    assert b"gigaam-v4" in captured_bodies[0]
    assert b'name="language"' not in captured_bodies[0]

    captured_bodies.clear()
    tr_whisper = SttTranscriber(
        stt_url="http://127.0.0.1:8765/v1/audio/transcriptions",
        stt_model="whisper-large-v3",
        language="ru",
        postprocess_url="",
    )
    with patch("google_meet_plugin.stt_pipeline._http_post_keepalive", side_effect=_fake_post):
        tr_whisper.transcribe_pcm(pcm_16k, sample_rate=16000)
    assert b'name="language"' in captured_bodies[0]


# ---------------------------------------------------------------------------
# 4. Russian TTS normalization strictly in TTS path (transcript remains untouched)
# ---------------------------------------------------------------------------

def test_normalize_for_tts_ru_and_clean_transcript(tmp_path):
    raw_reply = "Встреча 11.12.2026 в 14:05: готовность API 95%, бюджет 1500 руб."
    norm = normalize_for_tts_ru(raw_reply)
    assert "11.12.2026" not in norm
    assert "14:05" not in norm
    assert "95%" not in norm
    assert "декабря" in norm
    assert "четырнадцать" in norm
    assert "процент" in norm
    assert "рубл" in norm

    sent_payloads: list[dict] = []
    fake_wav = _make_wav(0.2, 24000)

    def _fake_tts_post(url, body, headers, timeout=35.0):
        sent_payloads.append(json.loads(body.decode("utf-8")))
        return 200, fake_wav

    with patch("google_meet_plugin.stt_pipeline._http_post_keepalive", side_effect=_fake_tts_post):
        wav_out, backend = synthesize_speech_wav(raw_reply, tts_url="http://127.0.0.1:8774/tts", voice="ru_m5")
    assert wav_out == fake_wav
    assert backend == "teratts:ru_m5"
    assert sent_payloads[0]["text"] == norm

    # Store keeps original un-normalized text in transcript.txt / segments.jsonl
    store = DialogueTranscriptStore(tmp_path, meeting_id="abc-defg-hij", url="https://meet.google.com/abc-defg-hij")
    store.add_segment(UtteranceSegment(seq=1, speaker="Hermes Agent", text=raw_reply, start_ms=1000, end_ms=2500))
    assert raw_reply in (tmp_path / "transcript.txt").read_text(encoding="utf-8")


# ---------------------------------------------------------------------------
# 5. Incremental sentence streaming, cancel_event, standby commands & partial commit
# ---------------------------------------------------------------------------

def test_sentence_streaming_and_cancellation():
    deltas = [
        "<think>plan</think>Да, слышу вас отлично, и т. д. работает! ",
        "Второе предложение идёт следом. ",
        "Третье предложение.",
    ]
    cancel_ev = threading.Event()
    it = iter_sentences_from_deltas(deltas, cancel_event=cancel_ev)
    first = next(it)
    assert "слышу вас отлично" in first
    assert "<think>" not in first
    cancel_ev.set()
    assert list(it) == []

    assert compute_coalesce_delay("Как слышно?") == pytest.approx(0.28)
    assert compute_coalesce_delay("Я думаю что") == pytest.approx(0.75)


# ---------------------------------------------------------------------------
# 6. LiveDialogueController: prefetch pipeline, anti-noise, anti-echo, instant barge-in & hot toggle
# ---------------------------------------------------------------------------

def test_live_dialogue_streaming_anti_noise_anti_echo_and_barge_in(tmp_path):
    state = meet_bot._BotState(tmp_path, "abc-defg-hij", "https://meet.google.com/abc-defg-hij")
    state.set(in_call=True, mic_state="muted")
    store = DialogueTranscriptStore(tmp_path, meeting_id="abc-defg-hij", url="https://meet.google.com/abc-defg-hij")
    archive = ParticipantAudioArchive(tmp_path / "participants", sample_rate=16000)
    utt_q: queue.Queue = queue.Queue()

    def _fake_stream_llm(messages, *, provider="", model="", timeout=16.0, cancel_event=None):
        for chunk in (
            "Первая фраза готова. ",
            "Вторая длинная фраза для проверки префетча.",
        ):
            if cancel_event is not None and cancel_event.is_set():
                return
            yield chunk, "openai-codex:gpt-6.2-sol"

    responder = DialogueResponder(bot_name="Hermes Agent", llm_stream_caller=_fake_stream_llm)
    wav_bytes = _make_wav(1.4, 24000)
    synth_calls: list[str] = []

    def _fake_tts(text, *, tts_url="", voice="ru_m5"):
        synth_calls.append(text)
        return wav_bytes, f"teratts_http:{voice}"

    cfg = meet_bot._BotConfig(
        out_dir=tmp_path,
        guest_name="Hermes Agent",
        auto_reply=True,
        tts_url="http://127.0.0.1:8774/tts",
        tts_voice="ru_m5",
        stt_url="http://127.0.0.1:8765/v1/audio/transcriptions",
        dialogue_prompt="",
        dialogue_model="",
    )
    dlg = meet_bot.LiveDialogueController(
        cfg=cfg,
        state=state,
        store=store,
        archive=archive,
        utt_queue=utt_q,
        responder=responder,
        tts_fn=_fake_tts,
        warmup_tts_fn=lambda *_a: True,
        probe_stt_fn=lambda *_a: {"stt": True, "postprocess": True},
        coalesce_sec=0.01,
        coalesce_incomplete_sec=0.02,
        barge_in_echo_grace_sec=0.05,
    )

    class _CallPage:
        def __init__(self):
            self.frames = [self]
            self.mic_muted = True
            self.playing_sources = 0
            self.stop_calls = 0

        def evaluate(self, js, arg=None):
            if arg in (True, False):
                if arg is True:
                    if self.mic_muted:
                        return "already_muted"
                    self.mic_muted = True
                    return "clicked_mute"
                else:
                    if not self.mic_muted:
                        return "already_unmuted"
                    self.mic_muted = False
                    return "clicked_unmute"
            if "__hermesMeetPlayWav" in js:
                self.playing_sources += 1
                return {"ok": True, "durationSec": 1.4, "scheduledSec": 1.5, "sendersReady": 1}
            if "__hermesMeetStopPlayback" in js:
                n = self.playing_sources
                self.playing_sources = 0
                self.stop_calls += 1
                return n
            if "__hermesMeetIsSpeaking" in js:
                return self.playing_sources > 0
            return None

    page = _CallPage()
    assert dlg.on_human_segment("Алексей", "Привет, как меня слышно?", speech_end_ts=time.time() - 0.12, stt_latency_ms=95) is True
    time.sleep(0.03)
    dlg.tick(page, remote_speaking=False)

    # Wait for streaming pipeline to enqueue chunks and drain first sentence to WebAudio mic
    deadline = time.time() + 3.0
    while state.get("utterancesSpoken") == 0 and time.time() < deadline:
        dlg.tick(page, remote_speaking=False)
        time.sleep(0.02)

    assert state.get("utterancesSpoken") == 1
    assert page.mic_muted is False
    assert state.get("lastSpeechEndToFirstAudioMs") is not None
    assert state.get("lastSttLatencyMs") == 95
    assert len(synth_calls) == 2  # sentence 2 prefetched while sentence 1 is playing!

    # Wait past 50ms echo grace
    time.sleep(0.07)

    # (a) Short transient noise (<220ms or single tick) MUST NOT interrupt bot speech
    dlg.tick(page, remote_speaking=True, remote_voiced_ms=130.0)
    dlg.tick(page, remote_speaking=True, remote_voiced_ms=150.0)
    assert page.stop_calls == 0
    assert page.mic_muted is False

    # (b) Acoustic speakerphone echo of bot's own spoken phrase MUST be suppressed
    assert is_echo_of_spoken("Первая фраза готова", ["Первая фраза готова."]) is True
    assert dlg.on_human_segment("Алексей", "Первая фраза готова") is False
    assert page.stop_calls == 0

    # (c) Sustained real human speech (>=220ms across 2 ticks) triggers INSTANT barge-in!
    dlg.tick(page, remote_speaking=True, remote_voiced_ms=320.0)
    assert page.stop_calls == 0  # 1st tick arms streak
    dlg.tick(page, remote_speaking=True, remote_voiced_ms=448.0)
    assert page.stop_calls == 1
    assert page.mic_muted is True
    assert state.get("micState") == "muted"
    assert state.get("lastBargeInStopLatencyMs") is not None
    # Sentence 2 was cancelled before playing, so history only contains sentence 1!
    assert list(responder._history)[-1]["content"] == "Первая фраза готова."

    # (d) Hot toggle via dialogue_config.json
    (tmp_path / "dialogue_config.json").write_text(
        json.dumps({"enabled": False, "updatedAt": time.time()}),
        encoding="utf-8",
    )
    dlg.reload_config_if_changed(page, force=True)
    assert dlg.enabled is False
    assert state.get("autoReply") is False


def test_handle_meet_dialogue_tool_validation_and_dispatch(monkeypatch):
    bad = json.loads(tools.handle_meet_dialogue({}))
    assert bad["success"] is False

    monkeypatch.setattr(
        pm,
        "set_dialogue",
        lambda **kw: {"ok": True, "autoReply": kw["enabled"], "voice": kw.get("voice") or "ru_m5"},
    )
    ok = json.loads(tools.handle_meet_dialogue({"enabled": True, "voice": "ru_m5"}))
    assert ok["success"] is True
    assert ok["autoReply"] is True
