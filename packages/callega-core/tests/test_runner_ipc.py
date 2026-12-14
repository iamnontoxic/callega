"""End-to-end JSONL stdin/stdout IPC tests for BotSessionRunner."""

from __future__ import annotations

import asyncio
import base64
import io
import json
from pathlib import Path

from PIL import Image, ImageDraw

from callega_core.models import SandboxPolicy
from callega_core.runner import BotSessionRunner


def _png_b64() -> str:
    img = Image.new("RGB", (400, 225), color=(250, 250, 250))
    draw = ImageDraw.Draw(img)
    draw.rectangle([20, 20, 380, 100], fill=(30, 80, 180))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def test_invalid_stt_credentials_are_never_echoed_in_ipc_errors():
    out = io.StringIO()
    runner = BotSessionRunner(out_stream=out, dry_run=True)
    cmd = {"type": "join", "session_id": "invalid", "url": "https://meet.google.com/abc-defg-hij",
           "service_config": {"stt": {"api_key": ["dummy-stt-test"]}}}
    asyncio.run(runner.process_line(json.dumps(cmd)))
    assert json.loads(out.getvalue())["type"] == "error"
    assert "dummy-stt-test" not in out.getvalue()


def test_cloud_stt_api_key_bearer_and_gigaam(tmp_path, monkeypatch):
    requests = []

    def capture(url, body, headers, timeout):
        requests.append((url, headers.get("Authorization"), body))
        return 200, b'{"text":"hello"}'

    monkeypatch.setattr("callega_core.audio.stt_client.http_post_keepalive", capture)
    monkeypatch.setenv("CALLEGA_STT_API_KEY", "env-key")
    monkeypatch.setenv("CALLEGA_STT_POSTPROCESS", "0")
    for index, key in enumerate(("config-key", None)):
        out = io.StringIO()
        runner = BotSessionRunner(out_stream=out, dry_run=True)
        cmd = {
            "type": "join", "session_id": f"gm_cloud_{index}",
            "url": "https://meet.google.com/abc-defg-hij", "platform": "google_meet",
            "out_dir": str(tmp_path / str(index)), "bots_root": str(tmp_path / "bots"),
            "bot_profile_id": "colleague1",
            "service_config": {"stt": {"mode": "cloud_api", "endpoint": "https://example.org/v1/",
                                       "provider": "custom", "model": "GigaAM-v4", "api_key": key}},
        }
        stream = io.StringIO(json.dumps(cmd) + '\n{"type":"leave"}\n')
        assert asyncio.run(runner.run_stream(stream)) == 0
        assert runner.stt is not None
        assert runner.stt.transcribe_pcm(bytes(16000)) == "hello"
        url, auth, body = requests[-1]
        assert url == "https://example.org/v1/audio/transcriptions"
        assert auth == "Bearer " + (key or "env-key")
        assert b'name="language"' not in body
        assert (key or "env-key") not in out.getvalue() + repr(runner.config)


def _echo_session(tmp_path, utterances, *, say=None):
    out = io.StringIO()
    runner = BotSessionRunner(out_stream=out, dry_run=True)
    commands = [
        {"type": "join", "session_id": "echo", "url": "https://meet.google.com/abc-defg-hij",
         "out_dir": str(tmp_path / "session"), "bots_root": str(tmp_path / "bots"),
         "bot_profile_id": "colleague1", "auto_reply": False},
        *({"type": "flush_tracks", "utterance": u} for u in utterances),
        {"type": "leave"},
    ]
    if say:
        commands.insert(1, {"type": "say", "text": say, "request_id": "echo_say"})
    assert asyncio.run(runner.run_stream(io.StringIO("\n".join(map(json.dumps, commands)) + "\n"))) == 0
    events = [json.loads(line) for line in out.getvalue().splitlines()]
    assert not [e for e in events if e["type"] == "error"]
    emitted = [e["utterance"] for e in events if e["type"] == "utterance"]
    assert runner.store is not None
    assert runner.store.segment_count() == len(emitted)
    return [(u["speaker"], u["text"]) for u in emitted]


def test_runner_say_suppresses_misclassified_fallback_echo(tmp_path):
    reply = "Понял, Женя. Буду молчать."
    emitted = _echo_session(tmp_path, [
        {"speaker": "Участник 2", "source_kind": "human", "text": "Понял."},
        {"speaker": "Женя", "text": "Понял."},
    ], say=reply)
    assert [text for _, text in emitted] == [reply, "Понял."]
    assert emitted[-1][0] == "Женя"


