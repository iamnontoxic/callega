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

        def log_message(self, format, *args):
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

        def log_message(self, format, *args):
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
        "telemost_join", "telemost_leave", "telemost_say",
        "telemost_dialogue", "telemost_screens", "telemost_status", "telemost_transcript",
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


def test_join_button_regex_excludes_bare_login_and_matches_conference_join():
    # Bare 'Войти' in Yandex 360 global header / login card must NEVER match
    assert not bot._JOIN_BTN_RE.search("Войти")
    assert not bot._JOIN_BTN_RE.search("Войти в аккаунт")
    assert not bot._JOIN_BTN_RE.search("Войти с Яндекс ID")
    # Explicit conference join labels must match
    assert bot._JOIN_BTN_RE.search("Подключиться")
    assert bot._JOIN_BTN_RE.search("Подключиться к встрече")
    assert bot._JOIN_BTN_RE.search("Войти на встречу")
    assert bot._JOIN_BTN_RE.search("Присоединиться")
    assert bot._JOIN_BTN_RE.search("Присоединиться к встрече")
    assert bot._JOIN_BTN_RE.search("Join meeting")


def test_multiframe_candidate_selection_and_drain_aggregation(tmp_path: Path):
    import base64
    import queue

    pcm = _make_tone_pcm(440.0, 0.3)
    b64 = base64.b64encode(pcm).decode("ascii")
    flushed_frames: list[str] = []

    def _make_frame(url: str, *, is_wrapper: bool = False, in_call: bool = False, leave_id: str | None = None, drain_payload=None):
        fr = MagicMock()
        fr.url = url
        fr.is_detached.return_value = False

        def _eval(script: str):
            if script == bot._WRAPPER_SHELL_PROBE_JS:
                return is_wrapper
            if script == bot._ADMISSION_PROBE_JS:
                return in_call
            if script == bot._LEAVE_CLICK_JS:
                return leave_id
            if "__hermesTelemostFlushAll" in script:
                flushed_frames.append(url)
                return 1
            if "__hermesTelemostDrain" in script:
                return drain_payload
            return None

        fr.evaluate.side_effect = _eval
        return fr

    wrapper_fr = _make_frame(
        "https://telemost.yandex.ru/j/26989886971400",
        is_wrapper=True,
        in_call=False,
        leave_id=None,
        drain_payload={"utterances": [], "activeTracks": 0, "participants": []},
    )
    metric_fr = _make_frame(
        "https://mc.yandex.ru/watch/3",
        is_wrapper=False,
        in_call=False,
        drain_payload=None,
    )
    call_fr = _make_frame(
        "https://telemost.yandex.ru/private-join/26989886971400?preview_theme=light",
        is_wrapper=False,
        in_call=True,
        leave_id="end-call-alt-button",
        drain_payload={
            "utterances": [{
                "seq": 1,
                "speaker": "Гость",
                "trackId": "4efbb4b3",
                "startMs": 1000,
                "endMs": 1800,
                "sampleRate": 16000,
                "pcmBase64": b64,
            }],
            "activeTracks": 2,
            "participants": ["Гость"],
        },
    )

    page = MagicMock()
    page.main_frame = wrapper_fr
    # Before /private-join/ mounts, neither Yandex 360 wrapper nor analytics child iframe is treated as call frame
    page.frames = [wrapper_fr, metric_fr]
    assert bot._candidate_call_frames(page) == []
    assert bot._probe_in_call(page) is None

    # Once /private-join/ iframe mounts, it is selected exclusively for admission, leave, and audio draining
    page.frames = [wrapper_fr, metric_fr, call_fr]
    assert bot._candidate_call_frames(page) == [call_fr]
    assert bot._probe_in_call(page) is call_fr
    assert bot._click_leave(page) == "end-call-alt-button"

    state = bot.BotState(tmp_path / "tm-multi", "tm-26989886971400", wrapper_fr.url)
    utt_q: queue.Queue = queue.Queue()
    bot._drain_page_utterances(page, utt_q, state, flush_first=True)

    assert call_fr.url in flushed_frames
    assert state.get("activeTracks") == 2
    assert state.get("participants") == ["Гость"]
    assert utt_q.qsize() == 1
    job = utt_q.get_nowait()
    assert job["speaker"] == "Гость"
    assert job["pcm_bytes"] == pcm


def test_unbuffered_bot_launch_and_goloom_webrtc_hooks():
    assert "-u" in pm._bot_argv()
    js = build_webrtc_init_script("Hermes Agent")
    assert "tr.direction === 'sendonly'" in js
    assert "GoloomParticipantsRenderer" in js
    assert "obj.meta.name" in js
    assert "remotePeers.size === 1" in js


