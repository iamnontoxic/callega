"""Unit tests for WAV archive, GigaAM-v4 no-language STT, postprocess :8767, TeraTTS/Silero/Qwen3 TTS, and TranscriptStore."""

from __future__ import annotations

import http.server
import json
import math
import struct
import threading
import wave
from pathlib import Path

import pytest

from callega_core.audio import (
    ParticipantAudioArchive,
    SttTranscriber,
    TranscriptStore,
    TtsClient,
    UtteranceSegment,
    build_stt_multipart_body,
    pcm_to_wav_bytes,
    sanitize_speaker_filename,
    synthesize_speech_wav,
    warmup_tts,
)


def _tone_pcm(freq: float = 440.0, duration_s: float = 0.4, sr: int = 16000) -> bytes:
    n = int(sr * duration_s)
    samples = [int(10000 * math.sin(2 * math.pi * freq * i / sr)) for i in range(n)]
    return struct.pack(f"<{n}h", *samples)


def _start_server(handler_cls):
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, srv.server_address[1]


def test_participant_wav_archive_per_speaker_integrity(tmp_path: Path):
    arch = ParticipantAudioArchive(tmp_path / "participants", sample_rate=16000)
    p1 = arch.append_utterance("Анна / PM", _tone_pcm(300.0, 0.3), pad_silence_ms=200)
    p2 = arch.append_utterance("Иван", _tone_pcm(500.0, 0.5), pad_silence_ms=200)
    p1_again = arch.append_utterance("Анна / PM", _tone_pcm(320.0, 0.4), pad_silence_ms=200)

    assert p1 == p1_again
    assert p1 != p2
    assert sanitize_speaker_filename("Анна / PM") == "Анна___PM"

    with wave.open(str(p1), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        assert wf.getframerate() == 16000
        expected = int(16000 * 0.3) + int(16000 * 0.2) + int(16000 * 0.4)
        assert wf.getnframes() == expected

    summary = arch.summary()
    assert summary["Анна / PM"]["audio_seconds"] == pytest.approx(0.9, abs=0.05)
    assert summary["Иван"]["audio_seconds"] == pytest.approx(0.5, abs=0.05)


def test_gigaam_v4_multipart_omits_language_while_whisper_keeps_it():
    wav = pcm_to_wav_bytes(_tone_pcm(440.0, 0.25))

    body_giga, _ = build_stt_multipart_body(wav, model="gigaam-v4", language="ru")
    assert b'name="model"' in body_giga
    assert b"gigaam-v4" in body_giga
    assert b'name="language"' not in body_giga

    body_whisper, _ = build_stt_multipart_body(wav, model="whisper-1", language="ru")
    assert b'name="language"' in body_whisper
    assert b"\r\n\r\nru\r\n" in body_whisper


def test_stt_client_gigaam_no_language_and_postprocess_http():
    captured: list[dict] = []

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length)
            captured.append({"path": self.path, "body": body, "auth": self.headers.get("Authorization")})
            if self.path.endswith("/transcriptions"):
                if b'name="language"' in body:
                    self.send_response(400)
                    self.end_headers()
                    self.wfile.write(b"GigaAM rejects language field")
                    return
                resp = json.dumps({"text": "привет коллеги начинаем созвон"}, ensure_ascii=False).encode()
            elif self.path.endswith("/postprocess"):
                resp = json.dumps({"text": "Привет, коллеги! Начинаем созвон."}, ensure_ascii=False).encode()
            else:
                resp = b"{}"
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(resp)))
            self.end_headers()
            self.wfile.write(resp)

        def log_message(self, *_args):
            pass

    srv, port = _start_server(_Handler)
    try:
        stt = SttTranscriber(
            stt_url=f"http://127.0.0.1:{port}/v1/audio/transcriptions",
            stt_model="gigaam-v4",
            language="ru",
            postprocess_url=f"http://127.0.0.1:{port}/postprocess",
            api_key="manual-key-123",
        )
        text = stt.transcribe_pcm(_tone_pcm(440.0, 0.3))
        assert text == "Привет, коллеги! Начинаем созвон."
        assert stt.last_backend == "http:gigaam-v4"
        assert captured[0]["auth"] == "Bearer manual-key-123"
        assert b'name="language"' not in captured[0]["body"]
    finally:
        srv.shutdown()


def test_tts_client_teratts_warmup_silero_and_qwen3_normalizes_only_in_tts_branch():
    seen_requests: list[tuple[str, dict]] = []
    sample_wav = pcm_to_wav_bytes(_tone_pcm(440.0, 0.25, sr=24000), sample_rate=24000)

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            data = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            seen_requests.append((self.path, data))
            if self.path.endswith("/warmup"):
                resp = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)
                return
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(sample_wav)))
            self.end_headers()
            self.wfile.write(sample_wav)

        def log_message(self, *_args):
            pass

    srv, port = _start_server(_Handler)
    try:
        tera_url = f"http://127.0.0.1:{port}/teratts/tts"
        assert warmup_tts(tera_url) is True
        assert seen_requests[-1][0] == "/teratts/warmup"

        orig_text = "В 14:30 релиз API v2.1 готов на 100%."
        client = TtsClient(tts_url=tera_url, voice="ru_m5")
        wav, backend = client.synthesize(orig_text)
        assert wav[:4] == b"RIFF"
        assert backend == "teratts:ru_m5"
        # Original text untouched; TTS payload normalized
        assert orig_text == "В 14:30 релиз API v2.1 готов на 100%."
        sent_text = seen_requests[-1][1]["text"]
        assert "четырнадцать тридцать" in sent_text
        assert "эй-пи-ай" in sent_text
        assert "сто процентов" in sent_text

        # Silero explicit endpoint
        wav_s, backend_s = synthesize_speech_wav(
            "Тест Silero",
            tts_url=f"http://127.0.0.1:{port}/silero/tts",
            voice="aidar",
        )
        assert wav_s[:4] == b"RIFF"
        assert backend_s == "silero:aidar"

        # Qwen3-TTS explicit endpoint
        wav_q, backend_q = synthesize_speech_wav(
            "Тест Qwen3",
            tts_url=f"http://127.0.0.1:{port}/qwen3/tts",
            voice="serena",
        )
        assert wav_q[:4] == b"RIFF"
        assert backend_q == "qwen3:serena"
    finally:
        srv.shutdown()


def test_transcript_store_writes_all_formats(tmp_path: Path):
    store = TranscriptStore(
        tmp_path,
        meeting_id="gm-abc-defg-hij",
        url="https://meet.google.com/abc-defg-hij",
        platform_label="Google Meet",
    )
    base = 1_765_400_000_000
    store.add_segment(UtteranceSegment(1, "Анна", "Всем привет.", base, base + 1200))
    store.add_segment(UtteranceSegment(2, "Анна", "Начинаем.", base + 1500, base + 2500))
    turns = store.add_segment(UtteranceSegment(3, "Олег", "Да, поехали!", base + 3000, base + 4200))

    assert turns == 2
    txt = (tmp_path / "transcript.txt").read_text(encoding="utf-8").splitlines()
    assert len(txt) == 2
    assert "Анна: Всем привет. Начинаем." in txt[0]
    assert "Олег: Да, поехали!" in txt[1]
    md = (tmp_path / "transcript.md").read_text(encoding="utf-8")
    assert "# Транскрибация встречи — Google Meet" in md
    assert len((tmp_path / "segments.jsonl").read_text(encoding="utf-8").splitlines()) == 3