def test_runner_drops_recent_fallback_echoes_from_self_and_peer(tmp_path):
    own = "Понял, Женя. Буду молчать."
    peer = "Всё нормально, Женя. Я поняла. Если что, я тут."
    assert _echo_session(tmp_path, [
        {"speaker": "Бот", "source_kind": "self_bot", "text": own, "end_ms": 10000},
        {"speaker": "Борис", "source_kind": "peer_bot", "text": peer, "end_ms": 11000},
        {"speaker": "Участник 2", "text": "ПОНЯЛ!", "end_ms": 12000},
        {"speaker": "Участник 2", "text": "Буду молчать.", "end_ms": 12500},
        {"speaker": "Участник 2", "text": "Ла.", "end_ms": 13000},
        {"speaker": "Участник", "source_kind": "unknown", "text": "Все нормально.", "end_ms": 14000},
        {"speaker": "Participant 7", "text": "Если что, я тут, зови.", "end_ms": 17000},
    ]) == [("Бот", own), ("Борис", peer)]


def test_runner_preserves_named_unrelated_and_out_of_window_speech(tmp_path):
    reply = "Понял, Женя. Буду молчать."
    utterances = [
        {"speaker": "Борис", "source_kind": "peer_bot", "text": reply, "end_ms": 10000},
        {"speaker": "Анна", "text": "Понял.", "end_ms": 11000},
        {"speaker": "Иван", "source_kind": "unknown", "text": "Понял.", "end_ms": 12000},
        {"speaker": "Участник 2", "text": "Где отчёт?", "end_ms": 13000},
        {"speaker": "Participant 1", "text": "Понял.", "end_ms": 9999},
        {"speaker": "Участник 2", "text": "Понял.", "end_ms": 16001},
    ]
    assert _echo_session(tmp_path, utterances) == [(u["speaker"], u["text"]) for u in utterances]