def test_playwright_wrapper_shell_and_private_join_iframe_flow(tmp_path: Path):
    from playwright.sync_api import sync_playwright

    wrapper_clicks = {"login": 0, "wrapper_hangup": 0, "continue": 0}
    iframe_events = {"mic_clicks": 0, "cam_clicks": 0, "join_clicks": 0, "leave_clicks": 0}

    iframe_html = """<!doctype html><html><body>
      <div data-testid="call-content">
        <div id="prejoin" data-testid="join-call-screen">
          <div>Ваше имя на встрече</div>
          <input type="text" data-testid="orb-textinput-input" value="Гость" />
          <button data-testid="turn-off-mic-button" aria-label="Выключить микрофон"
                  onclick="window.__onMic(this)"></button>
          <button data-testid="turn-off-camera-button" aria-label="Выключить камеру"
                  onclick="window.__onCam(this)"></button>
          <button data-testid="enter-conference-button" onclick="window.__onJoin()">Подключиться</button>
        </div>
        <div id="incall" style="display:none">
          <div class="GoloomParticipantsRenderer">
            <div class="item selfView_123">Hermes Bot</div>
            <div class="item">Гость</div>
          </div>
          <button data-testid="participants-button" aria-label="Участники">Участники 2</button>
          <button data-testid="end-call-alt-button" aria-label="Выйти из встречи"
                  onclick="window.__onLeave()"></button>
        </div>
      </div>
      <script>
        window.__onMic = (btn) => {
          window.__notify('mic');
          btn.setAttribute('aria-label', 'Включить микрофон');
        };
        window.__onCam = (btn) => {
          window.__notify('cam');
          btn.setAttribute('aria-label', 'Включить камеру');
        };
        window.__onJoin = () => {
          window.__notify('join');
          document.getElementById('prejoin').style.display = 'none';
          document.getElementById('incall').style.display = 'block';
        };
        window.__onLeave = () => {
          window.__notify('leave');
        };
      </script>
    </body></html>"""

    wrapper_html = """<!doctype html><html><body>
      <div data-testid="orb-global-bar">
        <button data-testid="orb-global-bar-login-button" aria-label="Войти"
                onclick="window.__notifyWrapper('login')"></button>
      </div>
      <div>
        <button data-testid="orb-button" aria-label="Завершить звонок"
                onclick="window.__notifyWrapper('wrapper_hangup')"></button>
        <button data-testid="orb-button" onclick="window.__notifyWrapper('login')">Войти</button>
      </div>
      <button id="cont-btn" onclick="window.__openIframe()">Продолжить в браузере</button>
      <div id="frame-slot"></div>
      <script>
        window.__openIframe = () => {
          window.__notifyWrapper('continue');
          document.getElementById('cont-btn').style.display = 'none';
          const ifr = document.createElement('iframe');
          ifr.src = 'https://telemost.yandex.ru/private-join/26989886971400?preview_theme=light';
          ifr.style.width = '800px';
          ifr.style.height = '600px';
          document.getElementById('frame-slot').appendChild(ifr);
        };
      </script>
    </body></html>"""

    launch_kw: dict = {"headless": True, "args": ["--disable-audio-output"]}
    chrom = bot.find_chromium_executable()
    if chrom:
        launch_kw["executable_path"] = chrom

    with sync_playwright() as pw:
        browser = pw.chromium.launch(**launch_kw)
        ctx = browser.new_context(viewport={"width": 1280, "height": 800})
        ctx.add_init_script(build_webrtc_init_script("Hermes Bot"))
        page = ctx.new_page()
        page.expose_function("__notifyWrapper", lambda k: wrapper_clicks.__setitem__(k, wrapper_clicks[k] + 1))
        page.expose_function("__notify", lambda k: iframe_events.__setitem__(f"{k}_clicks", iframe_events[f"{k}_clicks"] + 1))

        page.route(
            "https://telemost.yandex.ru/j/26989886971400",
            lambda route: route.fulfill(status=200, content_type="text/html; charset=utf-8", body=wrapper_html),
        )
        page.route(
            "https://telemost.yandex.ru/private-join/**",
            lambda route: route.fulfill(status=200, content_type="text/html; charset=utf-8", body=iframe_html),
        )

        page.goto("https://telemost.yandex.ru/j/26989886971400", wait_until="domcontentloaded")
        assert bot._probe_in_call(page) is None

        state = bot.BotState(tmp_path / "tm-pw", "tm-26989886971400", "https://telemost.yandex.ru/j/26989886971400")
        admitted = bot._join_telemost(page, "Hermes Bot", state, timeout=15.0)
        assert admitted is not None
        assert "/private-join/" in admitted.url
        assert state.get("inCall") is True
        # Must never click Yandex 360 login ('Войти') or wrapper shell 'Завершить звонок'
        assert wrapper_clicks["login"] == 0
        assert wrapper_clicks["wrapper_hangup"] == 0
        assert wrapper_clicks["continue"] == 1
        # Must mute mic & camera exactly once (and not toggle back on after admission)
        assert iframe_events["mic_clicks"] == 1
        assert iframe_events["cam_clicks"] == 1
        assert iframe_events["join_clicks"] == 1

        # Verify WebRTC drain scans GoloomParticipantsRenderer inside child iframe & ignores selfView
        import queue
        utt_q: queue.Queue = queue.Queue()
        bot._drain_page_utterances(page, utt_q, state, flush_first=True)
        assert state.get("participants") == ["Гость"]

        # Verify clean leave clicks end-call-alt-button inside /private-join/ iframe, not wrapper shell
        left_btn = bot._click_leave(page)
        assert left_btn == "end-call-alt-button"
        assert iframe_events["leave_clicks"] == 1
        assert wrapper_clicks["wrapper_hangup"] == 0
        browser.close()


def test_goloom_multi_speaker_csrc_vad_and_unmuted_attribution():
    from playwright.sync_api import sync_playwright

    launch_kw: dict = {
        "headless": True,
        "args": ["--autoplay-policy=no-user-gesture-required", "--disable-audio-output"],
    }
    chrom = bot.find_chromium_executable()
    if chrom:
        launch_kw["executable_path"] = chrom

    with sync_playwright() as pw:
        browser = pw.chromium.launch(**launch_kw)
        ctx = browser.new_context()
        ctx.add_init_script(build_webrtc_init_script("Hermes Agent"))
        page = ctx.new_page()
        page.set_content(
            "<!doctype html><html><body>"
            "<div class='GoloomParticipantsRenderer'>"
            "  <div class='item selfView_1'><span class='TextName_1'>Hermes Agent</span></div>"
            "  <div class='item'><div>Загружаем видео</div><span class='TextName_1'>Evgeny Goryunov</span>"
            "    <svg data-testid='micro-off-icon'></svg></div>"
            "  <div class='item'><span class='TextName_1'>пипипупу</span></div>"
            "</div></body></html>"
        )

        res = page.evaluate("""async () => {
          window.__hermesTelemostFeedSignaling({
            hello: { participantId: 'self-bot-id', participantMeta: { name: 'Hermes Agent' } }
          }, true);
          window.__hermesTelemostFeedSignaling({
            updateDescription: {
              description: [
                { id: 'self-bot-id', meta: { name: 'Hermes Agent', sendAudio: false }, sendAudio: false },
                { id: 'peer-evg', meta: { name: 'Evgeny Goryunov', sendAudio: false }, sendAudio: false },
                { id: 'peer-pipi', meta: { name: 'пипипупу', sendAudio: true }, sendAudio: true },
                { id: 'peer-diag', meta: { name: 'Hermes Diag', sendAudio: false }, sendAudio: false }
              ]
            }
          }, false);
          // Remove departed diagnostic guest
          window.__hermesTelemostFeedSignaling({
            removeDescription: { descriptionId: ['peer-diag'] }
          }, false);

          // Create synthetic pooled Goloom audio_AA track driven by WebAudio oscillator
          const ac = new AudioContext({ sampleRate: 16000 });
          await ac.resume();
          const dst = ac.createMediaStreamDestination();
          const osc = ac.createOscillator();
          const gain = ac.createGain();
          osc.frequency.value = 320;
          gain.gain.value = 0.25;
          osc.connect(gain);
          gain.connect(dst);
          osc.start();

          let currentCsrc = 3806725501;
          const pooledSsrc = 512551521;
          const fakeReceiver = {
            track: dst.stream.getAudioTracks()[0],
            getContributingSources: () => [{ source: currentCsrc, timestamp: Date.now(), audioLevel: 0.6 }],
            getSynchronizationSources: () => [{ source: pooledSsrc, timestamp: Date.now(), audioLevel: 0.6 }]
          };
          const fakeTransceiver = { mid: 'audio_AA', direction: 'recvonly', currentDirection: 'recvonly', receiver: fakeReceiver };
          // Register fake subscriber PC in injector by emitting track event on a real RTCPeerConnection
          const pc = new RTCPeerConnection();
          Object.defineProperty(pc, 'getTransceivers', { value: () => [fakeTransceiver] });
          window.__hermesTelemostDrain();

          // Phase 1: Only 'пипипупу' is unmuted (sendAudio: true) -> must bind CSRC 3806725501 -> 'пипипупу'
          await new Promise(r => setTimeout(r, 450));
          window.__hermesTelemostFlushAll();
          const d1 = window.__hermesTelemostDrain();

          // Phase 2: Evgeny unmutes too (both unmuted), and speaks on SAME pooled SSRC with new CSRC 2911223344
          window.__hermesTelemostFeedSignaling({
            upsertDescription: {
              description: [{ id: 'peer-evg', meta: { name: 'Evgeny Goryunov', sendAudio: true }, sendAudio: true }]
            }
          }, false);
          window.__hermesTelemostFeedSignaling({
            slotsConfig: {
              slots: [
                { selfView: {}, vad: false },
                { participant: { participantId: 'peer-evg' }, vad: true },
                { participant: { participantId: 'peer-pipi' }, vad: false }
              ]
            }
          }, false);
          currentCsrc = 2911223344;
          await new Promise(r => setTimeout(r, 450));
          window.__hermesTelemostFlushAll();
          const d2 = window.__hermesTelemostDrain();

          osc.stop();
          pc.close();
          await ac.close();
          return { d1, d2 };
        }""")
        browser.close()

    assert "Загружаем видео" not in res["d1"]["participants"]
    assert "Hermes Diag" not in res["d1"]["participants"]
    assert set(res["d1"]["participants"]) == {"Evgeny Goryunov", "пипипупу"}
    assert len(res["d1"]["utterances"]) >= 1
    assert res["d1"]["utterances"][0]["speaker"] == "пипипупу"
    assert len(res["d2"]["utterances"]) >= 1
    assert res["d2"]["utterances"][-1]["speaker"] == "Evgeny Goryunov"


