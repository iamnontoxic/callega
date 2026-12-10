"""Unit & integration tests for the yandex-telemost Hermes plugin (Windows/cross-platform)."""

from __future__ import annotations

import http.server
import json
import math
import struct
import threading
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

import yandex_telemost_plugin as tm_init
from yandex_telemost_plugin import process_manager as pm
from yandex_telemost_plugin import stt_pipeline as stt
from yandex_telemost_plugin import telemost_bot as bot
from yandex_telemost_plugin import tools
from yandex_telemost_plugin.webrtc_injector import build_webrtc_init_script


def _make_tone_pcm(freq_hz: float = 440.0, duration_s: float = 0.5, sample_rate: int = 16000) -> bytes:
    n = int(sample_rate * duration_s)
    samples = [int(12000 * math.sin(2 * math.pi * freq_hz * i / sample_rate)) for i in range(n)]
    return struct.pack(f"<{n}h", *samples)


def test_telemost_url_validation_and_meeting_id():
    assert bot.is_safe_telemost_url("https://telemost.yandex.ru/j/12345678901234")
    assert bot.is_safe_telemost_url("https://telemost.360.yandex.ru/j/98765432109876?utm=1")
    assert bot.is_safe_telemost_url("https://telemost.yandex.com/j/AbCdEf_12345")
    assert bot.is_safe_telemost_url("https://telemost.yandex.by/12345678901234")
    assert not bot.is_safe_telemost_url("http://telemost.yandex.ru/j/1234567890")
    assert not bot.is_safe_telemost_url("https://evil.example.com/telemost.yandex.ru/j/123456")
    assert not bot.is_safe_telemost_url("javascript:alert(1)")
    assert bot.meeting_id_from_url("https://telemost.yandex.ru/j/55443322110099") == "tm-55443322110099"


def test_per_participant_wav_archive_creates_isolated_valid_wavs(tmp_path: Path):
    arch = stt.ParticipantAudioArchive(tmp_path / "participants", sample_rate=16000)
    pcm_a1 = _make_tone_pcm(300.0, 0.4)
    pcm_a2 = _make_tone_pcm(350.0, 0.6)
    pcm_b1 = _make_tone_pcm(500.0, 0.5)

    wav_a = arch.append_utterance("Евгений Горюнов", pcm_a1, pad_silence_ms=200)
    wav_b = arch.append_utterance("Алексей / QA", pcm_b1, pad_silence_ms=200)
    wav_a_again = arch.append_utterance("Евгений Горюнов", pcm_a2, pad_silence_ms=200)

    assert wav_a == wav_a_again
    assert wav_a != wav_b
    assert wav_a.name == "Евгений_Горюнов.wav"
    assert wav_b.name == "Алексей___QA.wav" or "QA.wav" in wav_b.name

    # Verify RIFF WAV integrity after multi-utterance append + header patching
    with wave.open(str(wav_a), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        assert wf.getframerate() == 16000
        expected_frames = int(16000 * 0.4) + int(16000 * 0.2) + int(16000 * 0.6)
        assert wf.getnframes() == expected_frames

    with wave.open(str(wav_b), "rb") as wf:
        assert wf.getnframes() == int(16000 * 0.5)

    summary = arch.summary()
    assert summary["Евгений Горюнов"]["audio_seconds"] == pytest.approx(1.2, abs=0.05)
    assert summary["Алексей / QA"]["audio_seconds"] == pytest.approx(0.5, abs=0.05)


def test_dialogue_transcript_coalescing_and_multi_speaker_formatting(tmp_path: Path):
    out_dir = tmp_path / "tm-111222333"
    store = stt.DialogueTranscriptStore(
        out_dir, meeting_id="tm-111222333", url="https://telemost.yandex.ru/j/111222333444"
    )
    base_ms = 1_765_400_000_000
    # Speaker A says two short adjacent phrases, Speaker B replies, Speaker A responds
    store.add_segment(stt.UtteranceSegment(
        seq=1, speaker="Евгений", text="Коллеги, всем привет.", start_ms=base_ms, end_ms=base_ms + 1800
    ))
    store.add_segment(stt.UtteranceSegment(
        seq=2, speaker="Евгений", text="Начинаем дейлик.", start_ms=base_ms + 2400, end_ms=base_ms + 4000
    ))
    store.add_segment(stt.UtteranceSegment(
        seq=3, speaker="Мария", text="Привет! У меня релиз готов.", start_ms=base_ms + 4500, end_ms=base_ms + 6800
    ))
    turns_count = store.add_segment(stt.UtteranceSegment(
        seq=4, speaker="Евгений", text="Отлично, катим на демо.", start_ms=base_ms + 7200, end_ms=base_ms + 9000
    ))

    assert turns_count == 3
    txt = (out_dir / "transcript.txt").read_text(encoding="utf-8").strip().splitlines()
    assert len(txt) == 3
    assert "Евгений: Коллеги, всем привет. Начинаем дейлик." in txt[0]
    assert "Мария: Привет! У меня релиз готов." in txt[1]
    assert "Евгений: Отлично, катим на демо." in txt[2]

    md = (out_dir / "transcript.md").read_text(encoding="utf-8")
    assert "# Транскрибация встречи — Яндекс Телемост" in md
    assert "**Евгений**: 2 реплик" in md
    assert "**Мария**: 1 реплик" in md


def test_stt_transcriber_local_openai_http_endpoint(tmp_path: Path):
    received: dict[str, bytes] = {}

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            received["body"] = self.rfile.read(length)
            received["ct"] = self.headers.get("Content-Type", "").encode()
            payload = json.dumps({"text": "  Проверка раздельной записи спикеров!  "}, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.handle_request, daemon=True)
    t.start()

    tr = stt.SttTranscriber(
        stt_url=f"http://127.0.0.1:{port}/v1/audio/transcriptions",
        stt_model="gigaam-v4",
        language="ru",
        postprocess_url="",
    )
    text = tr.transcribe_pcm(_make_tone_pcm(440.0, 0.5), sample_rate=16000, tmp_dir=tmp_path)
    srv.server_close()

    assert text == "Проверка раздельной записи спикеров!"
    assert tr.last_backend == "http:gigaam-v4"
    assert b"gigaam-v4" in received["body"]
    assert b'name="language"' not in received["body"]
    assert b"RIFF" in received["body"]


def test_stt_russian_postprocessor_punctuation(tmp_path: Path):
    class _PostHandler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            out = json.dumps({"text": body["text"].capitalize() + "."}, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)

        def log_message(self, *args):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _PostHandler)
    port = srv.server_address[1]
    threading.Thread(target=srv.handle_request, daemon=True).start()
    polished = stt._postprocess_text("привет коллеги", f"http://127.0.0.1:{port}/postprocess", lang="ru")
    srv.server_close()
    assert polished == "Привет коллеги."