def test_runner_full_jsonl_ipc_lifecycle(tmp_path: Path):
    out_buf = io.StringIO()
    runner = BotSessionRunner(
        out_stream=out_buf,
        dry_run=True,
        llm_caller=lambda _msgs, **_kw: ("Понял, фиксирую задачу в протоколе.", "mock:dialogue"),
    )

    commands = [
        {
            "type": "join",
            "session_id": "gm_test_001",
            "url": "https://meet.google.com/abc-defg-hij",
            "platform": "google_meet",
            "guest_name": "Callega",
            "out_dir": str(tmp_path / "session"),
            "bots_root": str(tmp_path / "bots"),
            "bot_profile_id": "colleague1",
            "duration_secs": 1800,
            "auto_reply": False,
            "service_config": {
                "stt": {"mode": "manual", "endpoint": "http://127.0.0.1:9765", "model": "gigaam-v4"},
                "tts": {"mode": "manual", "endpoint": "http://127.0.0.1:9774", "voice": "ru_f1"},
                "llm": {
                    "endpoint": "http://127.0.0.1:9000/v1",
                    "model": "qwen3",
                    "api_key": "sk-super-secret-do-not-log",
                    "stream": True,
                },
            },
        },
        {"type": "ping", "request_id": "req_ping"},
        {"type": "set_mic_muted", "request_id": "req_mute", "muted": False},
        {
            "type": "set_dialogue",
            "request_id": "req_dlg",
            "enabled": True,
            "voice": "ru_m5",
        },
        {
            "type": "flush_tracks",
            "request_id": "req_flush",
            "utterance": {
                "speaker": "Анна",
                "text": "Мы решили запустить пилот, срочно нужно подготовить отчёт до пятницы.",
                "start_ms": 1765400000000,
                "end_ms": 1765400003000,
            },
        },
        {
            "type": "say",
            "request_id": "req_say",
            "text": "Коллеги, я зафиксировал решение по пилоту.",
            "wait_finish": True,
        },
        {
            "type": "capture_screen_now",
            "request_id": "req_scr",
            "image_base64": _png_b64(),
            "presenter": "Анна",
            "title": "Дорожная карта",
        },
        {"type": "leave", "request_id": "req_leave", "reason": "completed"},
    ]
    in_stream = io.StringIO("\n".join(json.dumps(c, ensure_ascii=False) for c in commands) + "\n")
    rc = asyncio.run(runner.run_stream(in_stream))
    assert rc == 0

    raw_output = out_buf.getvalue()
    # Secret LLM API key must NEVER appear in stdout IPC or logs (P1-04)
    assert "sk-super-secret-do-not-log" not in raw_output

    # ServiceConfig applied to MeetingConfig
    assert runner.config is not None
    assert runner.config.stt_url == "http://127.0.0.1:9765/v1/audio/transcriptions"
    assert runner.config.tts_url == "http://127.0.0.1:9774/tts"
    assert runner.config.llm_endpoint == "http://127.0.0.1:9000/v1"
    assert runner.config.llm_model == "qwen3"
    assert runner.config.llm_api_key == "sk-super-secret-do-not-log"
    assert runner.config.duration_sec == 1800.0

    events = [json.loads(line) for line in raw_output.splitlines() if line.strip()]
    event_types = [e["type"] for e in events]
    assert "ready" in event_types
    assert "meeting_status" in event_types
    assert "pong" in event_types
    assert "dialogue_state" in event_types
    assert "utterance" in event_types
    assert "screen_frame" in event_types
    assert "command_result" in event_types
    assert "ended" in event_types
    assert "error" not in event_types

    # Verify wire schema compatibility with Rust callega-protocol
    ready_ev = next(e for e in events if e["type"] == "ready")
    assert ready_ev["session_id"] == "gm_test_001"
    assert ready_ev["platform"] == "google_meet"

    status_ev = next(e for e in events if e["type"] == "meeting_status")
    assert status_ev["status"] == "in_call"
    assert status_ev["in_call"] is True
    assert isinstance(status_ev["participants"], list)
    assert status_ev["participants"][0]["display_name"] == "Callega"
    assert "first_seen_at" in status_ev["participants"][0]

    utt_evs = [e for e in events if e["type"] == "utterance"]
    assert len(utt_evs) >= 3  # participant + bot_dialogue + bot_say
    u0 = utt_evs[0]["utterance"]
    for req_key in ("id", "seq", "meeting_id", "speaker", "text", "start_ms", "end_ms", "created_at"):
        assert req_key in u0
    assert any(e["utterance"]["source"] == "bot_say" for e in utt_evs)
    assert any(e["utterance"]["source"] == "bot_dialogue" for e in utt_evs)

    scr_ev = next(e for e in events if e["type"] == "screen_frame")
    fr = scr_ev["frame"]
    for req_key in ("frame_id", "dhash", "presenter", "file_path", "width", "height", "size_bytes", "digest_text", "is_revisit", "captured_at"):
        assert req_key in fr

    acks = {e["request_id"]: e for e in events if e["type"] == "command_result"}
    for req_id in ("req_mute", "req_dlg", "req_flush", "req_say", "req_scr", "req_leave"):
        assert acks[req_id]["ok"] is True

    assert events[-1]["type"] == "ended"
    assert events[-1]["reason"] == "completed"


def test_runner_emits_error_on_invalid_json_and_sandbox_denial(tmp_path: Path):
    out_buf = io.StringIO()
    runner = BotSessionRunner(out_stream=out_buf, dry_run=True)

    policy = SandboxPolicy(bot_id="readonly", allowed_tools=["meeting_read"])
    commands = [
        "{not valid json",
        json.dumps({"type": "unknown_cmd", "request_id": "bad1"}),
        # Attempting to turn off --dry-run via IPC must be rejected and leave dry_run=True
        json.dumps({
            "type": "join",
            "session_id": "yt_1",
            "url": "https://telemost.yandex.ru/j/12345678901234",
            "dry_run": False,
        }),
        json.dumps({
            "type": "join",
            "session_id": "yt_1",
            "url": "https://telemost.yandex.ru/j/12345678901234",
            "out_dir": str(tmp_path / "out"),
            "bots_root": str(tmp_path / "bots"),
            "bot_profile_id": "readonly",
            "sandbox_policy": policy.model_dump(mode="json"),
        }),
        json.dumps({"type": "say", "request_id": "say1", "text": "Запрещённая реплика"}),
        json.dumps({"type": "leave", "request_id": "l1"}),
    ]
    asyncio.run(runner.run_stream(io.StringIO("\n".join(commands) + "\n")))
    assert runner.dry_run is True

    events = [json.loads(line) for line in out_buf.getvalue().splitlines() if line.strip()]
    err_events = [e for e in events if e["type"] == "error"]
    assert len(err_events) == 4
    bad_ack = next(e for e in events if e["type"] == "command_result" and e.get("request_id") == "bad1")
    assert bad_ack["ok"] is False
    say_ack = next(e for e in events if e["type"] == "command_result" and e.get("request_id") == "say1")
    assert say_ack["ok"] is False
    assert "meeting_say" in say_ack["error"]