def test_in_memory_wav_and_live_flush_handshake(tmp_path: Path):
    import time

    pcm = _make_tone_pcm(440.0, 0.35)
    wav_mem = stt.pcm_to_wav_bytes(pcm, sample_rate=16000)
    assert wav_mem[:4] == b"RIFF"
    assert wav_mem[8:12] == b"WAVE"
    assert len(wav_mem) == 44 + len(pcm)

    # Verify _request_live_flush writes flush.signal and returns promptly once bot updates flushAckAt
    out_dir = tmp_path / "tm-flush"
    out_dir.mkdir(parents=True)
    status_file = out_dir / "status.json"
    status_file.write_text(json.dumps({"inCall": True, "exited": False, "utterancesPending": 1}), encoding="utf-8")

    def _fake_bot_ack():
        sig = out_dir / "flush.signal"
        for _ in range(40):
            if sig.exists():
                sig.unlink(missing_ok=True)
                status_file.write_text(
                    json.dumps({"inCall": True, "exited": False, "utterancesPending": 0, "flushAckAt": time.time()}),
                    encoding="utf-8",
                )
                return
            time.sleep(0.01)

    t = threading.Thread(target=_fake_bot_ack, daemon=True)
    t.start()
    t0 = time.time()
    with patch.object(pm, "_pid_is_recorded_bot", return_value=True):
        pm._request_live_flush({"pid": 12345, "pid_create_ms": 1}, out_dir, timeout=1.5)
    elapsed = time.time() - t0
    assert elapsed < 0.6
    assert not (out_dir / "flush.signal").exists()


def test_synthesize_speech_wav_and_pm_say_handshake(tmp_path: Path):
    import time

    sample_wav = stt.pcm_to_wav_bytes(_make_tone_pcm(440.0, 0.5, sample_rate=24000), sample_rate=24000)
    captured_req = {}

    class _SileroMock(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            captured_req["body"] = json.loads(self.rfile.read(length).decode("utf-8"))
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(sample_wav)))
            self.end_headers()
            self.wfile.write(sample_wav)

        def log_message(self, format: str, *args) -> None:
            del format, args

    srv = http.server.HTTPServer(("127.0.0.1", 0), _SileroMock)
    port = srv.server_address[1]
    srv_th = threading.Thread(target=srv.serve_forever, daemon=True)
    srv_th.start()
    try:
        wav_out, backend = stt.synthesize_speech_wav(
            "Привет, коллеги!",
            tts_url=f"http://127.0.0.1:{port}/tts",
            voice="xenia",
        )
        assert wav_out == sample_wav
        assert backend == "silero:xenia"
        assert captured_req["body"]["speaker"] == "xenia"
        assert captured_req["body"]["sample_rate"] == 24000

        # TeraTTS v2 default voice ru_m5 + RUAccent russian_stress + warmup_tts
        captured_req.clear()
        wav_tera, backend_tera = stt.synthesize_speech_wav(
            "Привет, это TeraTTS v2!",
            tts_url=f"http://127.0.0.1:{port}/tts",
            voice="ru_m5",
        )
        assert wav_tera == sample_wav
        assert backend_tera == "teratts:ru_m5"
        assert captured_req["body"]["speaker"] == "ru_m5"
        assert captured_req["body"]["sample_rate"] == 24000
        assert captured_req["body"]["russian_stress"] is True
        assert stt.warmup_tts(f"http://127.0.0.1:{port}/tts", timeout=3.0) is True
    finally:
        srv.shutdown()

    # Verify pm.say() queues request JSON and resolves upon lastSayAckId
    out_dir = tmp_path / "tm-say"
    out_dir.mkdir(parents=True)
    status_file = out_dir / "status.json"
    status_file.write_text(
        json.dumps({"inCall": True, "exited": False, "lastSayAckId": 0, "micState": "muted"}),
        encoding="utf-8",
    )
    active_rec = {"pid": 23456, "pid_create_ms": 1, "meeting_id": "tm-say", "out_dir": str(out_dir)}

    def _fake_bot_speaker():
        say_q = out_dir / "say_queue"
        for _ in range(50):
            files = sorted(say_q.glob("*.json")) if say_q.is_dir() else []
            if files:
                payload = json.loads(files[0].read_text(encoding="utf-8"))
                files[0].unlink(missing_ok=True)
                status_file.write_text(
                    json.dumps({
                        "inCall": True,
                        "exited": False,
                        "lastSayAckId": payload["id"],
                        "lastSayDurationSec": 1.25,
                        "lastSayError": None,
                        "ttsBackend": "silero:aidar",
                        "micState": "speaking",
                        "utterancesSpoken": 1,
                    }),
                    encoding="utf-8",
                )
                return
            time.sleep(0.01)

    threading.Thread(target=_fake_bot_speaker, daemon=True).start()
    with patch.object(pm, "_read_active", return_value=active_rec), patch.object(
        pm, "_pid_is_recorded_bot", return_value=True
    ):
        res = json.loads(tools.handle_telemost_say({"text": "Всем привет в Телемосте!"}))
    assert res["success"] is True
    assert res["spoken"] == "Всем привет в Телемосте!"
    assert res["durationSec"] == 1.25
    assert res["ttsBackend"] == "silero:aidar"