def test_webrtc_init_script_embeds_guest_name_and_hooks():
    js = build_webrtc_init_script("Hermes NoteBot")
    assert "Hermes NoteBot" in js
    assert "WrappedRTCPeerConnection" in js
    assert "__hermesTelemostDrain" in js
    assert "__hermesTelemostFlushAll" in js
    assert "getSynchronizationSources" in js
    assert "_hermesInternalSink" in js
    assert "data-hermes-sink" in js
    # Early registration must precede sinkAudio.srcObject assignment to prevent re-entrancy
    assert js.index("state.capturedTracks.set(track.id, rec)") < js.index("sinkAudio.srcObject = dedicatedStream")


def test_plugin_registration_and_tools_handlers(tmp_path: Path):
    ctx = MagicMock()
    with patch("platform.system", return_value="Windows"):
        tm_init.register(ctx)
    registered_tools = [c.kwargs["name"] for c in ctx.register_tool.call_args_list]
    assert set(registered_tools) == {
        "telemost_join", "telemost_leave", "telemost_status", "telemost_transcript"
    }
    ctx.register_hook.assert_called_once()
    assert ctx.register_hook.call_args.args[0] == "on_session_finalize"

    # Simulate an active meeting transcript directory and read via tools
    out_dir = tmp_path / "tm-777"
    out_dir.mkdir()
    (out_dir / "transcript.txt").write_text(
        "[12:00:01] Анна: Первая реплика\n[12:00:05] Борис: Вторая реплика\n",
        encoding="utf-8",
    )
    pm._write_active({
        "pid": 999999,
        "meeting_id": "tm-777",
        "out_dir": str(out_dir),
        "url": "https://telemost.yandex.ru/j/7777777777",
        "started_at": 100.0,
    })
    raw = tools.handle_telemost_transcript({"speaker": "Борис"})
    parsed = json.loads(raw)
    assert parsed["success"] is True
    assert parsed["lines"] == ["[12:00:05] Борис: Вторая реплика"]


def test_windows_process_manager_stop_signal_file(tmp_path: Path):
    out_dir = tmp_path / "tm-stop"
    out_dir.mkdir()
    pm._write_active({
        "pid": 12345,
        "meeting_id": "tm-stop",
        "out_dir": str(out_dir),
        "url": "https://telemost.yandex.ru/j/123456789012",
        "started_at": 1.0,
    })
    seen_signal_content: list[str] = []

    def _fake_pid_recorded(pid: int, rec: dict) -> bool:
        sf = out_dir / "stop.signal"
        if not seen_signal_content and sf.is_file():
            seen_signal_content.append(sf.read_text(encoding="utf-8"))
            return False  # Bot observed stop.signal and exited cleanly
        return len(seen_signal_content) == 0

    with patch.object(pm, "_pid_is_recorded_bot", side_effect=_fake_pid_recorded):
        res = pm.stop(reason="agent leave")
    assert res["ok"] is True
    assert seen_signal_content == ["agent leave"]
    assert pm._read_active() is None
