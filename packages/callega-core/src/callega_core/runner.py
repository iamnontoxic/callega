"""Callega Python WebRTC Worker CLI / Sidecar JSONL stdin/stdout IPC runner.

Flat JSONL IPC protocol (100% aligned with Rust ``callega_protocol::ipc``):
  Inbound commands (stdin):
    join, say, set_mic_muted, set_dialogue, capture_screen_now, flush_tracks, leave, ping
  Outbound events (stdout):
    ready, meeting_status, utterance, screen_frame, audio_levels, dialogue_state,
    command_result, log, error, ended, pong
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import contextlib
import io
import json
import os
import re
import sys
import threading
import time
import uuid
from collections import deque
from pathlib import Path
from urllib.parse import urlsplit
from typing import Any, Callable, Optional, TextIO

from pydantic import ValidationError

from .adapters import AdapterRegistry, PlatformAdapter, default_registry
from .audio import (
    ParticipantAudioArchive,
    SttTranscriber,
    TranscriptStore,
    TtsClient,
    UtteranceSegment,
)
from .browser import flush_all_tracks_across_frames, iter_live_frames
from .dialogue import DialogueEngine, TurnDecision, compute_echo_signatures, normalize_phrase, split_spoken_sentences
from .models import (
    IPC_VOICE_VERSION,
    REQUIRED_VOICE_CAPABILITIES,
    ActiveVoiceSource,
    BotStatus,
    CaptureScreenNowCommand,
    ConfigureVoiceCommand,
    EffectiveVoice,
    FloorIntentKind,
    FloorIntentResultCommand,
    FloorLease,
    FloorResultCommand,
    FloorRevokeCommand,
    FlushTracksCommand,
    IpcCommand,
    JoinCommand,
    LeaveCommand,
    LogLevel,
    MeetingConfig,
    Participant,
    PingCommand,
    QueryVoiceCommand,
    RoomBotEntry,
    RoomEchoHintCommand,
    RoomPolicy,
    RoomRosterCommand,
    SandboxPolicy,
    SayCommand,
    ScreenFrame,
    SetDialogueCommand,
    SetMicMutedCommand,
    SourceKind,
    SpeakerLevel,
    SpeechPhase,
    Utterance,
    UtteranceSource,
    VoiceModeConfig,
    VoiceReason,
    VoiceStage,
    VoiceStopCommand,
    WorkerCommandUnion,
    utc_now_iso,
)
from .proactive import ProactiveColleague
from .sandbox import CESandbox, SandboxViolationError
from .screen import ScreenShareArchive, build_screen_capture_js


def _normalize_stt_url(endpoint: str, mode: str) -> str:
    ep = endpoint.strip().rstrip("/")
    url = urlsplit(ep)
    cloud = mode == "cloud_api" and url.scheme == "https" and bool(url.hostname)
    manual = mode == "manual" and url.scheme == "http" and url.hostname in ("127.0.0.1", "localhost")
    if (not (cloud or manual) or url.username is not None or url.query or url.fragment
            or url.port == 0 or "\\" in ep or any(c.isspace() for c in ep)):
        raise ValueError("Invalid STT endpoint for selected mode")
    if ep.endswith("/transcriptions"):
        return ep
    if ep.endswith("/v1"):
        return f"{ep}/audio/transcriptions"
    return f"{ep}/v1/audio/transcriptions"


def _normalize_tts_url(endpoint: str) -> str:
    ep = endpoint.strip().rstrip("/")
    if not ep:
        return ""
    if ep.endswith("/tts") or ep.endswith("/speech"):
        return ep
    return f"{ep}/tts"


class BotSessionRunner:
    """Stateful JSONL IPC worker session driving a single meeting lifecycle."""

    def __init__(
        self,
        *,
        out_stream: Optional[TextIO] = None,
        registry: Optional[AdapterRegistry] = None,
        tts_synthesizer: Optional[Callable[[str, str], tuple[bytes, str]]] = None,
        llm_caller: Optional[Callable[..., tuple[str, str]]] = None,
        llm_stream_caller: Optional[Callable[..., Any]] = None,
        summary_llm_caller: Optional[Callable[..., tuple[str, str]]] = None,
        audio_sink: Optional[Callable[[bytes, str, int], Any]] = None,
        dry_run: bool = False,
    ) -> None:
        self._out: TextIO = out_stream if out_stream is not None else sys.stdout
        self._out_lock = threading.Lock()
        self.registry = registry or default_registry()
        self._tts_synthesizer = tts_synthesizer
        self._llm_caller = llm_caller
        self._llm_stream_caller = llm_stream_caller
        self._summary_llm_caller = summary_llm_caller
        self._audio_sink = audio_sink
        # Immutable from inbound IPC commands (P1-03).
        self._dry_run = bool(dry_run)

        self._utt_seq = 0
        self._recent_bot_speech: deque[tuple[int, str]] = deque(maxlen=16)
        self.config: Optional[MeetingConfig] = None
        self.adapter: Optional[PlatformAdapter] = None
        self.sandbox: Optional[CESandbox] = None
        self.store: Optional[TranscriptStore] = None
        self.wav_archive: Optional[ParticipantAudioArchive] = None
        self.screen_archive: Optional[ScreenShareArchive] = None
        self.stt: Optional[SttTranscriber] = None
        self.tts: Optional[TtsClient] = None
        self.dialogue: Optional[DialogueEngine] = None
        self.proactive: Optional[ProactiveColleague] = None
        self.status = BotStatus()
        self._participants: dict[str, Participant] = {}

        # Voice Mode v1 + Multi-bot Room Floor Control state
        self._daemon_epoch: Optional[str] = None
        self._effective_voice: Optional[EffectiveVoice] = None
        self._room_policy: Optional[RoomPolicy] = None
        self._room_roster: list[RoomBotEntry] = []
        self._roster_rev: int = 0
        self._roster_seq: int = 0
        self._activity_seq: int = 0
        self._self_peer_id: Optional[str] = None
        self._last_snapshot_key: str = ""
        self._active_lease: Optional[FloorLease] = None
        self._pending_intents: dict[str, asyncio.Future[FloorIntentResultCommand]] = {}
        self._pending_floors: dict[str, asyncio.Future[FloorResultCommand]] = {}
        self._active_cancel_event: Optional[threading.Event] = None
        self._active_reply_task: Optional[asyncio.Task[Any]] = None
        self._voice_stage: VoiceStage = "idle"
        self._voice_reason: VoiceReason = "none"
        self._latched_stop: bool = False

        self._pw: Any = None
        self._browser: Any = None
        self._context: Any = None
        self._page: Any = None
        self._poll_task: Optional[asyncio.Task[Any]] = None
        self._last_avatar_push_key: str = ""
        self._is_speaking: bool = False
        self._stopped = False

    @property
    def dry_run(self) -> bool:
        return self._dry_run

    def emit_raw(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Serialize and flush one flat JSONL event matching Rust ``WorkerEvent``."""
        with self._out_lock:
            self._out.write(json.dumps(payload, ensure_ascii=False) + "\n")
            self._out.flush()
            return payload

    def emit_ready(self, artifacts_dir: str) -> dict[str, Any]:
        return self.emit_raw({
            "type": "ready",
            "session_id": self.status.meeting_id,
            "worker_pid": os.getpid(),
            "platform": self.status.platform,
            "artifacts_dir": artifacts_dir,
            "browser": "dry-run" if self._dry_run else "chromium",
            "ipc_voice_version": IPC_VOICE_VERSION,
            "capabilities": list(REQUIRED_VOICE_CAPABILITIES),
        })

    def emit_meeting_status(self) -> dict[str, Any]:
        return self.emit_raw({
            "type": "meeting_status",
            "session_id": self.status.meeting_id,
            "status": self.status.state,
            "in_call": bool(self.status.in_call),
            "lobby_waiting": bool(self.status.lobby_waiting),
            "participants": [
                p.model_dump(mode="json", exclude_none=True)
                for p in self._participants.values()
            ],
        })

    def emit_utterance(self, utt: Utterance) -> dict[str, Any]:
        return self.emit_raw({
            "type": "utterance",
            "session_id": self.status.meeting_id,
            "utterance": utt.to_wire_dict(meeting_id=self.status.meeting_id),
        })

    def emit_screen_frame(self, frame: ScreenFrame) -> dict[str, Any]:
        return self.emit_raw({
            "type": "screen_frame",
            "session_id": self.status.meeting_id,
            "frame": frame.to_wire_dict(),
        })

    def emit_audio_levels(self, levels: list[SpeakerLevel]) -> dict[str, Any]:
        return self.emit_raw({
            "type": "audio_levels",
            "session_id": self.status.meeting_id,
            "levels": [lvl.model_dump(mode="json") for lvl in levels],
        })

    def emit_dialogue_state(
        self,
        *,
        speech_end_to_first_audio_ms: Optional[int] = None,
        barge_in_stop_latency_ms: Optional[int] = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "type": "dialogue_state",
            "session_id": self.status.meeting_id,
            "state": self.status.dialogue_state,
        }
        if speech_end_to_first_audio_ms is not None:
            payload["speech_end_to_first_audio_ms"] = int(speech_end_to_first_audio_ms)
        if barge_in_stop_latency_ms is not None:
            payload["barge_in_stop_latency_ms"] = int(barge_in_stop_latency_ms)
        return self.emit_raw(payload)

    def emit_command_result(
        self,
        *,
        request_id: Optional[str],
        ok: bool,
        error: Optional[str] = None,
        duration_ms: Optional[int] = None,
        error_code: Optional[str] = None,
        voice_revision: Optional[int] = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "type": "command_result",
            "ok": bool(ok),
        }
        if self.status.meeting_id:
            payload["session_id"] = self.status.meeting_id
        if request_id is not None:
            payload["request_id"] = request_id
        if error is not None:
            payload["error"] = error
        if duration_ms is not None:
            payload["duration_ms"] = max(0, int(duration_ms))
        if error_code is not None:
            payload["error_code"] = error_code
        if voice_revision is not None:
            payload["voice_revision"] = int(voice_revision)
        return self.emit_raw(payload)

    def _current_voice_revision(self) -> int:
        return int(self._effective_voice.voice_revision) if self._effective_voice is not None else 0

    def emit_voice_state(
        self,
        stage: VoiceStage,
        *,
        reason: Optional[VoiceReason] = None,
        request_id: Optional[str] = None,
        turn_id: Optional[str] = None,
        speech_end_to_first_audio_ms: Optional[int] = None,
        barge_in_stop_latency_ms: Optional[int] = None,
        include_effective: bool = False,
    ) -> dict[str, Any]:
        self._voice_stage = stage
        if reason is not None:
            self._voice_reason = reason
        payload: dict[str, Any] = {
            "type": "voice_state",
            "session_id": self.status.meeting_id,
            "voice_revision": self._current_voice_revision(),
            "stage": stage,
        }
        if request_id is not None:
            payload["request_id"] = request_id
        if reason is not None:
            payload["reason"] = reason
        if turn_id is not None:
            payload["turn_id"] = turn_id
        if speech_end_to_first_audio_ms is not None:
            payload["speech_end_to_first_audio_ms"] = max(0, int(speech_end_to_first_audio_ms))
        if barge_in_stop_latency_ms is not None:
            payload["barge_in_stop_latency_ms"] = max(0, int(barge_in_stop_latency_ms))
        if include_effective and self._effective_voice is not None:
            payload["effective_voice"] = self._effective_voice.model_dump(mode="json")
        return self.emit_raw(payload)

    def emit_source_snapshot(
        self,
        peers: list[dict[str, Any]],
        tracks: list[dict[str, Any]],
        *,
        self_peer_id: Optional[str] = None,
    ) -> dict[str, Any]:
        self._roster_seq += 1
        payload: dict[str, Any] = {
            "type": "source_snapshot",
            "session_id": self.status.meeting_id,
            "roster_seq": self._roster_seq,
            "peers": peers,
            "tracks": tracks,
        }
        if self_peer_id:
            payload["self_peer_id"] = self_peer_id
        return self.emit_raw(payload)

    def emit_voice_activity(
        self,
        active_sources: list[ActiveVoiceSource],
        *,
        capture_ready: bool = True,
    ) -> dict[str, Any]:
        self._activity_seq += 1
        return self.emit_raw({
            "type": "voice_activity",
            "session_id": self.status.meeting_id,
            "roster_rev": self._roster_rev,
            "activity_seq": self._activity_seq,
            "capture_ready": bool(capture_ready),
            "active_sources": [s.model_dump(mode="json") for s in active_sources],
        })

    def emit_floor_intent(
        self,
        turn_id: str,
        speaker_key: str,
        kind: FloorIntentKind,
        *,
        addressed_bot_id: Optional[str] = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "type": "floor_intent",
            "session_id": self.status.meeting_id,
            "turn_id": turn_id,
            "voice_revision": self._current_voice_revision(),
            "speaker_key": speaker_key,
            "kind": kind,
        }
        if addressed_bot_id:
            payload["addressed_bot_id"] = addressed_bot_id
        return self.emit_raw(payload)

    def emit_floor_request(
        self,
        turn_id: str,
        reservation_id: str,
        nonce: str,
    ) -> dict[str, Any]:
        return self.emit_raw({
            "type": "floor_request",
            "session_id": self.status.meeting_id,
            "turn_id": turn_id,
            "reservation_id": reservation_id,
            "voice_revision": self._current_voice_revision(),
            "nonce": nonce,
        })

    def emit_floor_renew(self, lease_id: str, fence: int, nonce: str) -> dict[str, Any]:
        return self.emit_raw({
            "type": "floor_renew",
            "session_id": self.status.meeting_id,
            "lease_id": lease_id,
            "fence": int(fence),
            "nonce": nonce,
        })

    def emit_floor_release(
        self,
        lease_id: str,
        fence: int,
        reason: str,
        *,
        gate_closed: bool = True,
    ) -> dict[str, Any]:
        return self.emit_raw({
            "type": "floor_release",
            "session_id": self.status.meeting_id,
            "lease_id": lease_id,
            "fence": int(fence),
            "reason": reason,
            "gate_closed": bool(gate_closed),
        })

    def emit_speech_progress(
        self,
        turn_id: str,
        fence: int,
        chunk_index: int,
        phase: SpeechPhase,
        played_ms: int,
        *,
        request_id: Optional[str] = None,
        echo_signatures: Optional[list[str]] = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "type": "speech_progress",
            "session_id": self.status.meeting_id,
            "turn_id": turn_id,
            "fence": int(fence),
            "chunk_index": max(0, int(chunk_index)),
            "phase": phase,
            "played_ms": max(0, int(played_ms)),
            "echo_signatures": list(echo_signatures or []),
        }
        if request_id is not None:
            payload["request_id"] = request_id
        return self.emit_raw(payload)

    def emit_log(self, level: LogLevel, message: str) -> dict[str, Any]:
        return self.emit_raw({
            "type": "log",
            "level": level,
            "message": message,
        })

    def emit_error(self, message: str, *, fatal: bool = False) -> dict[str, Any]:
        self.status.error = message
        payload: dict[str, Any] = {
            "type": "error",
            "message": message,
            "fatal": bool(fatal),
        }
        if self.status.meeting_id:
            payload["session_id"] = self.status.meeting_id
        return self.emit_raw(payload)

    def emit_ended(self, reason: str) -> dict[str, Any]:
        return self.emit_raw({
            "type": "ended",
            "session_id": self.status.meeting_id,
            "reason": reason,
            "utterance_count": int(self.status.utterances_count),
            "screen_count": int(self.status.screens_count),
            "artifacts_dir": str(self.config.out_dir if self.config is not None else "."),
        })

    def emit_pong(self, *, request_id: Optional[str] = None) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "type": "pong",
            "worker_pid": os.getpid(),
        }
        if request_id is not None:
            payload["request_id"] = request_id
        return self.emit_raw(payload)

    def _touch_participant(
        self,
        display_name: str,
        *,
        is_bot: bool = False,
        duration_s: float = 0.0,
        inc_utterance: bool = False,
    ) -> None:
        name = (display_name or "").strip()
        if not name:
            return
        now = utc_now_iso()
        existing = self._participants.get(name)
        if existing is None:
            self._participants[name] = Participant(
                display_name=name,
                is_bot=is_bot,
                audio_seconds=round(max(0.0, duration_s), 2),
                utterance_count=1 if inc_utterance else 0,
                first_seen_at=now,
                last_seen_at=now,
            )
        else:
            existing.last_seen_at = now
            existing.audio_seconds = round(existing.audio_seconds + max(0.0, duration_s), 2)
            if inc_utterance:
                existing.utterance_count += 1
        if not is_bot and name not in self.status.participants:
            self.status.participants.append(name)

    def _require_started(self) -> None:
        if self.config is None or self.store is None or self.sandbox is None:
            raise RuntimeError("Session not started; send 'join' command first")

    async def _start_browser_if_needed(self) -> None:
        if self.dry_run or self.config is None or self.adapter is None:
            return
        from playwright.async_api import async_playwright

        self._pw = await async_playwright().start()
        auth_dir = Path(self.config.auth_profile_dir) if self.config.auth_profile_dir else None
        effective_use_saved_auth = bool(self.config.use_saved_auth)
        if auth_dir is None and getattr(self.adapter, "platform_id", None) == "google_meet":
            try:
                cand_auth = Path(sys.executable).resolve().parents[2] / "auth" / "google_meet_profile"
                if cand_auth.is_dir() and any(cand_auth.iterdir()):
                    auth_dir = cand_auth
                    effective_use_saved_auth = True
            except Exception:
                pass
        launch_opts = self.adapter.browser_launch_options(headed=self.config.headed, auth_profile_dir=auth_dir)
        user_data_dir = launch_opts.pop("user_data_dir", None)
        if user_data_dir:
            self._context = await self._pw.chromium.launch_persistent_context(user_data_dir, **launch_opts)
            self._page = self._context.pages[0] if self._context.pages else await self._context.new_page()
        else:
            self._browser = await self._pw.chromium.launch(**launch_opts)
            ctx_kw: dict[str, Any] = {}
            if effective_use_saved_auth and self.config.storage_state_path and Path(self.config.storage_state_path).is_file():
                ctx_kw["storage_state"] = self.config.storage_state_path
            self._context = await self._browser.new_context(**ctx_kw)
            self._page = await self._context.new_page()

        webrtc_js = self.adapter.build_platform_webrtc_js(
            self.config.guest_name,
            virtual_camera_avatar=bool(self.config.virtual_camera_avatar),
            bot_language=self.config.language,
        )
        screen_js = build_screen_capture_js(extra_presenter_selectors=self.adapter.screen_presenter_selectors())
        await self._context.add_init_script(webrtc_js)
        await self._context.add_init_script(screen_js)

        norm_url = self.adapter.normalize_url(self.config.url)
        await self._page.goto(norm_url, wait_until="domcontentloaded")
        join_res = await self.adapter.pre_join_and_admit(
            self._page,
            guest_name=self.config.guest_name,
            use_saved_auth=effective_use_saved_auth,
            enable_camera=bool(self.config.virtual_camera_avatar),
        )
        self.status.lobby_waiting = bool(join_res.get("lobbyWaiting"))
        self.status.in_call = bool(join_res.get("joined"))
        self.status.state = "in_call" if self.status.in_call else ("lobby" if self.status.lobby_waiting else "joining")

    async def _close_browser(self) -> None:
        if self._poll_task is not None:
            self._poll_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._poll_task
            self._poll_task = None
        if self._page is not None and self.adapter is not None:
            with contextlib.suppress(Exception):
                await self.adapter.leave_call(self._page)
        if self._context is not None:
            with contextlib.suppress(Exception):
                await self._context.close()
        if self._browser is not None:
            with contextlib.suppress(Exception):
                await self._browser.close()
        if self._pw is not None:
            with contextlib.suppress(Exception):
                await self._pw.stop()
        self._page = None
        self._context = None
        self._browser = None
        self._pw = None
        self._last_avatar_push_key = ""
        self.status.camera_avatar_active = False

    def _voice_config(self) -> Optional[VoiceModeConfig]:
        if self._effective_voice is not None:
            return self._effective_voice.config
        return self.dialogue.voice_config if self.dialogue is not None else None

    def _barge_in_enabled(self) -> bool:
        vc = self._voice_config()
        if vc is None:
            return True
        return bool(vc.barge_in.enabled)

    def _barge_in_threshold_ms(self) -> int:
        vc = self._voice_config()
        if vc is None:
            return 300
        return vc.barge_in.threshold_ms()

    def _classify_source_kind(
        self,
        speaker: str,
        *,
        platform_peer_id: Optional[str] = None,
        explicit_kind: Optional[SourceKind] = None,
        confident: Optional[bool] = None,
        is_bot: bool = False,
    ) -> SourceKind:
        if is_bot:
            return "self_bot"
        low = normalize_phrase(speaker)
        self_name = normalize_phrase(self.dialogue.bot_name) if self.dialogue is not None else ""
        if (self._self_peer_id and platform_peer_id and platform_peer_id == self._self_peer_id) or (low and self_name and low == self_name):
            return "self_bot"
        # Peer bots from room roster ALWAYS override any speaker/explicit human guess
        for b in self._room_roster:
            if b.session_id == self.status.meeting_id:
                continue
            if platform_peer_id and b.platform_peer_id and platform_peer_id == b.platform_peer_id:
                return "peer_bot"
            candidates = [b.display_name, *b.aliases]
            if low and any(normalize_phrase(c) == low for c in candidates if c):
                return "peer_bot"
        if explicit_kind is not None:
            return explicit_kind
        if confident is False:
            return "unknown"
        if not low or low.startswith("участник ") or low.startswith("participant "):
            return "unknown"
        return "human"

    async def _push_browser_roster(self) -> None:
        if self._page is None:
            return
        peers_payload = [
            b.model_dump(mode="json")
            for b in self._room_roster
            if b.session_id != self.status.meeting_id
        ]
        for fr in iter_live_frames(self._page):
            with contextlib.suppress(Exception):
                await fr.evaluate(
                    "([bots]) => window.__callegaSetRoomRoster ? window.__callegaSetRoomRoster(bots) : null",
                    [peers_payload],
                )

    async def _push_browser_voice_tuning(self) -> None:
        if self._page is None:
            return
        vc = self._voice_config()
        if vc is None:
            return
        opts = {
            "shortSilenceMs": int(vc.eot.short_silence_ms),
            "maxTurnMs": int(vc.eot.max_turn_ms),
            "bargeInMs": int(vc.barge_in.threshold_ms()),
        }
        for fr in iter_live_frames(self._page):
            with contextlib.suppress(Exception):
                await fr.evaluate(
                    "([o]) => window.__callegaConfigureVoice ? window.__callegaConfigureVoice(o) : null",
                    [opts],
                )

    def _desired_idle_avatar_state(self) -> str:
        if not self.status.auto_reply or self._latched_stop or self.status.dialogue_standby:
            return "muted"
        return "listening"

    async def _push_browser_avatar_state(self, state_name: str, subtitle: str = "", *, force: bool = False) -> None:
        if self._page is None or self.config is None or not self.config.virtual_camera_avatar:
            return
        push_key = f"{state_name}:{subtitle}"
        if not force and push_key == self._last_avatar_push_key:
            return
        self._last_avatar_push_key = push_key
        for fr in iter_live_frames(self._page):
            with contextlib.suppress(Exception):
                await fr.evaluate(
                    "([st, sub]) => window.__callegaAvatar ? window.__callegaAvatar.setState(st, { subtitle: sub }) : null",
                    [state_name, subtitle],
                )

    async def _play_browser_wake_chime(self) -> None:
        if self._page is None:
            return
        for fr in iter_live_frames(self._page):
            with contextlib.suppress(Exception):
                await fr.evaluate(
                    "() => window.__callegaPlayWakeChime ? window.__callegaPlayWakeChime() : null"
                )

    async def _open_browser_mic_gate(self, lease: Optional[FloorLease]) -> None:
        if self._page is None:
            return
        lease_id = lease.lease_id if lease is not None else "local"
        fence = lease.fence if lease is not None else 0
        ttl_ms = lease.ttl_ms if lease is not None else 4000
        for fr in iter_live_frames(self._page):
            with contextlib.suppress(Exception):
                await fr.evaluate(
                    "([lid, f, ttl]) => window.__callegaOpenMicGate ? window.__callegaOpenMicGate(lid, f, ttl) : null",
                    [lease_id, fence, ttl_ms],
                )

    async def _close_browser_mic_gate(self) -> None:
        if self._page is None:
            return
        for fr in iter_live_frames(self._page):
            with contextlib.suppress(Exception):
                await fr.evaluate("() => window.__callegaCloseMicGate ? window.__callegaCloseMicGate() : false")

    async def _stop_playback_across_frames(self) -> None:
        if self._page is None:
            return
        for fr in iter_live_frames(self._page):
            with contextlib.suppress(Exception):
                await fr.evaluate("() => window.__callegaStopPlayback ? window.__callegaStopPlayback() : false")

    async def _cancel_active_speech(self, reason: str, *, emit_barge_in_metrics: bool = False) -> float:
        t0 = time.perf_counter()
        if self._active_cancel_event is not None:
            self._active_cancel_event.set()
        if self.dialogue is not None:
            self.dialogue.trigger_barge_in()
        await self._close_browser_mic_gate()
        await self._stop_playback_across_frames()
        if self._page is not None and self.adapter is not None:
            with contextlib.suppress(Exception):
                await self.adapter.set_mic_muted(self._page, True)
        self._is_speaking = False
        await self._push_browser_avatar_state(self._desired_idle_avatar_state())
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        if emit_barge_in_metrics:
            self.status.last_barge_in_stop_latency_ms = latency_ms
            self.status.dialogue_state = "barge_in"
            self.emit_dialogue_state(barge_in_stop_latency_ms=int(round(latency_ms)))
            self.emit_voice_state(
                "interrupted",
                reason="cancelled" if reason != "floor_revoke" else "floor_lost",
                barge_in_stop_latency_ms=int(round(latency_ms)),
            )
        return latency_ms

    def _use_floor_control(self) -> bool:
        return bool(self._daemon_epoch)

    async def _acquire_floor_intent(
        self,
        turn_id: str,
        speaker_key: str,
        kind: FloorIntentKind,
        *,
        addressed_bot_id: Optional[str] = None,
        timeout_s: float = 1.5,
    ) -> Optional[str]:
        if not self._use_floor_control():
            return f"local_res_{turn_id}"
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[FloorIntentResultCommand] = loop.create_future()
        self._pending_intents[turn_id] = fut
        self.emit_floor_intent(turn_id, speaker_key, kind, addressed_bot_id=addressed_bot_id)
        try:
            res = await asyncio.wait_for(fut, timeout=timeout_s)
        except asyncio.TimeoutError:
            self._pending_intents.pop(turn_id, None)
            return None
        return res.reservation_id if not res.error_code else None

    async def _acquire_floor_lease(
        self,
        turn_id: str,
        reservation_id: str,
        *,
        timeout_s: float = 1.5,
    ) -> Optional[FloorLease]:
        if not self._use_floor_control():
            return FloorLease(
                lease_id=f"local_lease_{turn_id}",
                daemon_epoch="local",
                fence=1,
                ttl_ms=4000,
            )
        nonce = f"req_{uuid.uuid4().hex[:10]}"
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[FloorResultCommand] = loop.create_future()
        self._pending_floors[nonce] = fut
        self.emit_floor_request(turn_id, reservation_id, nonce)
        try:
            res = await asyncio.wait_for(fut, timeout=timeout_s)
        except asyncio.TimeoutError:
            self._pending_floors.pop(nonce, None)
            return None
        if res.lease is not None and not res.error_code:
            self._active_lease = res.lease
            return res.lease
        return None

    async def _floor_renew_loop(self, lease: FloorLease, cancel_ev: threading.Event) -> None:
        if not self._use_floor_control():
            return
        interval_s = max(0.2, min(0.4, (lease.ttl_ms / 1000.0) / 4.0))
        while not self._stopped and not cancel_ev.is_set():
            await asyncio.sleep(interval_s)
            if self._stopped or cancel_ev.is_set() or self._active_lease is None:
                break
            if self._active_lease.lease_id != lease.lease_id:
                break
            nonce = f"ren_{uuid.uuid4().hex[:10]}"
            loop = asyncio.get_running_loop()
            fut: asyncio.Future[FloorResultCommand] = loop.create_future()
            self._pending_floors[nonce] = fut
            self.emit_floor_renew(lease.lease_id, lease.fence, nonce)
            try:
                res = await asyncio.wait_for(fut, timeout=1.0)
                if res.lease is not None and not res.error_code:
                    self._active_lease = res.lease
                    await self._open_browser_mic_gate(res.lease)
                else:
                    await self._cancel_active_speech("floor_revoke", emit_barge_in_metrics=True)
                    break
            except asyncio.TimeoutError:
                self._pending_floors.pop(nonce, None)
                await self._cancel_active_speech("floor_revoke", emit_barge_in_metrics=True)
                break

    async def _release_floor_lease(self, lease: Optional[FloorLease], reason: str) -> None:
        if lease is None:
            return
        if self._active_lease is not None and self._active_lease.lease_id == lease.lease_id:
            self._active_lease = None
        await self._close_browser_mic_gate()
        if self._use_floor_control():
            self.emit_floor_release(lease.lease_id, lease.fence, reason, gate_closed=True)

    async def _play_tts_text(self, text: str, voice: str = "") -> str:
        """Synthesize *text* and play it through the WebRTC mic bus if a browser page is active."""
        assert self.tts is not None
        eff_voice = (voice or self.tts.voice).strip()
        wav_bytes = b""
        backend = "dry_run"
        if self._tts_synthesizer is not None:
            wav_bytes, backend = await asyncio.to_thread(self._tts_synthesizer, text, eff_voice)
        elif not self._dry_run:
            wav_bytes, backend = await asyncio.to_thread(self.tts.synthesize, text, voice=eff_voice)

        if self._page is not None and wav_bytes and self.adapter is not None:
            self._is_speaking = True
            try:
                await self.adapter.set_mic_muted(self._page, False)
                await asyncio.sleep(0.15)
                b64 = base64.b64encode(wav_bytes).decode("ascii")
                max_dur = 0.0
                played_frames = []
                for fr in iter_live_frames(self._page):
                    try:
                        res = await fr.evaluate("([b]) => window.__callegaPlayWav ? window.__callegaPlayWav(b) : null", [b64])
                        if isinstance(res, dict) and res.get("ok"):
                            played_frames.append(fr)
                            max_dur = max(max_dur, float(res.get("durationSec") or 0.0))
                    except Exception:
                        continue
                # Wait until WebAudio playback actually finishes (or confirmed-human 2-phase barge-in interrupts it)
                if played_frames:
                    started_play = time.monotonic()
                    deadline = started_play + max(max_dur + 1.2, 1.5)
                    barge_enabled = self._barge_in_enabled()
                    barge_ms = self._barge_in_threshold_ms()
                    await asyncio.sleep(min(0.15, max(0.04, max_dur * 0.2)))
                    all_frames = list(iter_live_frames(self._page))
                    while not self._stopped and self._is_speaking and time.monotonic() < deadline:
                        # Phase-2 barge-in: triggers ONLY on confirmed human speakers >= sensitivity threshold
                        if barge_enabled and (time.monotonic() - started_play) >= 0.20:
                            human_interrupt = False
                            for fr in all_frames:
                                try:
                                    if await fr.evaluate("([ms]) => window.__callegaIsRemoteSpeaking ? window.__callegaIsRemoteSpeaking(ms) : false", [barge_ms]):
                                        human_interrupt = True
                                        break
                                except Exception:
                                    continue
                            if human_interrupt:
                                await self._cancel_active_speech("barge_in", emit_barge_in_metrics=True)
                                break
                        still_speaking = False
                        for fr in played_frames:
                            try:
                                if await fr.evaluate("() => window.__callegaIsSpeaking ? window.__callegaIsSpeaking() : false"):
                                    still_speaking = True
                                    break
                            except Exception:
                                continue
                        if not still_speaking:
                            break
                        await asyncio.sleep(0.05)
                    if self._is_speaking and not self._stopped:
                        await asyncio.sleep(0.10)
            finally:
                with contextlib.suppress(Exception):
                    await self.adapter.set_mic_muted(self._page, True)
                self._is_speaking = False
        self.status.tts_backend = backend
        return backend

    async def _media_poll_loop(self) -> None:
        """Background loop draining WebRTC audio utterances, screen-share frames, and call state."""
        tick = 0
        while not self._stopped and self._page is not None:
            tick += 1
            try:
                frames = list(iter_live_frames(self._page))
                status_dirty = False

                # 1. Drain per-speaker audio utterances & check barge-in
                for fr in frames:
                    try:
                        res = await fr.evaluate("() => window.__callegaDrainAudio ? window.__callegaDrainAudio() : null")
                    except Exception:
                        continue
                    if not isinstance(res, dict):
                        continue

                    if res.get("selfPeerId"):
                        self._self_peer_id = str(res.get("selfPeerId"))

                    # Two-phase barge-in: triggers ONLY on confirmed human speakers (never peer_bot / unknown)
                    active_raw = res.get("activeSources") or []
                    active_models: list[ActiveVoiceSource] = []
                    confirmed_human_barge = False
                    barge_ms = self._barge_in_threshold_ms()
                    for src in active_raw:
                        if not isinstance(src, dict):
                            continue
                        src_spk = str(src.get("speaker") or "").strip()
                        src_pid = str(src.get("peerId") or "").strip() or None
                        raw_kind = src.get("sourceKind")
                        kind = self._classify_source_kind(
                            src_spk,
                            platform_peer_id=src_pid,
                            explicit_kind=raw_kind if raw_kind in ("self_bot", "peer_bot", "human", "unknown", "mixed") else None,
                        )
                        v_ms = int(src.get("voicedMs") or 0)
                        active_models.append(
                            ActiveVoiceSource(
                                speaker_key=(src_pid or src_spk or "unknown").lower(),
                                source_kind=kind,
                                frame_epoch=1,
                                voiced_ms=v_ms,
                            )
                        )
                        if kind == "human" and v_ms >= barge_ms:
                            confirmed_human_barge = True

                    if self._use_floor_control() and (active_models or tick % 3 == 0):
                        self.emit_voice_activity(active_models, capture_ready=bool(res.get("activeTracks", 0) > 0))

                    if confirmed_human_barge and self._is_speaking and self._barge_in_enabled() and self.dialogue is not None:
                        await self._cancel_active_speech("barge_in", emit_barge_in_metrics=True)

                    # Sync participant names from WebRTC/DOM & emit source_snapshot on roster change
                    peers_snapshot: list[dict[str, Any]] = []
                    for pname in res.get("participants") or []:
                        clean_p = str(pname or "").strip()
                        if clean_p:
                            is_peer_bot = self._classify_source_kind(clean_p) == "peer_bot"
                            peers_snapshot.append({"display_name": clean_p})
                            if clean_p not in self._participants:
                                self._touch_participant(clean_p, is_bot=is_peer_bot)
                                status_dirty = True

                    if self._use_floor_control() and peers_snapshot:
                        snap_key = json.dumps(peers_snapshot, sort_keys=True, ensure_ascii=False)
                        if snap_key != self._last_snapshot_key:
                            self._last_snapshot_key = snap_key
                            self.emit_source_snapshot(peers_snapshot, [], self_peer_id=self._self_peer_id)

                    batch_turns: list[tuple[str, str]] = []
                    batch_meta: Optional[tuple[SourceKind, Optional[str], Optional[float]]] = None
                    for item in res.get("utterances") or []:
                        if not isinstance(item, dict):
                            continue
                        pcm_b64 = item.get("pcmBase64") or ""
                        if not pcm_b64:
                            continue
                        try:
                            pcm_bytes = base64.b64decode(pcm_b64)
                        except Exception:
                            continue
                        sr = int(item.get("sampleRate") or 16000)
                        speaker = str(item.get("speaker") or "Участник").strip() or "Участник"
                        track_id = str(item.get("trackId") or "")
                        peer_id = str(item.get("peerId") or "").strip() or None
                        raw_sk = item.get("sourceKind")
                        confident = item.get("confident")
                        source_kind = self._classify_source_kind(
                            speaker,
                            platform_peer_id=peer_id,
                            explicit_kind=raw_sk if raw_sk in ("self_bot", "peer_bot", "human", "unknown", "mixed") else None,
                            confident=bool(confident) if confident is not None else None,
                        )
                        # Ignore peer_bot audio completely before STT/reply (zero cross-bot loop)
                        if source_kind in ("peer_bot", "self_bot"):
                            continue

                        start_ms = item.get("startMs")
                        end_ms = item.get("endMs") or item.get("speechEndMs")
                        voiced_ms = item.get("voicedMs")
                        dur_s = (float(voiced_ms) / 1000.0) if voiced_ms is not None else (
                            max(0.1, (int(end_ms) - int(start_ms)) / 1000.0)
                            if (start_ms is not None and end_ms is not None)
                            else None
                        )

                        if self.wav_archive is not None:
                            with contextlib.suppress(Exception):
                                self.wav_archive.append_utterance(speaker, pcm_bytes)

                        if self.stt is None:
                            continue
                        try:
                            text = await asyncio.to_thread(
                                self.stt.transcribe_pcm,
                                pcm_bytes,
                                sample_rate=sr,
                            )
                        except Exception as exc:
                            self.emit_error(f"STT error: {exc}", fatal=False)
                            continue
                        if text:
                            filter_reason: Optional[VoiceReason] = "unknown_source" if source_kind in ("unknown", "mixed") else None
                            utterance = await self.ingest_utterance(
                                speaker=speaker,
                                text=text,
                                start_ms=int(start_ms) if start_ms is not None else None,
                                end_ms=int(end_ms) if end_ms is not None else None,
                                track_id=track_id,
                                source_kind=source_kind,
                                platform_peer_id=peer_id,
                                dialogue_filter_reason=filter_reason,
                                trigger_reply=False,
                            )
                            if utterance is not None and source_kind == "human":
                                batch_turns.append((speaker, text))
                                batch_meta = (source_kind, peer_id, dur_s)

                    if batch_turns and self.status.auto_reply and not self._latched_stop and self.dialogue is not None:
                        sk, pid, ds = batch_meta or ("human", None, None)
                        self._spawn_dialogue_reply(
                            batch_turns,
                            source_kind=sk,
                            platform_peer_id=pid,
                            duration_s=ds,
                        )

                # 2. Drain screen-share keyframes (~1.2s cadence)
                if tick % 3 == 0 and self.screen_archive is not None:
                    any_screen_active = False
                    for fr in frames:
                        try:
                            sres = await fr.evaluate("() => window.__callegaDrainScreens ? window.__callegaDrainScreens() : null")
                        except Exception:
                            continue
                        if not isinstance(sres, dict):
                            continue
                        if sres.get("active"):
                            any_screen_active = True
                            pres = str(sres.get("presenter") or "").strip()
                            if pres:
                                self.status.screen_presenter = pres
                        for sf in sres.get("frames") or []:
                            if not isinstance(sf, dict) or not sf.get("dataUrl"):
                                continue
                            rec = self.screen_archive.ingest_frame(
                                sf["dataUrl"],
                                presenter=str(sf.get("presenter") or sres.get("presenter") or "Screen Share"),
                                title=str(sf.get("title") or ""),
                            )
                            if rec.get("ok"):
                                frame_obj = self.screen_archive.record_to_frame(rec)
                                self.status.screen_share_active = True
                                self.status.screen_presenter = frame_obj.presenter
                                self.status.screens_count = int(self.screen_archive.summary()["uniqueFrames"])
                                self.emit_screen_frame(frame_obj)
                                status_dirty = True
                    if not any_screen_active and self.status.screen_share_active:
                        self.status.screen_share_active = False
                        status_dirty = True

                # 3. Probe call state (~4s cadence)
                if tick % 10 == 0 and self.adapter is not None:
                    try:
                        probe = await self.adapter.probe_call_state(self._page)
                    except Exception:
                        probe = {}
                    if isinstance(probe, dict):
                        if probe.get("callEnded"):
                            self.status.in_call = False
                            self.status.state = "ended"
                            self.status.leave_reason = "remote_ended"
                            self._stopped = True
                            self.emit_meeting_status()
                            self.emit_ended("remote_ended")
                            break
                        prev_in = self.status.in_call
                        new_in = bool(probe.get("inCall", self.status.in_call))
                        new_lobby = bool(probe.get("lobbyWaiting", self.status.lobby_waiting))
                        if new_in != self.status.in_call or new_lobby != self.status.lobby_waiting:
                            self.status.in_call = new_in
                            self.status.lobby_waiting = new_lobby
                            self.status.state = "in_call" if new_in else ("lobby" if new_lobby else "joining")
                            if new_in and not prev_in and self.config is not None and self.config.virtual_camera_avatar:
                                with contextlib.suppress(Exception):
                                    self.status.camera_avatar_active = bool(
                                        await self.adapter.set_camera_enabled(self._page, True)
                                    )
                                await self._push_browser_avatar_state(self._desired_idle_avatar_state(), force=True)
                            status_dirty = True

                if status_dirty:
                    self.emit_meeting_status()
            except asyncio.CancelledError:
                break
            except Exception as exc:
                self.emit_error(f"Media poll error: {exc}", fatal=False)
            await asyncio.sleep(0.4)

    async def handle_join(self, cmd: JoinCommand) -> None:
        # Validate platform and URL strictly against the adapter allowlist.
        adapter: PlatformAdapter
        if cmd.platform:
            found = self.registry.get(cmd.platform)
            if found is None:
                raise ValueError(f"Unknown platform: {cmd.platform}")
            if not found.matches_url(cmd.url):
                raise ValueError(f"URL {cmd.url!r} does not match platform {cmd.platform!r}")
            adapter = found
        else:
            adapter = self.registry.require_for_url(cmd.url)

        # Bind trusted daemon bootstrap environment when present (P1-02 / P1-03).
        env_session_dir = os.environ.get("CALLEGA_SESSION_DIR", "").strip()
        env_profile_dir = os.environ.get("CALLEGA_BOT_PROFILE_DIR", "").strip()
        env_bot_id = os.environ.get("CALLEGA_BOT_ID", "").strip()
        sandbox_enforced_env = os.environ.get("CALLEGA_SANDBOX_ENFORCED", "").strip() == "1"

        out_dir = Path(env_session_dir) if env_session_dir else Path(cmd.out_dir or ".")
        out_dir.mkdir(parents=True, exist_ok=True)

        if env_profile_dir:
            profile_path = Path(env_profile_dir)
            bots_root = profile_path.parent
            bot_id = env_bot_id or profile_path.name
        else:
            bots_root = Path(cmd.bots_root) if cmd.bots_root else (out_dir / "bots")
            bot_id = (cmd.bot_profile_id or env_bot_id or "default").strip() or "default"

        # Fail-closed: forbid weakening strict sandbox policy from inbound IPC (P1-02).
        policy: Optional[SandboxPolicy] = None
        if cmd.sandbox_policy is not None:
            policy = CESandbox.enforce_strict_policy(cmd.sandbox_policy)

        sandbox = CESandbox(bots_root, bot_id, policy=policy, ensure_profile_dir=True)
        profile = sandbox.load_profile()
        if sandbox_enforced_env and not profile.tools:
            raise SandboxViolationError("Effective CE Sandbox allowed_tools intersection is empty")

        meeting_id = cmd.session_id.strip() or adapter.extract_meeting_code(cmd.url)

        # Apply ServiceConfig pass-through (P1-04) without logging secrets.
        cfg_kwargs: dict[str, Any] = {
            "meeting_id": meeting_id,
            "url": cmd.url,
            "platform": adapter.platform_id,
            "guest_name": cmd.guest_name or profile.display_name,
            "bot_id": bot_id,
            "bots_root": str(bots_root),
            "out_dir": str(out_dir),
            "duration_sec": float(cmd.duration_secs) if cmd.duration_secs is not None else None,
            "language": cmd.language,
            "headed": cmd.headed,
            "use_saved_auth": cmd.use_saved_auth,
            "save_participant_wavs": cmd.save_participant_wavs,
            "auto_reply": cmd.auto_reply,
            "dialogue_prompt": cmd.dialogue_prompt or "",
            "tts_voice": profile.voice,
            "virtual_camera_avatar": bool(cmd.virtual_camera_avatar),
            "sandbox_policy": sandbox.policy,
            "service_config": cmd.service_config,
        }
        if cmd.service_config is not None:
            svc = cmd.service_config
            if svc.stt.mode != "local_one_click":
                cfg_kwargs["stt_url"] = _normalize_stt_url(svc.stt.endpoint or "", svc.stt.mode)
            if svc.stt.mode == "cloud_api":
                cfg_kwargs["stt_model"] = "whisper-1"
                cfg_kwargs["stt_api_key"] = (svc.stt.api_key or "").strip() or os.environ.get(
                    "CALLEGA_STT_API_KEY", ""
                ).strip()
            if svc.stt.model and svc.stt.model.strip():
                cfg_kwargs["stt_model"] = svc.stt.model.strip()
            if svc.tts.endpoint and svc.tts.endpoint.strip():
                cfg_kwargs["tts_url"] = _normalize_tts_url(svc.tts.endpoint)
            if svc.tts.voice and svc.tts.voice.strip():
                cfg_kwargs["tts_voice"] = svc.tts.voice.strip()
            if svc.llm.endpoint and svc.llm.endpoint.strip():
                cfg_kwargs["llm_endpoint"] = svc.llm.endpoint.strip()
            if svc.llm.model and svc.llm.model.strip():
                cfg_kwargs["llm_model"] = svc.llm.model.strip()
            if svc.llm.api_key and svc.llm.api_key.strip():
                cfg_kwargs["llm_api_key"] = svc.llm.api_key.strip()

        cfg = MeetingConfig.model_validate(cfg_kwargs)

        self.config = cfg
        self._recent_bot_speech.clear()
        self.adapter = adapter
        self.sandbox = sandbox
        self.store = TranscriptStore(
            out_dir,
            meeting_id=meeting_id,
            url=cfg.url,
            platform_label=adapter.display_name,
        )
        self.wav_archive = ParticipantAudioArchive(out_dir / "participants") if cfg.save_participant_wavs else None
        self.screen_archive = ScreenShareArchive(out_dir)
        self.stt = SttTranscriber(
            stt_url=cfg.stt_url,
            stt_model=cfg.stt_model,
            api_key=cfg.stt_api_key,
            language=cfg.language,
            postprocess_url=cfg.stt_postprocess_url,
        )
        self.tts = TtsClient(tts_url=cfg.tts_url, voice=cfg.tts_voice or profile.voice)
        self._daemon_epoch = cmd.daemon_epoch
        self._room_policy = cmd.room_policy
        self._latched_stop = False

        wake_env = os.environ.get("CALLEGA_WAKE_PHRASES", "").strip()
        if wake_env:
            wake_list = [p.strip() for p in wake_env.split(",") if p.strip()]
        elif "hermes" in (profile.bot_id or "").lower() or "hermes" in (profile.display_name or "").lower():
            wake_list = ["гермес", "hermes"]
        else:
            first_tok = (profile.display_name or "").strip().split()[0].lower() if (profile.display_name or "").strip() else ""
            wake_list = [first_tok] if (first_tok and len(first_tok) >= 4) else ["бот каллега"]

        if cmd.effective_voice is not None:
            self._effective_voice = cmd.effective_voice
            vc_init: Optional[VoiceModeConfig] = cmd.effective_voice.config
            if cmd.effective_voice.suspended:
                self._latched_stop = True
            eff_auto_reply = bool(vc_init.output_enabled and vc_init.activation != "off" and not cmd.effective_voice.suspended)
            if vc_init.wake_phrases:
                wake_list = list(vc_init.wake_phrases)
            eff_require_wake = vc_init.activation == "wake_phrase"
        else:
            vc_init = None
            eff_auto_reply = bool(cfg.auto_reply)
            eff_require_wake = not self._dry_run
            self._effective_voice = EffectiveVoice(
                config=VoiceModeConfig.open_dialogue() if (eff_auto_reply and self._dry_run) else (
                    VoiceModeConfig.on_call(wake_list) if eff_auto_reply else VoiceModeConfig.quiet_secretary()
                ),
                profile_revision=1,
                voice_revision=1,
                suspended=False,
            )

        self.dialogue = DialogueEngine(
            bot_name=cfg.guest_name or profile.display_name,
            platform_name=adapter.display_name,
            system_prompt=cfg.dialogue_prompt,
            sandbox=sandbox,
            llm_endpoint=cfg.llm_endpoint,
            llm_model=cfg.dialogue_model or cfg.llm_model,
            llm_api_key=cfg.llm_api_key,
            llm_caller=self._llm_caller,
            llm_stream_caller=self._llm_stream_caller,
            require_wake=eff_require_wake,
            wake_phrases=wake_list,
            active_dialogue_sec=10.0,
            context_window_sec=30.0,
            voice_config=vc_init,
            self_session_id=meeting_id,
        )
        self.dialogue.set_screen_context_provider(self.screen_archive.recent_context_lines)
        self.proactive = ProactiveColleague(
            llm_endpoint=cfg.llm_endpoint,
            llm_model=cfg.llm_model or cfg.dialogue_model,
            llm_api_key=cfg.llm_api_key,
            llm_caller=self._summary_llm_caller or self._llm_caller,
        )

        self.status = BotStatus(
            meeting_id=meeting_id,
            platform=adapter.platform_id,
            url=adapter.normalize_url(cfg.url),
            state="in_call" if self._dry_run else "joining",
            in_call=self._dry_run,
            lobby_waiting=False,
            mic_muted=True,
            auto_reply=eff_auto_reply,
            dialogue_state="standby" if self._latched_stop else ("listening" if eff_auto_reply else "idle"),
            stt_backend=cfg.stt_model,
            tts_backend=self.tts.voice,
            pid=os.getpid(),
        )
        self._touch_participant(self.dialogue.bot_name, is_bot=True)

        self.emit_ready(str(out_dir))
        if not self._dry_run:
            await self._start_browser_if_needed()
            await self._push_browser_voice_tuning()
            if self.config.virtual_camera_avatar and self._page is not None and self.adapter is not None:
                if self.status.in_call:
                    with contextlib.suppress(Exception):
                        self.status.camera_avatar_active = bool(
                            await self.adapter.set_camera_enabled(self._page, True)
                        )
                await self._push_browser_avatar_state(self._desired_idle_avatar_state())
            if self._page is not None and self._poll_task is None:
                self._poll_task = asyncio.create_task(self._media_poll_loop())
        self.emit_meeting_status()
        init_stage: VoiceStage = "standby" if self._latched_stop else ("listening" if eff_auto_reply else "idle")
        init_reason: VoiceReason = "paused" if self._latched_stop else ("none" if eff_auto_reply else "voice_disabled")
        self.emit_voice_state(init_stage, reason=init_reason, include_effective=True)

    def _remember_bot_speech(self, text: str, ts_ms: int) -> None:
        normalized = normalize_phrase(text)
        if normalized:
            self._recent_bot_speech.append((ts_ms, normalized))

    def _is_fallback_echo(self, speaker: str, kind: SourceKind, text: str, ts_ms: int) -> bool:
        # Low confidence alone must never erase a named participant's speech.
        label = speaker.strip().casefold()
        if not re.fullmatch(r"(?:участник|participant)\s+\d+", label):
            if kind != "unknown" or label not in ("", "участник", "participant", "unknown"):
                return False
        heard = normalize_phrase(text)
        if not heard:
            return False
        tokens = heard.split()
        for spoken_ms, reply in reversed(self._recent_bot_speech):
            if not 0 <= ts_ms - spoken_ms <= 6000:
                continue
            if heard in reply:
                return True
            # Only use fuzzy matching for short fragments, against a single reply.
            if len(tokens) <= 10:
                words = set(reply.split())
                if sum(token in words for token in tokens) / len(tokens) >= 0.7:
                    return True
        return False

    async def ingest_utterance(
        self,
        *,
        speaker: str,
        text: str,
        start_ms: Optional[int] = None,
        end_ms: Optional[int] = None,
        track_id: str = "",
        is_bot: bool = False,
        source: UtteranceSource = "webrtc_stt",
        source_kind: Optional[SourceKind] = None,
        platform_peer_id: Optional[str] = None,
        dialogue_filter_reason: Optional[VoiceReason] = None,
        interrupted: bool = False,
        played_ms: Optional[int] = None,
        confident: Optional[bool] = None,
        trigger_reply: bool = True,
    ) -> Optional[Utterance]:
        """Record and dispatch one turn, or return None for a suppressed fallback echo."""
        self._require_started()
        assert self.store is not None and self.dialogue is not None
        now_ms = int(time.time() * 1000)
        s_ms = start_ms if start_ms is not None else now_ms - 1000
        e_ms = end_ms if end_ms is not None else now_ms
        eff_source_kind = self._classify_source_kind(
            speaker,
            platform_peer_id=platform_peer_id,
            explicit_kind=source_kind,
            confident=confident,
            is_bot=is_bot,
        )
        # WebRTC timestamps are epoch milliseconds. Use capture time, not STT completion.
        ts_ms = e_ms if end_ms is not None or start_ms is None else s_ms
        if eff_source_kind in ("self_bot", "peer_bot"):
            if not interrupted:
                self._remember_bot_speech(text, ts_ms)
        elif self._is_fallback_echo(speaker, eff_source_kind, text, ts_ms):
            return None

        eff_filter_reason = dialogue_filter_reason
        if not is_bot and eff_filter_reason is None:
            if eff_source_kind == "peer_bot":
                eff_filter_reason = "peer_bot"
            elif eff_source_kind in ("unknown", "mixed"):
                eff_filter_reason = "unknown_source"

        self._utt_seq += 1
        stt_backend = (self.stt.last_backend if (self.stt and not is_bot) else None) or None
        utt = Utterance(
            id=self._utt_seq,
            seq=self._utt_seq,
            meeting_id=self.status.meeting_id,
            speaker=speaker,
            text=text,
            start_ms=s_ms,
            end_ms=e_ms,
            track_id=track_id,
            is_bot=is_bot or (eff_source_kind == "peer_bot"),
            source=source,
            stt_backend=stt_backend,
            source_kind=eff_source_kind,
            platform_peer_id=platform_peer_id,
            dialogue_filter_reason=eff_filter_reason,
            interrupted=interrupted,
            played_ms=played_ms,
        )
        turns = self.store.add_segment(
            utt,
            archive_summary=self.wav_archive.summary() if self.wav_archive else None,
        )
        self._touch_participant(
            speaker,
            is_bot=utt.is_bot,
            duration_s=utt.duration_s,
            inc_utterance=True,
        )
        self.status.utterances_count = self.store.segment_count()
        self.status.transcript_lines = turns
        self.emit_utterance(utt)

        if trigger_reply and not is_bot and self.status.auto_reply and not self._latched_stop:
            if eff_source_kind != "human":
                self.emit_voice_state(
                    "listening",
                    reason="peer_bot" if eff_source_kind == "peer_bot" else "unknown_source",
                )
            elif self._use_floor_control():
                self._spawn_dialogue_reply(
                    [(speaker, text)],
                    source_kind=eff_source_kind,
                    platform_peer_id=platform_peer_id,
                    duration_s=utt.duration_s,
                )
            else:
                await self._run_dialogue_reply(
                    [(speaker, text)],
                    source_kind=eff_source_kind,
                    platform_peer_id=platform_peer_id,
                    duration_s=utt.duration_s,
                )
        return utt

    def _spawn_dialogue_reply(
        self,
        turns: list[tuple[str, str]],
        *,
        source_kind: SourceKind = "human",
        platform_peer_id: Optional[str] = None,
        duration_s: Optional[float] = None,
    ) -> None:
        if self._active_reply_task is not None and not self._active_reply_task.done():
            self._active_reply_task.cancel()
        self._active_reply_task = asyncio.create_task(
            self._run_dialogue_reply(
                turns,
                source_kind=source_kind,
                platform_peer_id=platform_peer_id,
                duration_s=duration_s,
            )
        )

    async def _synthesize_sentence(self, text: str, voice: str = "") -> tuple[bytes, str]:
        assert self.tts is not None
        eff_voice = (voice or self.tts.voice).strip()
        if self._tts_synthesizer is not None:
            return await asyncio.to_thread(self._tts_synthesizer, text, eff_voice)
        if not self._dry_run:
            return await asyncio.to_thread(self.tts.synthesize, text, voice=eff_voice)
        return b"", "dry_run"

    async def _play_wav_chunk(
        self,
        wav_bytes: bytes,
        sentence: str,
        chunk_index: int,
        *,
        cancel_ev: threading.Event,
        warmup_sec: float = 0.04,
    ) -> tuple[bool, int]:
        """Play one synthesized WAV sentence chunk via audio_sink or WebAudio micBus with 2-phase barge-in."""
        t_chunk_start = time.perf_counter()
        if cancel_ev.is_set() or self._stopped:
            return True, 0
        if self._audio_sink is not None:
            self._remember_bot_speech(sentence, int(time.time() * 1000))
            res = self._audio_sink(wav_bytes, sentence, chunk_index)
            if asyncio.iscoroutine(res):
                await res
            played = int((time.perf_counter() - t_chunk_start) * 1000)
            return cancel_ev.is_set(), played
        if self._page is None or not wav_bytes:
            return cancel_ev.is_set(), 0
        b64 = base64.b64encode(wav_bytes).decode("ascii")
        max_dur = 0.0
        played_frames = []
        for fr in iter_live_frames(self._page):
            try:
                res = await fr.evaluate(
                    "([b, w]) => window.__callegaPlayWav ? window.__callegaPlayWav(b, {warmupSec: w}) : null",
                    [b64, float(warmup_sec)],
                )
                if isinstance(res, dict) and res.get("ok"):
                    if not played_frames:
                        self._remember_bot_speech(sentence, int(time.time() * 1000))
                    played_frames.append(fr)
                    max_dur = max(max_dur, float(res.get("durationSec") or 0.0))
            except Exception:
                continue
        if not played_frames:
            return cancel_ev.is_set(), 0

        started_play = time.monotonic()
        deadline = started_play + max(max_dur + 1.0, 0.8)
        barge_enabled = self._barge_in_enabled()
        barge_ms = self._barge_in_threshold_ms()
        all_frames = list(iter_live_frames(self._page))
        interrupted = False
        while not self._stopped and self._is_speaking and not cancel_ev.is_set() and time.monotonic() < deadline:
            if barge_enabled and (time.monotonic() - started_play) >= 0.15:
                human_interrupt = False
                for fr in all_frames:
                    try:
                        if await fr.evaluate("([ms]) => window.__callegaIsRemoteSpeaking ? window.__callegaIsRemoteSpeaking(ms) : false", [barge_ms]):
                            human_interrupt = True
                            break
                    except Exception:
                        continue
                if human_interrupt:
                    await self._cancel_active_speech("barge_in", emit_barge_in_metrics=True)
                    interrupted = True
                    break
            still_speaking = False
            for fr in played_frames:
                try:
                    if await fr.evaluate("() => window.__callegaIsSpeaking ? window.__callegaIsSpeaking() : false"):
                        still_speaking = True
                        break
                except Exception:
                    continue
            if not still_speaking:
                break
            await asyncio.sleep(0.05)
        played = int((time.perf_counter() - t_chunk_start) * 1000)
        return interrupted or cancel_ev.is_set(), played

    async def _run_dialogue_reply(
        self,
        turns: list[tuple[str, str]],
        *,
        source_kind: SourceKind = "human",
        platform_peer_id: Optional[str] = None,
        duration_s: Optional[float] = None,
    ) -> None:
        assert self.dialogue is not None
        t_turn_start = time.perf_counter()
        decision = self.dialogue.evaluate_turn(
            turns,
            source_kind=source_kind,
            platform_peer_id=platform_peer_id,
            duration_s=duration_s,
        )
        if not decision.should_reply and not decision.canned_reply:
            if source_kind == "human" and decision.reason not in ("echo", "paused"):
                self.dialogue._record_and_build_context(turns)
            self.status.dialogue_standby = self.dialogue.standby
            next_stage: VoiceStage = "standby" if self.dialogue.standby else ("listening" if self.status.auto_reply else "idle")
            self.emit_voice_state(next_stage, reason=decision.reason)
            return

        turn_id = f"turn_{uuid.uuid4().hex[:10]}"
        self._active_turn_id = turn_id
        _gen, cancel_ev = self.dialogue.begin_generation()
        self._active_cancel_event = cancel_ev

        # Phase 1: Floor intent reservation BEFORE calling LLM
        await self._push_browser_avatar_state("thinking")
        self.emit_voice_state("waiting_floor", reason="none", turn_id=turn_id)
        intent_kind: FloorIntentKind = decision.intent_kind or "open"
        reservation_id = await self._acquire_floor_intent(
            turn_id,
            decision.speaker_key or "unknown",
            intent_kind,
            addressed_bot_id=decision.addressed_bot_id,
        )
        if reservation_id is None:
            self.emit_voice_state("listening", reason="floor_busy", turn_id=turn_id)
            await self._push_browser_avatar_state(self._desired_idle_avatar_state())
            return

        # Phase 2: Streaming LLM -> sentence-level streaming TTS -> WebAudio pipeline
        self.status.dialogue_state = "thinking"
        self.emit_dialogue_state()
        self.emit_voice_state("generating", reason="none", turn_id=turn_id)
        await self._push_browser_avatar_state("thinking")

        loop = asyncio.get_running_loop()
        sentence_q: asyncio.Queue[Optional[tuple[str, str]]] = asyncio.Queue()
        producer_err: list[Exception] = []

        def _producer() -> None:
            try:
                assert self.dialogue is not None
                for sent, tag in self.dialogue.stream_reply_to_turns(
                    turns,
                    cancel_event=cancel_ev,
                    commit_history=False,
                    source_kind=source_kind,
                    platform_peer_id=platform_peer_id,
                    duration_s=duration_s,
                    pre_evaluated=decision,
                ):
                    if cancel_ev.is_set():
                        break
                    loop.call_soon_threadsafe(sentence_q.put_nowait, (sent, tag))
            except Exception as exc:
                producer_err.append(exc)
            finally:
                loop.call_soon_threadsafe(sentence_q.put_nowait, None)

        prod_thread = threading.Thread(target=_producer, name=f"callega-llm-{turn_id}", daemon=True)
        prod_thread.start()

        # Sentence-level prefetch TTS: synthesize chunk N+1 while chunk N plays
        tts_q: asyncio.Queue[Optional[tuple[int, str, bytes, str]]] = asyncio.Queue(maxsize=2)
        vc = self._voice_config()
        stream_tts_enabled = True if vc is None else bool(vc.speech.stream_tts)

        async def _tts_worker() -> None:
            idx = 0
            buffered: list[str] = []
            try:
                while True:
                    item = await sentence_q.get()
                    if item is None:
                        if buffered and not cancel_ev.is_set():
                            joined_buf = " ".join(buffered)
                            wav_b, tts_backend = await self._synthesize_sentence(joined_buf)
                            await tts_q.put((idx, joined_buf, wav_b, tts_backend))
                        break
                    if cancel_ev.is_set():
                        continue
                    sent_text, _llm_tag = item
                    if not stream_tts_enabled:
                        buffered.append(sent_text)
                        continue
                    wav_b, tts_backend = await self._synthesize_sentence(sent_text)
                    if cancel_ev.is_set():
                        continue
                    await tts_q.put((idx, sent_text, wav_b, tts_backend))
                    idx += 1
            finally:
                await tts_q.put(None)

        tts_task = asyncio.create_task(_tts_worker())
        lease: Optional[FloorLease] = None
        renew_task: Optional[asyncio.Task[Any]] = None
        actually_spoken: list[str] = []
        was_interrupted = False
        total_played_ms = 0
        mic_unmuted = False

        try:
            while True:
                chunk = await tts_q.get()
                if chunk is None:
                    break
                if cancel_ev.is_set() or self._stopped:
                    was_interrupted = True
                    break
                idx, sent_text, wav_bytes, tts_backend = chunk
                if lease is None:
                    lease = await self._acquire_floor_lease(turn_id, reservation_id)
                    if lease is None:
                        cancel_ev.set()
                        self.emit_voice_state("listening", reason="floor_busy", turn_id=turn_id)
                        break
                    renew_task = asyncio.create_task(self._floor_renew_loop(lease, cancel_ev))
                    await self._open_browser_mic_gate(lease)
                    if self._page is not None and self.adapter is not None and wav_bytes:
                        await self.adapter.set_mic_muted(self._page, False)
                        mic_unmuted = True
                    self._is_speaking = True
                    ttfa_ms = int((time.perf_counter() - t_turn_start) * 1000)
                    self.status.last_speech_end_to_first_audio_ms = float(ttfa_ms)
                    self.status.dialogue_state = "speaking"
                    self.emit_dialogue_state(speech_end_to_first_audio_ms=ttfa_ms)
                    self.emit_voice_state("speaking", reason="none", turn_id=turn_id, speech_end_to_first_audio_ms=ttfa_ms)
                    await self._push_browser_avatar_state("speaking")

                self.status.tts_backend = tts_backend
                echo_sigs = compute_echo_signatures(sent_text)
                self.emit_speech_progress(
                    turn_id,
                    lease.fence,
                    idx,
                    "started",
                    total_played_ms,
                    echo_signatures=echo_sigs,
                )
                self.dialogue.record_spoken(sent_text)
                chunk_interrupted, chunk_played_ms = await self._play_wav_chunk(
                    wav_bytes,
                    sent_text,
                    idx,
                    cancel_ev=cancel_ev,
                    warmup_sec=0.04 if idx == 0 else 0.015,
                )
                total_played_ms += chunk_played_ms
                actually_spoken.append(sent_text)
                if chunk_interrupted:
                    was_interrupted = True
                    self.emit_speech_progress(
                        turn_id,
                        lease.fence,
                        idx,
                        "interrupted",
                        total_played_ms,
                        echo_signatures=echo_sigs,
                    )
                    break
                self.emit_speech_progress(
                    turn_id,
                    lease.fence,
                    idx,
                    "completed",
                    total_played_ms,
                    echo_signatures=echo_sigs,
                )
        finally:
            cancel_ev.set()
            if renew_task is not None:
                renew_task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await renew_task
            if not tts_task.done():
                tts_task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await tts_task
            if mic_unmuted and self._page is not None and self.adapter is not None:
                with contextlib.suppress(Exception):
                    await self.adapter.set_mic_muted(self._page, True)
            self._is_speaking = False
            await self._release_floor_lease(lease, "interrupted" if was_interrupted else "completed")
            if self._active_cancel_event is cancel_ev:
                self._active_cancel_event = None
            if self._active_turn_id == turn_id:
                self._active_turn_id = None

        if producer_err and not actually_spoken:
            self.emit_error(f"Dialogue LLM error: {producer_err[0]}", fatal=False)
        if actually_spoken:
            joined_spoken = " ".join(actually_spoken)
            await self.ingest_utterance(
                speaker=self.dialogue.bot_name,
                text=joined_spoken,
                track_id="tts-out",
                is_bot=True,
                source="bot_dialogue",
                source_kind="self_bot",
                interrupted=was_interrupted,
                played_ms=total_played_ms,
                trigger_reply=False,
            )
        self.status.dialogue_standby = self.dialogue.standby
        final_dlg = "standby" if (self.dialogue.standby or self._latched_stop) else ("listening" if self.status.auto_reply else "idle")
        self.status.dialogue_state = final_dlg
        self.emit_dialogue_state()
        final_stage: VoiceStage = "standby" if (self.dialogue.standby or self._latched_stop) else ("listening" if self.status.auto_reply else "idle")
        self.emit_voice_state(final_stage, reason="cancelled" if was_interrupted else "none", turn_id=turn_id)
        await self._push_browser_avatar_state(self._desired_idle_avatar_state())

    async def handle_say(self, cmd: SayCommand) -> None:
        started = time.perf_counter()
        self._require_started()
        assert self.sandbox is not None and self.tts is not None and self.dialogue is not None
        self.sandbox.assert_tool_allowed("meeting_say")
        text = (cmd.text or "").strip()
        if not text:
            raise ValueError("'say' command requires non-empty 'text'")
        voice = (cmd.voice or self.tts.voice).strip()
        turn_id = (cmd.turn_id or f"say_{uuid.uuid4().hex[:8]}").strip()
        lease: Optional[FloorLease] = None
        if cmd.reservation_id and self._use_floor_control():
            lease = await self._acquire_floor_lease(turn_id, cmd.reservation_id)
            if lease is None:
                dur_ms = int((time.perf_counter() - started) * 1000)
                self.emit_command_result(
                    request_id=cmd.request_id,
                    ok=False,
                    error="Floor lease denied for say",
                    error_code="floor_busy",
                    duration_ms=dur_ms,
                )
                return
        vc = self._voice_config()
        chunks = split_spoken_sentences(text) if (vc is None or vc.speech.stream_tts) else [text]
        if not chunks:
            chunks = [text]
        backend = "dry_run"
        cancel_ev = threading.Event()
        self._active_cancel_event = cancel_ev
        total_played_ms = 0
        was_interrupted = False
        mic_unmuted = False
        try:
            if lease is not None:
                await self._open_browser_mic_gate(lease)
            for idx, sent in enumerate(chunks):
                if cancel_ev.is_set():
                    was_interrupted = True
                    break
                wav_bytes, backend = await self._synthesize_sentence(sent, voice=voice)
                if idx == 0 and self._page is not None and wav_bytes and self.adapter is not None:
                    await self.adapter.set_mic_muted(self._page, False)
                    mic_unmuted = True
                self._is_speaking = True
                if idx == 0:
                    await self._push_browser_avatar_state("speaking")
                echo_sigs = compute_echo_signatures(sent)
                fence = lease.fence if lease is not None else 0
                self.emit_speech_progress(
                    turn_id,
                    fence,
                    idx,
                    "started",
                    total_played_ms,
                    request_id=cmd.request_id,
                    echo_signatures=echo_sigs,
                )
                interrupted, played_ms = await self._play_wav_chunk(
                    wav_bytes,
                    sent,
                    idx,
                    cancel_ev=cancel_ev,
                    warmup_sec=0.04 if idx == 0 else 0.015,
                )
                total_played_ms += played_ms
                if interrupted:
                    was_interrupted = True
                    self.emit_speech_progress(
                        turn_id,
                        fence,
                        idx,
                        "interrupted",
                        total_played_ms,
                        request_id=cmd.request_id,
                        echo_signatures=echo_sigs,
                    )
                    break
                self.emit_speech_progress(
                    turn_id,
                    fence,
                    idx,
                    "completed",
                    total_played_ms,
                    request_id=cmd.request_id,
                    echo_signatures=echo_sigs,
                )
        finally:
            if mic_unmuted and self._page is not None and self.adapter is not None:
                with contextlib.suppress(Exception):
                    await self.adapter.set_mic_muted(self._page, True)
            self._is_speaking = False
            await self._push_browser_avatar_state(self._desired_idle_avatar_state())
            await self._release_floor_lease(lease, "interrupted" if was_interrupted else "completed")
            if self._active_cancel_event is cancel_ev:
                self._active_cancel_event = None

        self.status.tts_backend = backend
        self.dialogue.record_spoken(text)
        await self.ingest_utterance(
            speaker=self.dialogue.bot_name,
            text=text,
            track_id="tts-out",
            is_bot=True,
            source="bot_say",
            source_kind="self_bot",
            interrupted=was_interrupted,
            played_ms=total_played_ms,
            trigger_reply=False,
        )
        dur_ms = int((time.perf_counter() - started) * 1000)
        self.emit_command_result(request_id=cmd.request_id, ok=True, duration_ms=dur_ms)

    async def handle_set_mic_muted(self, cmd: SetMicMutedCommand) -> None:
        started = time.perf_counter()
        self._require_started()
        self.status.mic_muted = bool(cmd.muted)
        if self._page is not None and self.adapter is not None:
            await self.adapter.set_mic_muted(self._page, self.status.mic_muted)
        dur_ms = int((time.perf_counter() - started) * 1000)
        self.emit_command_result(request_id=cmd.request_id, ok=True, duration_ms=dur_ms)

    async def handle_set_dialogue(self, cmd: SetDialogueCommand) -> None:
        started = time.perf_counter()
        self._require_started()
        assert self.dialogue is not None
        self.status.auto_reply = bool(cmd.enabled)
        self.dialogue.update_config(
            system_prompt=cmd.system_prompt,
            model=cmd.model,
            standby=cmd.standby,
        )
        if cmd.voice and self.tts is not None:
            self.tts.voice = cmd.voice.strip()
        self.status.dialogue_standby = self.dialogue.standby
        if not self.status.auto_reply:
            self.status.dialogue_state = "idle"
        elif self.dialogue.standby:
            self.status.dialogue_state = "standby"
        else:
            self.status.dialogue_state = "listening"
        self.emit_dialogue_state()
        await self._push_browser_avatar_state(self._desired_idle_avatar_state())
        dur_ms = int((time.perf_counter() - started) * 1000)
        self.emit_command_result(request_id=cmd.request_id, ok=True, duration_ms=dur_ms)

    async def handle_capture_screen_now(self, cmd: CaptureScreenNowCommand) -> None:
        started = time.perf_counter()
        self._require_started()
        assert self.sandbox is not None and self.screen_archive is not None
        self.sandbox.assert_tool_allowed("screen_read")
        raw_image = cmd.image_base64 or cmd.data_url
        presenter = (cmd.presenter or "Screen Share").strip()
        title = (cmd.title or "").strip()

        if raw_image is None and self._page is not None:
            for fr in iter_live_frames(self._page):
                try:
                    res = await fr.evaluate("() => window.__callegaDrainScreens ? window.__callegaDrainScreens({force: true}) : null")
                    if isinstance(res, dict) and res.get("frames"):
                        first = res["frames"][0]
                        raw_image = first.get("dataUrl")
                        presenter = first.get("presenter") or presenter
                        title = first.get("title") or title
                        break
                except Exception:
                    continue

        if raw_image is None:
            self.status.screen_share_active = False
            dur_ms = int((time.perf_counter() - started) * 1000)
            self.emit_command_result(request_id=cmd.request_id, ok=True, duration_ms=dur_ms)
            return

        rec = self.screen_archive.ingest_frame(raw_image, presenter=presenter, title=title)
        if not rec.get("ok"):
            raise RuntimeError(str(rec.get("error") or "screen capture failed"))
        frame: ScreenFrame = self.screen_archive.record_to_frame(rec)
        self.status.screen_share_active = True
        self.status.screen_presenter = frame.presenter
        self.status.screens_count = int(self.screen_archive.summary()["uniqueFrames"])
        self.emit_screen_frame(frame)
        dur_ms = int((time.perf_counter() - started) * 1000)
        self.emit_command_result(request_id=cmd.request_id, ok=True, duration_ms=dur_ms)

    async def handle_flush_tracks(self, cmd: FlushTracksCommand) -> None:
        started = time.perf_counter()
        self._require_started()
        assert self.sandbox is not None
        self.sandbox.assert_tool_allowed("meeting_read")
        if self._page is not None:
            await flush_all_tracks_across_frames(self._page)
        if cmd.utterance and isinstance(cmd.utterance, dict):
            u = cmd.utterance
            raw_sk = u.get("source_kind")
            await self.ingest_utterance(
                speaker=str(u.get("speaker") or "Участник"),
                text=str(u.get("text") or ""),
                start_ms=u.get("start_ms"),
                end_ms=u.get("end_ms"),
                source_kind=raw_sk if raw_sk in ("self_bot", "peer_bot", "human", "unknown", "mixed") else None,
                platform_peer_id=u.get("platform_peer_id"),
                confident=u.get("confident"),
            )
        dur_ms = int((time.perf_counter() - started) * 1000)
        self.emit_command_result(request_id=cmd.request_id, ok=True, duration_ms=dur_ms)

    async def handle_configure_voice(self, cmd: ConfigureVoiceCommand) -> None:
        started = time.perf_counter()
        self._require_started()
        assert self.dialogue is not None
        cur_rev = self._current_voice_revision()
        if cmd.expected_voice_revision < cur_rev:
            dur_ms = int((time.perf_counter() - started) * 1000)
            self.emit_command_result(
                request_id=cmd.request_id,
                ok=False,
                error=f"stale voice revision {cmd.expected_voice_revision} < {cur_rev}",
                error_code="voice_revision_conflict",
                voice_revision=cur_rev,
                duration_ms=dur_ms,
            )
            return
        self._effective_voice = cmd.effective_voice
        vc = cmd.effective_voice.config
        self._latched_stop = bool(cmd.effective_voice.suspended)
        self.dialogue.apply_voice_config(vc)
        self.status.auto_reply = bool(vc.output_enabled and vc.activation != "off" and not self._latched_stop)
        if not self.status.auto_reply:
            await self._cancel_active_speech("configure_voice")
        self.status.dialogue_state = "standby" if self._latched_stop else ("listening" if self.status.auto_reply else "idle")
        await self._push_browser_voice_tuning()
        await self._push_browser_avatar_state(self._desired_idle_avatar_state())
        self.emit_dialogue_state()
        stage: VoiceStage = "standby" if self._latched_stop else ("listening" if self.status.auto_reply else "idle")
        reason: VoiceReason = "paused" if self._latched_stop else ("none" if self.status.auto_reply else "voice_disabled")
        self.emit_voice_state(stage, reason=reason, request_id=cmd.request_id, include_effective=True)
        dur_ms = int((time.perf_counter() - started) * 1000)
        self.emit_command_result(
            request_id=cmd.request_id,
            ok=True,
            voice_revision=self._current_voice_revision(),
            duration_ms=dur_ms,
        )

    async def handle_query_voice(self, cmd: QueryVoiceCommand) -> None:
        started = time.perf_counter()
        self._require_started()
        self.emit_voice_state(
            self._voice_stage,
            reason=self._voice_reason,
            request_id=cmd.request_id,
            include_effective=True,
        )
        dur_ms = int((time.perf_counter() - started) * 1000)
        self.emit_command_result(
            request_id=cmd.request_id,
            ok=True,
            voice_revision=self._current_voice_revision(),
            duration_ms=dur_ms,
        )

    async def handle_voice_stop(self, cmd: VoiceStopCommand) -> None:
        started = time.perf_counter()
        self._require_started()
        self._latched_stop = True
        if self._effective_voice is not None:
            self._effective_voice.suspended = True
        self.status.auto_reply = False
        latency_ms = await self._cancel_active_speech(cmd.reason or "voice_stop", emit_barge_in_metrics=True)
        await self._release_floor_lease(self._active_lease, cmd.reason or "voice_stop")
        self.status.dialogue_state = "standby"
        await self._push_browser_avatar_state(self._desired_idle_avatar_state())
        self.emit_dialogue_state(barge_in_stop_latency_ms=int(round(latency_ms)))
        self.emit_voice_state("standby", reason="paused", request_id=cmd.request_id, include_effective=True)
        dur_ms = int((time.perf_counter() - started) * 1000)
        self.emit_command_result(
            request_id=cmd.request_id,
            ok=True,
            voice_revision=self._current_voice_revision(),
            duration_ms=dur_ms,
        )

    async def handle_room_roster(self, cmd: RoomRosterCommand) -> None:
        if self._daemon_epoch and cmd.daemon_epoch and cmd.daemon_epoch != self._daemon_epoch:
            return
        if cmd.roster_rev < self._roster_rev:
            return
        self._roster_rev = cmd.roster_rev
        self._room_roster = list(cmd.bots)
        if self.dialogue is not None:
            self.dialogue.set_room_roster(self._room_roster)
        await self._push_browser_roster()

    async def handle_floor_intent_result(self, cmd: FloorIntentResultCommand) -> None:
        fut = self._pending_intents.pop(cmd.turn_id, None)
        if fut is not None and not fut.done():
            fut.set_result(cmd)

    async def handle_floor_result(self, cmd: FloorResultCommand) -> None:
        fut = self._pending_floors.pop(cmd.nonce, None)
        if fut is not None and not fut.done():
            fut.set_result(cmd)

    async def handle_floor_revoke(self, cmd: FloorRevokeCommand) -> None:
        if self._daemon_epoch and cmd.daemon_epoch and cmd.daemon_epoch != self._daemon_epoch:
            return
        active = self._active_lease
        if active is not None and (active.lease_id == cmd.lease_id or cmd.fence >= active.fence):
            await self._cancel_active_speech("floor_revoke", emit_barge_in_metrics=True)
            await self._release_floor_lease(active, cmd.reason or "floor_revoke")

    async def handle_room_echo_hint(self, cmd: RoomEchoHintCommand) -> None:
        if self._daemon_epoch and cmd.daemon_epoch and cmd.daemon_epoch != self._daemon_epoch:
            return
        if self.dialogue is not None and cmd.signatures:
            self.dialogue.record_room_echo_hint(cmd.signatures, ttl_ms=cmd.ttl_ms)

    async def handle_leave(self, cmd: LeaveCommand) -> None:
        started = time.perf_counter()
        reason = (cmd.reason or "client_request").strip()
        await self._cancel_active_speech("leave")
        await self._release_floor_lease(self._active_lease, "leave")
        if self._active_reply_task is not None and not self._active_reply_task.done():
            self._active_reply_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._active_reply_task
        if self._page is not None:
            with contextlib.suppress(Exception):
                await flush_all_tracks_across_frames(self._page)
        await self._close_browser()
        self.status.in_call = False
        self.status.lobby_waiting = False
        self.status.state = "ended"
        self.status.leave_reason = reason
        self._stopped = True
        dur_ms = int((time.perf_counter() - started) * 1000)
        self.emit_command_result(request_id=cmd.request_id, ok=True, duration_ms=dur_ms)
        self.emit_ended(reason)

    async def handle_ping(self, cmd: PingCommand) -> None:
        self.emit_pong(request_id=cmd.request_id)

    async def dispatch_command(self, cmd: WorkerCommandUnion) -> None:
        if isinstance(cmd, JoinCommand):
            await self.handle_join(cmd)
        elif isinstance(cmd, SayCommand):
            await self.handle_say(cmd)
        elif isinstance(cmd, SetMicMutedCommand):
            await self.handle_set_mic_muted(cmd)
        elif isinstance(cmd, SetDialogueCommand):
            await self.handle_set_dialogue(cmd)
        elif isinstance(cmd, CaptureScreenNowCommand):
            await self.handle_capture_screen_now(cmd)
        elif isinstance(cmd, FlushTracksCommand):
            await self.handle_flush_tracks(cmd)
        elif isinstance(cmd, ConfigureVoiceCommand):
            await self.handle_configure_voice(cmd)
        elif isinstance(cmd, QueryVoiceCommand):
            await self.handle_query_voice(cmd)
        elif isinstance(cmd, VoiceStopCommand):
            await self.handle_voice_stop(cmd)
        elif isinstance(cmd, RoomRosterCommand):
            await self.handle_room_roster(cmd)
        elif isinstance(cmd, FloorIntentResultCommand):
            await self.handle_floor_intent_result(cmd)
        elif isinstance(cmd, FloorResultCommand):
            await self.handle_floor_result(cmd)
        elif isinstance(cmd, FloorRevokeCommand):
            await self.handle_floor_revoke(cmd)
        elif isinstance(cmd, RoomEchoHintCommand):
            await self.handle_room_echo_hint(cmd)
        elif isinstance(cmd, LeaveCommand):
            await self.handle_leave(cmd)
        elif isinstance(cmd, PingCommand):
            await self.handle_ping(cmd)

    def _parse_line(self, raw_line: str) -> Optional[WorkerCommandUnion]:
        line = (raw_line or "").strip()
        if not line:
            return None
        request_id: Optional[str] = None
        try:
            obj = json.loads(line)
            if isinstance(obj, dict) and obj.get("request_id") is not None:
                request_id = str(obj["request_id"])
            return IpcCommand.model_validate(obj)
        except (ValueError, ValidationError) as exc:
            # Pydantic's default message includes input_value, possibly a provider key.
            detail = f"{exc.error_count()} validation error(s)" if isinstance(exc, ValidationError) else str(exc)
            msg = f"Invalid IPC command: {detail}"
            self.emit_error(msg, fatal=False)
            if request_id is not None:
                self.emit_command_result(request_id=request_id, ok=False, error=msg)
            return None

    async def _execute_command(self, cmd: WorkerCommandUnion) -> None:
        started = time.perf_counter()
        cmd_request_id: Optional[str] = getattr(cmd, "request_id", None)
        try:
            await self.dispatch_command(cmd)
        except SandboxViolationError as exc:
            dur_ms = int((time.perf_counter() - started) * 1000)
            is_join = isinstance(cmd, JoinCommand)
            self.emit_error(str(exc), fatal=is_join)
            if not is_join:
                self.emit_command_result(
                    request_id=cmd_request_id,
                    ok=False,
                    error=str(exc),
                    duration_ms=dur_ms,
                )
            else:
                self._stopped = True
        except Exception as exc:
            dur_ms = int((time.perf_counter() - started) * 1000)
            is_join = isinstance(cmd, JoinCommand)
            self.emit_error(str(exc), fatal=is_join)
            if not is_join:
                self.emit_command_result(
                    request_id=cmd_request_id,
                    ok=False,
                    error=str(exc),
                    duration_ms=dur_ms,
                )
            else:
                self._stopped = True

    async def process_line(self, raw_line: str) -> None:
        cmd = self._parse_line(raw_line)
        if cmd is None:
            return
        await self._execute_command(cmd)

    async def run_stream(self, in_stream: TextIO) -> int:
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[Optional[str]] = asyncio.Queue()

        def _reader() -> None:
            try:
                while True:
                    line = in_stream.readline()
                    if not line:
                        break
                    loop.call_soon_threadsafe(queue.put_nowait, line)
            finally:
                loop.call_soon_threadsafe(queue.put_nowait, None)

        reader_thread = threading.Thread(target=_reader, name="callega-ipc-stdin", daemon=True)
        reader_thread.start()

        bg_tasks: set[asyncio.Task[Any]] = set()
        try:
            while not self._stopped:
                line = await queue.get()
                if line is None:
                    break
                cmd = self._parse_line(line)
                if cmd is None:
                    continue
                # Commands that await async daemon IPC (e.g. say with floor reservation) must not block stdin reads
                if isinstance(cmd, SayCommand) and cmd.reservation_id and self._use_floor_control():
                    t = asyncio.create_task(self._execute_command(cmd))
                    bg_tasks.add(t)
                    t.add_done_callback(bg_tasks.discard)
                else:
                    await self._execute_command(cmd)
                if self._stopped:
                    break
        finally:
            if bg_tasks:
                for t in list(bg_tasks):
                    if self._stopped:
                        t.cancel()
                with contextlib.suppress(Exception):
                    await asyncio.gather(*list(bg_tasks), return_exceptions=True)
            await self._close_browser()
        return 0


def main(argv: Optional[list[str]] = None) -> int:
    """CLI entry point ``callega-worker = callega_core.runner:main``."""
    parser = argparse.ArgumentParser(
        prog="callega-worker",
        description="Callega Python WebRTC Worker (JSONL stdin/stdout IPC sidecar)",
    )
    parser.add_argument("--dry-run", action="store_true", help="Run IPC loop without launching Chromium")
    args = parser.parse_args(argv)
    runner = BotSessionRunner(out_stream=sys.stdout, dry_run=args.dry_run)
    return asyncio.run(runner.run_stream(sys.stdin))


if __name__ == "__main__":
    raise SystemExit(main())