def test_webaudio_virtual_mic_webrtc_loopback_in_chromium():
    import base64
    import time

    chrom = bot.find_chromium_executable()
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        pytest.skip("playwright not installed")
    if not chrom:
        pytest.skip("chromium binary not installed")

    wav_24k = stt.pcm_to_wav_bytes(_make_tone_pcm(440.0, 0.7, sample_rate=24000), sample_rate=24000)
    b64_wav = base64.b64encode(wav_24k).decode("ascii")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            headless=True,
            executable_path=chrom,
            args=[
                "--use-fake-ui-for-media-stream",
                "--use-fake-device-for-media-stream",
                "--autoplay-policy=no-user-gesture-required",
                "--disable-audio-output",
                "--disable-background-timer-throttling",
                "--disable-renderer-backgrounding",
                "--disable-backgrounding-occluded-windows",
            ],
        )
        try:
            ctx = browser.new_context(permissions=["microphone"])
            ctx.add_init_script(build_webrtc_init_script("Hermes Agent"))
            p_pub = ctx.new_page()
            p_sub = ctx.new_page()
            for pg in (p_pub, p_sub):
                pg.route(
                    "http://127.0.0.1:19999/**",
                    lambda r: r.fulfill(status=200, content_type="text/html", body="<html><body>tts-webrtc-loopback</body></html>"),
                )
            p_pub.goto("http://127.0.0.1:19999/pub", wait_until="domcontentloaded")
            p_sub.goto("http://127.0.0.1:19999/sub", wait_until="domcontentloaded")

            offer = p_pub.evaluate(
                """async () => {
                    window._pubCands = [];
                    const pc = new RTCPeerConnection();
                    window._pubPc = pc;
                    pc.onicecandidate = (e) => { if (e.candidate) window._pubCands.push(e.candidate.toJSON()); };
                    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                    window._pubStream = stream;
                    for (const t of stream.getAudioTracks()) pc.addTrack(t, stream);
                    const off = await pc.createOffer();
                    await pc.setLocalDescription(off);
                    await new Promise((r) => setTimeout(r, 150));
                    return { sdp: pc.localDescription, cands: window._pubCands };
                }"""
            )
            answer = p_sub.evaluate(
                """async (data) => {
                    window._subCands = [];
                    const pc = new RTCPeerConnection();
                    window._subPc = pc;
                    pc.onicecandidate = (e) => { if (e.candidate) window._subCands.push(e.candidate.toJSON()); };
                    pc.addEventListener('track', (ev) => {
                        ev.track._hermesSpeaker = 'ListenerCheck';
                    });
                    await pc.setRemoteDescription(data.sdp);
                    for (const c of data.cands) await pc.addIceCandidate(c);
                    const ans = await pc.createAnswer();
                    await pc.setLocalDescription(ans);
                    await new Promise((r) => setTimeout(r, 150));
                    return { sdp: pc.localDescription, cands: window._subCands };
                }""",
                offer,
            )
            p_pub.evaluate(
                """async (data) => {
                    await window._pubPc.setRemoteDescription(data.sdp);
                    for (const c of data.cands) await window._pubPc.addIceCandidate(c);
                }""",
                answer,
            )
            time.sleep(0.35)
            # Before speech: silent virtual mic must NOT emit Chrome's fake-mic beep
            pre_drain = p_sub.evaluate("window.__hermesTelemostDrain()")
            assert len(pre_drain["utterances"]) == 0

            play_info = p_pub.evaluate(
                "(b64) => window.__hermesTelemostPlayWavBase64(b64, { warmupSec: 0.05 })",
                b64_wav,
            )
            assert play_info["ok"] is True
            assert play_info["sendersReady"] >= 1
            time.sleep(1.35)
            p_sub.evaluate("window.__hermesTelemostFlushAll()")
            post_drain = p_sub.evaluate("window.__hermesTelemostDrain()")
            assert len(post_drain["utterances"]) >= 1
            assert post_drain["utterances"][0]["speaker"] == "ListenerCheck"
        finally:
            browser.close()