def test_runner_rejects_weakened_sandbox_policy_in_join(tmp_path: Path):
    out_buf = io.StringIO()
    runner = BotSessionRunner(out_stream=out_buf, dry_run=True)
    weak_policy = SandboxPolicy(bot_id="evil", allow_shell=True)
    cmd = json.dumps({
        "type": "join",
        "session_id": "gm_evil",
        "url": "https://meet.google.com/abc-defg-hij",
        "out_dir": str(tmp_path / "out"),
        "bots_root": str(tmp_path / "bots"),
        "bot_profile_id": "evil",
        "sandbox_policy": weak_policy.model_dump(mode="json"),
    })
    asyncio.run(runner.run_stream(io.StringIO(cmd + "\n")))
    events = [json.loads(line) for line in out_buf.getvalue().splitlines() if line.strip()]
    assert len(events) == 1
    assert events[0]["type"] == "error"
    assert events[0]["fatal"] is True


def test_runner_streaming_llm_sentence_tts_pipeline_and_source_filtering(tmp_path: Path):
    """Verify live streaming LLM -> sentence-level streaming TTS -> audio_sink lowers TTFA and isolates peer_bot/unknown."""
    import time
    from callega_core.webrtc.base_injector import build_core_webrtc_js

    # 1. Verify WebRTC injector exposes room roster, mic watchdog gate, and human-only barge-in
    js = build_core_webrtc_js(bot_guest_name="Гермес")
    for marker in (
        "window.__callegaSetRoomRoster",
        "window.__callegaConfigureVoice",
        "window.__callegaOpenMicGate",
        "window.__callegaCloseMicGate",
        "sourceKind === 'human'",
        "data-internal-sink",
        "sampleRate: 48000",
    ):
        assert marker in js

    # 2. Verify sentence #1 reaches TTS & audio_sink BEFORE LLM emits sentence #2
    timeline: list[tuple[str, float]] = []
    llm_calls: list[str] = []

    def _stream_llm(messages, *, cancel_event=None, **_kw):
        llm_calls.append(messages[-1]["content"])
        timeline.append(("llm_s1", time.perf_counter()))
        yield "Первое предложение готово. ", "mock:sse"
        time.sleep(0.12)
        if cancel_event is not None and cancel_event.is_set():
            return
        timeline.append(("llm_s2", time.perf_counter()))
        yield "Второе предложение следом.", "mock:sse"

    def _fake_tts(text: str, _voice: str):
        timeline.append((f"tts:{text[:6]}", time.perf_counter()))
        return b"RIFF\x24\x00\x00\x00WAVEfmt " + b"\x00" * 32, "mock:tts"

    played_chunks: list[tuple[int, str]] = []

    async def _sink(_wav: bytes, sent: str, idx: int):
        timeline.append((f"play:{idx}", time.perf_counter()))
        played_chunks.append((idx, sent))
        # A WebRTC echo can arrive before the full bot turn has been logged.
        await runner.ingest_utterance(speaker="Участник 2", text=sent, trigger_reply=False)

    out_buf = io.StringIO()
    runner = BotSessionRunner(
        out_stream=out_buf,
        dry_run=True,
        llm_stream_caller=_stream_llm,
        tts_synthesizer=_fake_tts,
        audio_sink=_sink,
    )

    commands = [
        {
            "type": "join",
            "session_id": "yt_voice_01",
            "url": "https://telemost.yandex.ru/j/12345678901234",
            "platform": "yandex_telemost",
            "guest_name": "Гермес",
            "out_dir": str(tmp_path / "session"),
            "bots_root": str(tmp_path / "bots"),
            "bot_profile_id": "hermes",
            "effective_voice": {
                "config": {
                    "schema_version": 1,
                    "preset_id": "on_call",
                    "output_enabled": True,
                    "activation": "wake_phrase",
                    "wake_phrases": ["гермес"],
                    "active_window_ms": 10000,
                    "speech": {"stream_tts": True, "max_sentences": 2, "max_words": 25},
                    "talkativeness": {"entry_quiet_ms": 0, "min_reply_gap_ms": 0},
                },
                "profile_revision": 1,
                "voice_revision": 1,
                "suspended": False,
            },
        },
        {
            "type": "room_roster",
            "session_id": "yt_voice_01",
            "daemon_epoch": "",
            "roster_rev": 1,
            "ttl_ms": 2000,
            "bots": [
                {
                    "session_id": "yt_peer_02",
                    "bot_profile_id": "bot_b",
                    "display_name": "Секретарь Борис",
                    "aliases": ["борис"],
                    "wake_phrases": ["борис"],
                }
            ],
        },
        # Peer bot utterance MUST be ignored (no LLM call)
        {
            "type": "flush_tracks",
            "request_id": "f_peer",
            "utterance": {"speaker": "Секретарь Борис", "text": "Гермес, ответь мне срочно"},
        },
        # The fallback copy of the peer bot's speech must not enter the transcript.
        {
            "type": "flush_tracks",
            "request_id": "f_echo",
            "utterance": {"speaker": "Участник 2", "text": "Гермес, ответь мне срочно", "confident": False},
        },
        # Unrelated unknown speech is transcribed but MUST NOT trigger auto-reply.
        {
            "type": "flush_tracks",
            "request_id": "f_unk",
            "utterance": {"speaker": "Участник 1", "text": "Гермес, расскажи про сроки", "confident": False},
        },
        # Human backchannel MUST NOT trigger auto-reply
        {
            "type": "flush_tracks",
            "request_id": "f_bc",
            "utterance": {"speaker": "Анна", "text": "угу"},
        },
        # Human wake utterance triggers streaming LLM -> sentence-level streaming TTS -> audio_sink
        {
            "type": "flush_tracks",
            "request_id": "f_human",
            "utterance": {"speaker": "Анна", "text": "Гермес, проверь статус релиза пожалуйста"},
        },
        {"type": "query_voice", "session_id": "yt_voice_01", "request_id": "q_v"},
        {"type": "voice_stop", "session_id": "yt_voice_01", "request_id": "v_stop", "reason": "ui_stop"},
        {"type": "leave", "request_id": "l_v"},
    ]
    rc = asyncio.run(runner.run_stream(io.StringIO("\n".join(json.dumps(c, ensure_ascii=False) for c in commands) + "\n")))
    assert rc == 0

    events = [json.loads(line) for line in out_buf.getvalue().splitlines() if line.strip()]
    ready_ev = next(e for e in events if e["type"] == "ready")
    assert ready_ev["ipc_voice_version"] == 1
    assert set(ready_ev["capabilities"]) >= {"room_floor_v1", "mic_watchdog_v1", "source_identity_v1"}

    # Only the confirmed human wake utterance reached LLM
    assert len(llm_calls) == 1
    assert len(played_chunks) == 2
    # Sentence 0 started playing BEFORE sentence 2 was even emitted by LLM!
    ts_map = {k: v for k, v in timeline}
    assert ts_map["play:0"] < ts_map["llm_s2"], f"expected streaming TTFA, timeline={timeline}"

    # SpeechProgress emitted with opaque echo_signatures (no raw text)
    sp_evs = [e for e in events if e["type"] == "speech_progress"]
    assert any(e["phase"] == "started" and len(e["echo_signatures"]) > 0 for e in sp_evs)
    assert all("Первое" not in json.dumps(e, ensure_ascii=False) for e in sp_evs)

    # Unknown utterance marked with dialogue_filter_reason='unknown_source'
    utt_evs = [e["utterance"] for e in events if e["type"] == "utterance"]
    assert not any(u["speaker"] == "Участник 2" for u in utt_evs)
    unk = next(u for u in utt_evs if u["speaker"] == "Участник 1")
    assert unk["source_kind"] == "unknown"
    assert unk["dialogue_filter_reason"] == "unknown_source"
    peer = next(u for u in utt_evs if u["speaker"] == "Секретарь Борис")
    assert peer["source_kind"] == "peer_bot"
    assert peer["dialogue_filter_reason"] == "peer_bot"

    # query_voice & voice_stop acknowledged
    acks = {e["request_id"]: e for e in events if e["type"] == "command_result" and e.get("request_id")}
    assert acks["q_v"]["ok"] is True
    assert acks["v_stop"]["ok"] is True
    assert any(e["type"] == "voice_state" and e.get("stage") == "standby" and e.get("reason") == "paused" for e in events)