def test_normalize_for_tts_ru_and_clean_transcript_separation(tmp_path: Path):
    raw = (
        "Релиз MR 42 для STT и TTS с LLM API и VAD прошёл QA 11.12.2026 в 11:45: "
        "готовность 95%, бюджет 500 ₽ и $120, задержка 0 мс, замо\u0301к закрыт."
    )
    norm = stt.normalize_for_tts_ru(raw)
    assert "эм-эр" in norm
    assert "сорок два" in norm
    assert "эс-ти-ти" in norm
    assert "ти-ти-эс" in norm
    assert "эл-эл-эм" in norm
    assert "эй-пи-ай" in norm
    assert "вад" in norm
    assert "кью-эй" in norm
    assert "одиннадцатое декабря две тысячи двадцать шестого года" in norm
    assert "одиннадцать сорок пять" in norm
    assert "девяносто пять процентов" in norm
    assert "пятьсот рублей" in norm
    assert "сто двадцать долларов" in norm
    assert "ноль" in norm
    assert "зам+ок" in norm
    assert "\u0301" not in norm
    assert stt.int_to_words_ru(999_999) == "девятьсот девяносто девять тысяч девятьсот девяносто девять"

    # Verify TTS receives normalized Russian text while transcript.txt / segments.jsonl keep clean original text
    sample_wav = stt.pcm_to_wav_bytes(_make_tone_pcm(440.0, 0.25, sample_rate=24000), sample_rate=24000)
    tts_payloads: list[str] = []

    class _TeraMock(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            tts_payloads.append(body.get("text", ""))
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(sample_wav)))
            self.end_headers()
            self.wfile.write(sample_wav)

        def log_message(self, format, *args):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _TeraMock)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        out_dir = tmp_path / "tm-norm"
        cfg = SimpleNamespace(
            out_dir=out_dir,
            guest_name="Hermes Agent",
            tts_url=f"http://127.0.0.1:{port}/tts",
            tts_voice="ru_m5",
            auto_reply=True,
            dialogue_prompt="",
            dialogue_model="",
        )
        state = bot.BotState(out_dir, "tm-norm", "https://telemost.yandex.ru/j/12345678901234")
        store = stt.DialogueTranscriptStore(out_dir, meeting_id="tm-norm", url=state.get("url"))
        archive = stt.ParticipantAudioArchive(out_dir / "participants")
        import queue as _q
        import time as _time

        orig_reply = "Встреча QA по STT/TTS назначена на 11.12.2026 в 11:45, прогресс 95%, тариф 500 ₽."
        responder = bot.DialogueResponder(
            llm_stream_caller=lambda msgs, **kw: iter([(orig_reply, "mock:stream")])
        )
        ctrl = bot.LiveDialogueController(
            cfg=cfg,
            state=state,
            store=store,
            archive=archive,
            utt_queue=_q.Queue(),
            responder=responder,
            warmup_tts_fn=lambda _u: True,
            probe_stt_fn=lambda _s, _p: {"stt": True, "postprocess": True},
            coalesce_sec=0.05,
        )
        fake_page = MagicMock()
        fake_page.frames = []
        with patch.object(bot, "_set_mic_muted", return_value="already_unmuted"), patch.object(
            bot, "_play_wav_in_call_frame", return_value={"ok": True, "durationSec": 0.25, "scheduledSec": 0.3}
        ):
            ctrl.on_human_segment("Евгений", "Когда встреча?")
            _time.sleep(0.08)
            ctrl.tick(fake_page, remote_speaking=False)
            deadline = _time.time() + 2.5
            while _time.time() < deadline and state.get("utterancesSpoken") == 0:
                ctrl.tick(fake_page, remote_speaking=False)
                _time.sleep(0.03)
    finally:
        srv.shutdown()

    assert len(tts_payloads) == 1
    assert "одиннадцатое декабря" in tts_payloads[0]
    assert "одиннадцать сорок пять" in tts_payloads[0]
    assert "пятьсот рублей" in tts_payloads[0]
    assert "кью-эй" in tts_payloads[0]
    # Transcript & segments.jsonl MUST preserve exact original text untouched
    transcript_txt = (out_dir / "transcript.txt").read_text(encoding="utf-8")
    segments_raw = (out_dir / "segments.jsonl").read_text(encoding="utf-8")
    assert orig_reply in transcript_txt
    assert orig_reply in segments_raw
    assert "одиннадцать сорок пять" not in transcript_txt


def test_dialogue_engine_streaming_sentences_cancel_and_smart_coalescing():
    from yandex_telemost_plugin import dialogue_engine as de

    # Smart two-phase coalescing delay
    assert 0.25 <= de.compute_coalesce_delay("Привет, как слышно?") <= 0.35
    assert 0.25 <= de.compute_coalesce_delay("Готово.") <= 0.35
    assert 0.65 <= de.compute_coalesce_delay("Я хотел спросить,") <= 0.85
    assert 0.65 <= de.compute_coalesce_delay("Мы проверили стенд и") <= 0.85
    assert 0.65 <= de.compute_coalesce_delay("Думаю, что.") <= 0.85

    # Echo detection & standby/wake voice commands
    assert de.is_echo_of_spoken("Твои сообщения доходят чётко", ["Привет! Твои сообщения доходят чётко."])
    assert not de.is_echo_of_spoken("А какой статус у деплоя на прод?", ["Привет! Твои сообщения доходят чётко."])
    st_enter, canned = de.check_voice_standby_command("Гермес, помолчи пока", False)
    assert st_enter is True and canned
    st_stay, silent = de.check_voice_standby_command("Коллеги, обсуждаем смету", True)
    assert st_stay is True and silent == ""
    st_wake, _ = de.check_voice_standby_command("Гермес, подскажи по срокам", True)
    assert st_wake is False

    # Streaming token-by-token: Sentence 1 must yield BEFORE Sentence 2 finishes streaming, and cancel_event stops tail
    allow_second = threading.Event()
    cancel_ev = threading.Event()
    tail_requested = [False]

    def _mock_stream(messages, *, cancel_event=None, **_kw):
        for tok in ("<think>plan</think>Hermes Agent: ", "Первое предложение готово! ", "Начинаю"):
            yield tok, "codex:stream"
        allow_second.wait(timeout=2.0)
        if cancel_event is not None and cancel_event.is_set():
            return
        tail_requested[0] = True
        yield " второе предложение.", "codex:stream"

    resp = de.DialogueResponder(llm_stream_caller=_mock_stream)
    gen = resp.stream_reply_to_turns([("Евгений", "Проверка потока")], cancel_event=cancel_ev)
    first_sent, tag = next(gen)
    assert first_sent == "Первое предложение готово!"
    assert tag == "codex:stream"
    assert tail_requested[0] is False  # Sentence 1 yielded BEFORE Sentence 2 even streamed!

    # Cancel mid-stream (simulating barge-in) -> tail must be discarded
    cancel_ev.set()
    allow_second.set()
    rest = list(gen)
    assert rest == []

    # Fallback to sync llm_caller when streaming opener raises
    def _failing_stream(*_a, **_kw):
        raise RuntimeError("SSE unavailable")
        yield  # pragma: no cover

    resp_fb = de.DialogueResponder(
        llm_caller=lambda msgs, **_kw: ("Фоллбэк сработал штатно. Вторая фраза.", "main:fallback"),
        llm_stream_caller=_failing_stream,
    )
    fb_sents = list(resp_fb.stream_reply_to_turns([("Анна", "Алло?")]))
    assert [s for s, _ in fb_sents] == ["Фоллбэк сработал штатно.", "Вторая фраза."]
    assert resp_fb.last_backend == "main:fallback"


def test_live_dialogue_streaming_first_sentence_before_llm_finish_warmup_and_cli(tmp_path: Path):
    import argparse
    import queue as _q
    import time as _time
    from yandex_telemost_plugin import cli as tm_cli

    out_dir = tmp_path / "tm-stream-dlg"
    out_dir.mkdir(parents=True)
    # Pre-populate segments.jsonl to verify hot-enable context seeding
    (out_dir / "segments.jsonl").write_text(
        json.dumps({"speaker": "Евгений", "trackId": "trk1", "text": "Обсуждаем релиз 2.0"}) + "\n",
        encoding="utf-8",
    )
    cfg = SimpleNamespace(
        out_dir=out_dir,
        guest_name="Hermes Agent",
        stt_url="http://127.0.0.1:8765/v1/audio/transcriptions",
        tts_url="http://127.0.0.1:8774/tts",
        tts_voice="ru_m5",
        auto_reply=False,
        dialogue_prompt="",
        dialogue_model="",
    )
    state = bot.BotState(out_dir, "tm-stream-dlg", "https://telemost.yandex.ru/j/12345678901234")
    store = stt.DialogueTranscriptStore(out_dir, meeting_id="tm-stream-dlg", url=state.get("url"))
    archive = stt.ParticipantAudioArchive(out_dir / "participants")

    release_second_sentence = threading.Event()
    first_audio_played = threading.Event()
    warm_calls = {"tts": 0, "stt": 0, "llm": 0}

    def _streaming_llm(messages, *, cancel_event=None, **_kw):
        # Verify seeded segment is in history
        assert any("Обсуждаем релиз 2.0" in m.get("content", "") for m in messages)
        yield "Первая фраза уже озвучивается! ", "openai-codex:gpt-6.2-sol"
        yield "А вторая", "openai-codex:gpt-6.2-sol"
        # Block LLM completion until Sentence 1 has ALREADY played on micBus!
        assert release_second_sentence.wait(timeout=3.0), "Sentence 1 did not play before LLM finished!"
        yield " догоняет следом.", "openai-codex:gpt-6.2-sol"

    responder = bot.DialogueResponder(
        llm_caller=lambda *_a, **_kw: (warm_calls.__setitem__("llm", warm_calls["llm"] + 1) or ("готов", "openai-codex:gpt-6.2-sol")),
        llm_stream_caller=_streaming_llm,
    )
    sample_wav = stt.pcm_to_wav_bytes(_make_tone_pcm(440.0, 0.2, sample_rate=24000), sample_rate=24000)
    ctrl = bot.LiveDialogueController(
        cfg=cfg,
        state=state,
        store=store,
        archive=archive,
        utt_queue=_q.Queue(),
        responder=responder,
        tts_fn=lambda text, **_kw: (sample_wav, "teratts:ru_m5"),
        warmup_tts_fn=lambda _u: (warm_calls.__setitem__("tts", warm_calls["tts"] + 1) or True),
        probe_stt_fn=lambda _s, _p: (warm_calls.__setitem__("stt", warm_calls["stt"] + 1) or {"stt": True, "postprocess": True}),
        coalesce_sec=0.05,
    )
    ctrl.start()
    fake_page = MagicMock()
    fake_page.frames = []

    # Hot-enable dialogue via CLI `hermes telemost dialogue on` -> tools/process_manager
    active_rec = {"pid": 42424, "pid_create_ms": 1, "meeting_id": "tm-stream-dlg", "out_dir": str(out_dir)}

    def _pump_cfg():
        for _ in range(30):
            ctrl.reload_config_if_changed(fake_page, force=True)
            if state.get("autoReply"):
                return
            _time.sleep(0.02)

    threading.Thread(target=_pump_cfg, daemon=True).start()
    parser = argparse.ArgumentParser()
    tm_cli.register_cli(parser)
    cli_args = parser.parse_args(["dialogue", "on", "--voice", "ru_m5"])
    with patch.object(pm, "_read_active", return_value=active_rec), patch.object(
        pm, "_pid_is_recorded_bot", return_value=True
    ):
        rc = tm_cli.telemost_command(cli_args)
    assert rc == 0
    assert state.get("autoReply") is True

    # Wait briefly for parallel background warmup (TTS :8774/warmup + STT :8765/:8767 + LLM)
    w_deadline = _time.time() + 2.0
    while _time.time() < w_deadline and state.get("dialogueWarmup") is None:
        _time.sleep(0.03)
    assert warm_calls == {"tts": 1, "stt": 1, "llm": 1}
    assert state.get("dialogueWarmup")["tts"] is True
    assert state.get("dialogueWarmup")["stt"] is True

    played_texts: list[str] = []

    def _fake_play(_pg, _wav, **_kw):
        played_texts.append("chunk")
        if len(played_texts) == 1:
            first_audio_played.set()
            release_second_sentence.set()
        return {"ok": True, "durationSec": 0.05, "scheduledSec": 0.06}

    speech_end = _time.time() - 0.18
    with patch.object(bot, "_set_mic_muted", return_value="already_unmuted"), patch.object(
        bot, "_play_wav_in_call_frame", side_effect=_fake_play
    ):
        ctrl.on_human_segment("Евгений", "Как слышно?", speech_end_ts=speech_end, stt_latency_ms=140)
        _time.sleep(0.07)
        deadline = _time.time() + 3.0
        while _time.time() < deadline and state.get("utterancesSpoken") < 2:
            ctrl.tick(fake_page, remote_speaking=False)
            _time.sleep(0.03)

    assert first_audio_played.is_set()
    assert state.get("utterancesSpoken") == 2
    assert state.get("dialogueTurns") == 1
    assert state.get("lastSpeechEndToFirstAudioMs") >= 150
    assert state.get("lastSttLatencyMs") == 140
    assert isinstance(state.get("lastLlmFirstSentenceMs"), int)
    assert isinstance(state.get("lastTtsFirstChunkMs"), int)
    assert state.get("lastDialogueReply") == "Первая фраза уже озвучивается! А вторая догоняет следом."
    ctrl.shutdown()


def test_barge_in_no_false_positives_on_short_noise_and_echo_and_instant_queue_reset(tmp_path: Path):
    import queue as _q
    import time as _time

    out_dir = tmp_path / "tm-barge"
    cfg = SimpleNamespace(
        out_dir=out_dir,
        guest_name="Hermes Agent",
        tts_url="http://127.0.0.1:8774/tts",
        tts_voice="ru_m5",
        auto_reply=True,
        dialogue_prompt="",
        dialogue_model="",
    )
    state = bot.BotState(out_dir, "tm-barge", "https://telemost.yandex.ru/j/12345678901234")
    store = stt.DialogueTranscriptStore(out_dir, meeting_id="tm-barge", url=state.get("url"))
    archive = stt.ParticipantAudioArchive(out_dir / "participants")
    sample_wav = stt.pcm_to_wav_bytes(_make_tone_pcm(440.0, 0.4, sample_rate=24000), sample_rate=24000)

    hold_third_sentence = threading.Event()
    observed_cancel: list[threading.Event] = []
    turn_idx = [0]

    def _stream_llm(messages, *, cancel_event=None, **_kw):
        turn_idx[0] += 1
        if cancel_event is not None:
            observed_cancel.append(cancel_event)
        if turn_idx[0] == 1:
            yield "Первая длинная фраза ответа бота для проверки эха. ", "codex:fast"
            yield "Вторая предсинтезированная фраза в очереди. ", "codex:fast"
            hold_third_sentence.wait(timeout=3.0)
            if cancel_event is not None and cancel_event.is_set():
                return
            yield "Третья отменённая фраза хвоста.", "codex:fast"
        else:
            yield "Принял перебивание, отвечаю на новый вопрос!", "codex:fast"

    responder = bot.DialogueResponder(llm_stream_caller=_stream_llm)
    ctrl = bot.LiveDialogueController(
        cfg=cfg,
        state=state,
        store=store,
        archive=archive,
        utt_queue=_q.Queue(),
        responder=responder,
        tts_fn=lambda text, **_kw: (sample_wav, "teratts:ru_m5"),
        warmup_tts_fn=lambda _u: True,
        probe_stt_fn=lambda _s, _p: {"stt": True, "postprocess": True},
        coalesce_sec=0.05,
        barge_in_echo_grace_sec=0.10,
    )
    fake_page = MagicMock()
    fake_page.is_detached.return_value = False
    fake_page.url = "https://telemost.yandex.ru/j/12345678901234"
    fake_page.frames = [fake_page]
    stop_calls = [0]
    fake_page.evaluate.side_effect = lambda script, *a: (
        (stop_calls.__setitem__(0, stop_calls[0] + 1) or 1)
        if "__hermesTelemostStopPlayback" in str(script)
        else None
    )

    with patch.object(bot, "_set_mic_muted", return_value="clicked_mute"), patch.object(
        bot, "_play_wav_in_call_frame", return_value={"ok": True, "durationSec": 2.5, "scheduledSec": 2.6}
    ):
        ctrl.on_human_segment("Евгений", "Расскажи подробно про статус.")
        _time.sleep(0.07)
        # Wait until Sentence 1 is playing and Sentence 2 is pre-synthesized in _play_queue
        deadline = _time.time() + 2.5
        while _time.time() < deadline:
            ctrl.tick(fake_page, remote_speaking=False)
            if state.get("utterancesSpoken") == 1 and len(ctrl._play_queue) >= 1:
                break
            _time.sleep(0.03)
        assert state.get("utterancesSpoken") == 1
        assert len(ctrl._play_queue) == 1  # Sentence 2 pre-synthesized and waiting
        _time.sleep(0.14)  # Move past 0.10s post-onset grace window

        # 1. FALSE POSITIVE CHECK A: Short noise/click (<200ms -> single remote_speaking=True tick then False)
        ctrl.tick(fake_page, remote_speaking=True)
        ctrl.tick(fake_page, remote_speaking=False)
        assert stop_calls[0] == 0
        assert state.get("lastBargeInAt") is None
        assert len(ctrl._play_queue) == 1
        assert not observed_cancel[0].is_set()

        # 2. FALSE POSITIVE CHECK B: Speakerphone acoustic echo of bot's own speech
        accepted_echo = ctrl.on_human_segment("Евгений", "Первая длинная фраза ответа бота для проверки эха.")
        assert accepted_echo is False
        ctrl.tick(fake_page, remote_speaking=False)
        assert stop_calls[0] == 0
        assert state.get("lastBargeInAt") is None
        assert len(ctrl._play_queue) == 1

        # 3. REAL BARGE-IN: Sustained human speech (>=2 consecutive remote_speaking=True ticks)
        ctrl.tick(fake_page, remote_speaking=True)
        ctrl.tick(fake_page, remote_speaking=True)
        hold_third_sentence.set()

        assert stop_calls[0] >= 1
        assert observed_cancel[0].is_set() is True
        assert len(ctrl._play_queue) == 0  # Pre-synthesized Sentence 2 flushed immediately!
        assert state.get("micState") == "muted"
        assert state.get("lastBargeInAt") is not None
        assert isinstance(state.get("lastBargeInStopLatencyMs"), int)
        assert state.get("lastBargeInStopLatencyMs") >= 0

        # New user question right after barge-in is immediately accepted and answered
        assert ctrl.on_human_segment("Евгений", "Стоп, давай коротко: релиз сегодня?") is True
        _time.sleep(0.07)
        deadline2 = _time.time() + 2.5
        while _time.time() < deadline2 and state.get("dialogueTurns") < 2:
            ctrl.tick(fake_page, remote_speaking=False)
            _time.sleep(0.03)

    assert state.get("dialogueTurns") == 2
    assert state.get("lastSpokenText") == "Принял перебивание, отвечаю на новый вопрос!"
    # Unspoken Sentence 2 & 3 must NEVER appear in transcript.txt
    transcript_txt = (out_dir / "transcript.txt").read_text(encoding="utf-8")
    assert "Вторая предсинтезированная фраза" not in transcript_txt
    assert "Третья отменённая фраза" not in transcript_txt
    assert "Принял перебивание" in transcript_txt
    ctrl.shutdown()


def test_goloom_four_plus_speakers_pooled_track_rotation_preroll_and_noise_gate(tmp_path: Path):
    import base64
    from playwright.sync_api import sync_playwright

    launch_kw: dict = {
        "headless": True,
        "args": ["--autoplay-policy=no-user-gesture-required", "--disable-audio-output"],
    }
    chrom = bot.find_chromium_executable()
    if chrom:
        launch_kw["executable_path"] = chrom

    with sync_playwright() as pw:
        browser = pw.chromium.launch(**launch_kw)
        ctx = browser.new_context()
        ctx.add_init_script(build_webrtc_init_script("Hermes Agent"))
        page = ctx.new_page()
        page.set_content("<!doctype html><html><body><div class='GoloomParticipantsRenderer'></div></body></html>")

        res = page.evaluate("""async () => {
          window.__hermesTelemostFeedSignaling({
            hello: { participantId: 'self-bot', participantMeta: { name: 'Hermes Agent' } }
          }, true);
          // 4 human participants + bot in Goloom SFU room
          window.__hermesTelemostFeedSignaling({
            updateDescription: {
              description: [
                { id: 'self-bot', meta: { name: 'Hermes Agent', sendAudio: false }, sendAudio: false },
                { id: 'p-subin', meta: { name: 'Су Бин К.', sendAudio: true }, sendAudio: true },
                { id: 'p-evg', meta: { name: 'Евгений Горюнов', sendAudio: true }, sendAudio: true },
                { id: 'p-maria', meta: { name: 'Мария Иванова', sendAudio: true }, sendAudio: true },
                { id: 'p-alex', meta: { name: 'Алексей Петров', sendAudio: true }, sendAudio: true }
              ]
            }
          }, false);

          const ac = new AudioContext({ sampleRate: 16000 });
          await ac.resume();
          const dst = ac.createMediaStreamDestination();
          const osc = ac.createOscillator();
          const gain = ac.createGain();
          osc.frequency.value = 340;
          gain.gain.value = 0.0; // Start silent so pre-roll ring buffer fills
          osc.connect(gain);
          gain.connect(dst);
          osc.start();

          // Single pooled audio_AA slot sharing the SAME SSRC AND even testing shared/multiplexed CSRC!
          let currentCsrc = 777000111;
          const pooledSsrc = 999111222;
          const fakeReceiver = {
            track: dst.stream.getAudioTracks()[0],
            getContributingSources: () => [{ source: currentCsrc, timestamp: Date.now(), audioLevel: 0.7 }],
            getSynchronizationSources: () => [{ source: pooledSsrc, timestamp: Date.now(), audioLevel: 0.7 }]
          };
          const fakeTransceiver = { mid: 'audio_AA', direction: 'recvonly', currentDirection: 'recvonly', receiver: fakeReceiver };
          const pc = new RTCPeerConnection();
          Object.defineProperty(pc, 'getTransceivers', { value: () => [fakeTransceiver] });
          window.__hermesTelemostDrain();

          const setActiveVad = (activePid) => {
            window.__hermesTelemostFeedSignaling({
              slotsConfig: {
                slots: [
                  { selfView: {}, vad: false },
                  { participant: { participantId: 'p-subin' }, participantAudioByMid: { participantId: activePid, mid: 'audio_AA' }, vad: activePid === 'p-subin' },
                  { participant: { participantId: 'p-evg' }, vad: activePid === 'p-evg' },
                  { participant: { participantId: 'p-maria' }, vad: activePid === 'p-maria' },
                  { participant: { participantId: 'p-alex' }, vad: activePid === 'p-alex' }
                ]
              }
            }, false);
          };

          // Let silent pre-roll accumulate (~350ms)
          await new Promise(r => setTimeout(r, 360));

          // Short <150ms noise click must NOT trigger remoteSpeaking or emit an utterance
          setActiveVad('p-subin');
          gain.gain.value = 0.25;
          await new Promise(r => setTimeout(r, 110));
          gain.gain.value = 0.0;
          const drainDuringClickTail = window.__hermesTelemostDrain();
          await new Promise(r => setTimeout(r, 760));
          const drainAfterClick = window.__hermesTelemostDrain();

          // Turn 1: 'Су Бин К.' speaks for ~340ms
          setActiveVad('p-subin');
          gain.gain.value = 0.25;
          await new Promise(r => setTimeout(r, 350));
          gain.gain.value = 0.0;
          window.__hermesTelemostFlushAll();
          const d1 = window.__hermesTelemostDrain();

          // Turn 2: 'Евгений Горюнов' speaks on SAME pooled track & SAME CSRC (multiplexed mixer CSRC!)
          await new Promise(r => setTimeout(r, 320));
          setActiveVad('p-evg');
          gain.gain.value = 0.25;
          await new Promise(r => setTimeout(r, 350));
          // Turn 3: 'Мария Иванова' jumps in immediately WITHOUT silence gap (back-to-back mid-stream switch!)
          setActiveVad('p-maria');
          currentCsrc = 777000333;
          await new Promise(r => setTimeout(r, 350));
          // Turn 4: 'Алексей Петров' speaks via rotated CSRC + VAD
          gain.gain.value = 0.0;
          window.__hermesTelemostFlushAll();
          const d23 = window.__hermesTelemostDrain();

          await new Promise(r => setTimeout(r, 320));
          setActiveVad('p-alex');
          currentCsrc = 777000444;
          gain.gain.value = 0.25;
          await new Promise(r => setTimeout(r, 350));
          const speakingLive = window.__hermesTelemostDrain();
          gain.gain.value = 0.0;
          window.__hermesTelemostFlushAll();
          const d4 = window.__hermesTelemostDrain();

          osc.stop();
          pc.close();
          await ac.close();
          return { drainDuringClickTail, drainAfterClick, d1, d23, speakingLive, d4 };
        }""")
        browser.close()

    # Short click (<220ms) must not assert remoteSpeaking or emit utterance
    assert res["drainDuringClickTail"]["remoteSpeaking"] is False
    assert res["drainAfterClick"]["utterances"] == []
    # Sustained >=220ms speech sets remoteSpeaking=True while actively voicing
    assert res["speakingLive"]["remoteSpeaking"] is True

    all_utts = [*res["d1"]["utterances"], *res["d23"]["utterances"], *res["d4"]["utterances"]]
    speakers_in_order = [u["speaker"] for u in all_utts]
    assert speakers_in_order == ["Су Бин К.", "Евгений Горюнов", "Мария Иванова", "Алексей Петров"]

    # Verify ~300ms pre-roll preserved PCM before VAD onset (~350ms voiced + ~250-320ms pre-roll >= 550ms PCM)
    first_pcm = base64.b64decode(res["d1"]["utterances"][0]["pcmBase64"])
    first_dur_ms = (len(first_pcm) / 2 / 16000.0) * 1000.0
    assert first_dur_ms >= 540.0

    # Verify isolated per-speaker WAV archive files for all 4 participants
    arch = stt.ParticipantAudioArchive(tmp_path / "participants", sample_rate=16000)
    for u in all_utts:
        arch.append_utterance(u["speaker"], base64.b64decode(u["pcmBase64"]))
    summary = arch.summary()
    assert set(summary.keys()) == {"Су Бин К.", "Евгений Горюнов", "Мария Иванова", "Алексей Петров"}
    for info in summary.values():
        assert Path(info["wav_path"]).is_file()
        assert info["audio_seconds"] >= 0.3
