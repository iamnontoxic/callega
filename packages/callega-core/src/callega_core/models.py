"""Typed Pydantic models for Callega Core domain state and JSONL IPC envelopes."""

from __future__ import annotations

import os
import time
from datetime import datetime, timezone
from typing import Annotated, Any, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, model_validator

PlatformId = Literal["google_meet", "yandex_telemost", "zoom_web", "teams_web", "jitsi"]
MeetingMode = Literal["transcribe", "dialogue", "realtime"]
MeetingState = Literal["joining", "lobby", "in_call", "leaving", "ended", "error"]
DialogueState = Literal["idle", "listening", "thinking", "speaking", "barge_in", "standby"]
UtteranceSource = Literal["webrtc_stt", "dom_caption", "bot_say", "bot_dialogue"]
LogLevel = Literal["trace", "debug", "info", "warn", "error"]
PriorityLevel = Literal["high", "medium", "low"]

# Voice Mode v1 & Room Floor Control constants (aligned with callega_protocol::voice)
VOICE_SCHEMA_VERSION = 1
IPC_VOICE_VERSION = 1
REQUIRED_VOICE_CAPABILITIES: tuple[str, ...] = (
    "room_floor_v1",
    "mic_watchdog_v1",
    "source_identity_v1",
)

VoicePresetId = Literal["quiet_secretary", "on_call", "open_dialogue", "custom"]
VoiceActivationMode = Literal["off", "wake_phrase", "open"]
EotMode = Literal["semantic", "silence"]
BackchannelPolicy = Literal["balanced", "strong", "off"]
BargeInSensitivity = Literal["low", "balanced", "high"]
CrossTalkPolicy = Literal["strict"]
ResponseStyle = Literal["concise_dialogue", "structured_notes", "detailed"]
ThinkingPolicy = Literal["off", "provider_default"]
RoomRole = Literal["passive", "wake_only", "open_owner"]
SourceKind = Literal["self_bot", "peer_bot", "human", "unknown", "mixed"]
TrackEvidence = Literal["platform_peer", "inferred", "name_only", "none"]
FloorIntentKind = Literal["wake", "follow_up", "open"]
SpeechPhase = Literal["started", "completed", "interrupted", "failed"]
VoiceStage = Literal[
    "idle",
    "standby",
    "listening",
    "collecting",
    "waiting_floor",
    "generating",
    "speaking",
    "interrupted",
    "degraded",
]
VoiceReason = Literal[
    "voice_disabled",
    "paused",
    "waiting_wake",
    "window_expired",
    "unknown_source",
    "peer_bot",
    "echo",
    "backchannel",
    "incomplete_turn",
    "floor_busy",
    "floor_lost",
    "cancelled",
    "voice_backpressure",
    "voice_dependency_unavailable",
    "thinking_off_unavailable",
    "none",
]

IpcCommandName = Literal[
    "join",
    "say",
    "set_mic_muted",
    "set_dialogue",
    "capture_screen_now",
    "flush_tracks",
    "leave",
    "ping",
    "configure_voice",
    "query_voice",
    "voice_stop",
    "room_roster",
    "floor_intent_result",
    "floor_result",
    "floor_revoke",
    "room_echo_hint",
]
IpcEventName = Literal[
    "ready",
    "meeting_status",
    "utterance",
    "screen_frame",
    "audio_levels",
    "dialogue_state",
    "command_result",
    "log",
    "error",
    "ended",
    "pong",
    "source_snapshot",
    "voice_activity",
    "floor_intent",
    "floor_request",
    "floor_renew",
    "floor_release",
    "speech_progress",
    "voice_state",
]

# Canonical CE Sandbox tool names (100% aligned with Rust DEFAULT_SANDBOX_TOOLS).
DEFAULT_ALLOWED_TOOLS: tuple[str, ...] = (
    "meeting_read",
    "meeting_say",
    "screen_read",
    "summary_create",
)

DEFAULT_ALLOWED_PROFILE_FILES: tuple[str, ...] = (
    "bot.yaml",
    "instructions.md",
    "tools.json",
)

DEFAULT_SAFE_ENV_KEYS: tuple[str, ...] = (
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "CALLEGA_BOT_ID",
    "CALLEGA_SANDBOX",
    "CALLEGA_SANDBOX_ENFORCED",
    "CALLEGA_STT_URL",
    "CALLEGA_STT_MODEL",
    "CALLEGA_STT_POSTPROCESS_URL",
    "CALLEGA_TTS_URL",
    "CALLEGA_TTS_VOICE",
    "CALLEGA_LLM_ENDPOINT",
    "CALLEGA_LLM_MODEL",
)


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def ms_to_utc_iso(ts_ms: int) -> str:
    if ts_ms <= 0:
        return utc_now_iso()
    dt = datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc)
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


class SttServiceConfig(BaseModel):
    model_config = ConfigDict(extra="ignore")

    mode: str = "local_one_click"
    endpoint: Optional[str] = None
    model: Optional[str] = None
    provider: Optional[str] = None
    api_key: Optional[str] = Field(default=None, repr=False, exclude=True)
    language_omitted_for_gigaam: bool = True


class TtsServiceConfig(BaseModel):
    model_config = ConfigDict(extra="ignore")

    mode: str = "local_one_click"
    endpoint: Optional[str] = None
    voice: str = "ru_m5"


class LlmServiceConfig(BaseModel):
    model_config = ConfigDict(extra="ignore")

    endpoint: Optional[str] = None
    model: Optional[str] = None
    api_key: Optional[str] = Field(default=None, repr=False)
    stream: bool = True


class ServiceConfig(BaseModel):
    """Mirror of Rust ``callega_protocol::ServiceConfig`` passed via WorkerCommand::Join."""

    model_config = ConfigDict(extra="ignore")

    stt: SttServiceConfig = Field(default_factory=SttServiceConfig)
    tts: TtsServiceConfig = Field(default_factory=TtsServiceConfig)
    llm: LlmServiceConfig = Field(default_factory=LlmServiceConfig)


class EotConfig(BaseModel):
    model_config = ConfigDict(extra="ignore")

    mode: EotMode = "semantic"
    short_silence_ms: int = Field(default=520, ge=300, le=900)
    long_silence_ms: int = Field(default=1250, ge=900, le=2000)
    max_turn_ms: int = Field(default=20_000, ge=5_000, le=25_000)


class BargeInConfig(BaseModel):
    model_config = ConfigDict(extra="ignore")

    enabled: bool = False
    sensitivity: BargeInSensitivity = "balanced"

    def threshold_ms(self) -> int:
        return {"low": 430, "balanced": 300, "high": 200}.get(self.sensitivity, 300)


class SpeechConfig(BaseModel):
    model_config = ConfigDict(extra="ignore")

    style: ResponseStyle = "concise_dialogue"
    max_sentences: int = Field(default=2, ge=1, le=2)
    max_words: int = Field(default=25, ge=8, le=25)
    thinking: ThinkingPolicy = "off"
    stream_tts: bool = True


class TalkativenessPolicy(BaseModel):
    model_config = ConfigDict(extra="ignore")

    dialogue_max_ms: int = Field(default=90_000, ge=10_000, le=600_000)
    reply_budget_tokens: int = Field(default=2, ge=1, le=10)
    reply_budget_refill_ms: int = Field(default=15_000, ge=2_000, le=120_000)
    min_reply_gap_ms: int = Field(default=1_500, ge=0, le=30_000)
    max_talk_ratio: float = Field(default=0.2, ge=0.05, le=1.0)
    entry_quiet_ms: int = Field(default=3_000, ge=0, le=30_000)


class VoiceModeConfig(BaseModel):
    """Mirror of Rust ``callega_protocol::VoiceModeConfig`` (schema_version=1)."""

    model_config = ConfigDict(extra="ignore")

    schema_version: int = VOICE_SCHEMA_VERSION
    preset_id: VoicePresetId = "quiet_secretary"
    output_enabled: bool = True
    activation: VoiceActivationMode = "off"
    wake_phrases: list[str] = Field(default_factory=list)
    active_window_ms: int = 0
    eot: EotConfig = Field(default_factory=EotConfig)
    backchannel: BackchannelPolicy = "balanced"
    barge_in: BargeInConfig = Field(default_factory=BargeInConfig)
    cross_talk: CrossTalkPolicy = "strict"
    speech: SpeechConfig = Field(default_factory=SpeechConfig)
    talkativeness: TalkativenessPolicy = Field(default_factory=TalkativenessPolicy)

    @classmethod
    def quiet_secretary(cls) -> "VoiceModeConfig":
        return cls(
            preset_id="quiet_secretary",
            output_enabled=True,
            activation="off",
            wake_phrases=[],
            active_window_ms=0,
            backchannel="balanced",
            barge_in=BargeInConfig(enabled=False, sensitivity="balanced"),
        )

    @classmethod
    def on_call(cls, wake_phrases: list[str]) -> "VoiceModeConfig":
        return cls(
            preset_id="on_call",
            output_enabled=True,
            activation="wake_phrase",
            wake_phrases=list(wake_phrases),
            active_window_ms=10_000,
            backchannel="balanced",
            barge_in=BargeInConfig(enabled=True, sensitivity="balanced"),
        )

    @classmethod
    def open_dialogue(cls) -> "VoiceModeConfig":
        return cls(
            preset_id="open_dialogue",
            output_enabled=True,
            activation="open",
            wake_phrases=[],
            active_window_ms=0,
            backchannel="strong",
            barge_in=BargeInConfig(enabled=True, sensitivity="balanced"),
            talkativeness=TalkativenessPolicy(max_talk_ratio=0.5),
        )


class EffectiveVoice(BaseModel):
    model_config = ConfigDict(extra="ignore")

    config: VoiceModeConfig = Field(default_factory=VoiceModeConfig.quiet_secretary)
    profile_revision: int = 1
    voice_revision: int = 1
    suspended: bool = False


class RoomPolicy(BaseModel):
    model_config = ConfigDict(extra="ignore")

    role: RoomRole = "passive"
    open_slot_owner: Optional[str] = None
    room_id_hash: Optional[str] = None


class RoomBotEntry(BaseModel):
    model_config = ConfigDict(extra="ignore")

    session_id: str
    bot_profile_id: str
    display_name: str
    aliases: list[str] = Field(default_factory=list)
    platform_peer_id: Optional[str] = None
    wake_phrases: list[str] = Field(default_factory=list)


class FloorLease(BaseModel):
    model_config = ConfigDict(extra="ignore")

    lease_id: str
    daemon_epoch: str
    fence: int
    ttl_ms: int = 2000


class ActiveVoiceSource(BaseModel):
    model_config = ConfigDict(extra="ignore")

    speaker_key: str
    source_kind: SourceKind = "unknown"
    frame_epoch: int = 1
    voiced_ms: int = 0


class SandboxPolicy(BaseModel):
    """Security boundary for a Callega Engine (CE) bot instance."""

    model_config = ConfigDict(extra="forbid")

    bot_id: str = "default"
    isolated_to_config_dir: bool = True
    allow_host_fs: bool = False
    allow_shell: bool = False
    allowed_tools: list[str] = Field(default_factory=lambda: list(DEFAULT_ALLOWED_TOOLS))
    allowed_profile_files: list[str] = Field(default_factory=lambda: list(DEFAULT_ALLOWED_PROFILE_FILES))
    allowed_env_keys: list[str] = Field(default_factory=lambda: list(DEFAULT_SAFE_ENV_KEYS))
    max_profile_file_bytes: int = Field(default=262_144, ge=1024, le=4_194_304)
    enforce_short_dialogue_style: bool = True
    max_reply_sentences: int = Field(default=2, ge=1, le=6)
    max_reply_chars: int = Field(default=320, ge=40, le=1200)


class BotProfile(BaseModel):
    """Bot persona and sandboxed capability definition loaded from ``bots/<bot_id>/``."""

    model_config = ConfigDict(extra="ignore")

    bot_id: str = "default"
    display_name: str = "Callega"
    role: str = "Проактивный коллега"
    language: str = "ru"
    voice: str = "ru_m5"
    instructions: str = ""
    tools: list[str] = Field(default_factory=lambda: list(DEFAULT_ALLOWED_TOOLS))
    sandbox_policy: SandboxPolicy = Field(default_factory=SandboxPolicy)
    profile_dir: Optional[str] = None


class MeetingConfig(BaseModel):
    """Configuration for a single Callega meeting worker session."""

    model_config = ConfigDict(extra="ignore")

    meeting_id: str = ""
    url: str
    platform: Optional[PlatformId] = None
    mode: MeetingMode = "transcribe"
    guest_name: str = "Callega"
    bot_id: str = "default"
    bots_root: Optional[str] = None
    out_dir: str = "."
    duration_sec: Optional[float] = None
    language: str = "ru"
    headed: bool = False
    use_saved_auth: bool = False
    auth_profile_dir: Optional[str] = None
    storage_state_path: Optional[str] = None
    save_participant_wavs: bool = True
    auto_reply: bool = False
    dialogue_prompt: str = ""
    dialogue_model: str = ""
    stt_url: str = "http://127.0.0.1:8765/v1/audio/transcriptions"
    stt_model: str = "gigaam-v4"
    stt_api_key: str = Field(default="", repr=False, exclude=True)
    stt_postprocess_url: str = "http://127.0.0.1:8767/postprocess"
    tts_url: str = "http://127.0.0.1:8774/tts"
    tts_voice: str = "ru_m5"
    llm_endpoint: str = ""
    llm_model: str = ""
    llm_api_key: str = Field(default="", repr=False)
    lobby_timeout_sec: float = 300.0
    virtual_camera_avatar: bool = True
    sandbox_policy: Optional[SandboxPolicy] = None
    service_config: Optional[ServiceConfig] = None


class Participant(BaseModel):
    """Wire-compatible mirror of Rust ``callega_protocol::Participant``."""

    model_config = ConfigDict(extra="ignore")

    display_name: str
    platform_peer_id: Optional[str] = None
    is_bot: bool = False
    audio_seconds: float = 0.0
    utterance_count: int = 0
    first_seen_at: str = Field(default_factory=utc_now_iso)
    last_seen_at: str = Field(default_factory=utc_now_iso)


class SpeakerLevel(BaseModel):
    """Wire-compatible mirror of Rust ``callega_protocol::SpeakerLevel``."""

    model_config = ConfigDict(extra="ignore")

    speaker: str
    rms: float = 0.0
    speaking: bool = False


class Utterance(BaseModel):
    """Single speaker-attributed speech segment or bot spoken turn."""

    model_config = ConfigDict(extra="ignore")

    id: int = 0
    seq: int
    meeting_id: str = ""
    speaker: str
    text: str
    start_ms: int
    end_ms: int
    track_id: str = ""
    participant_wav: str = ""
    is_bot: bool = False
    source: UtteranceSource = "webrtc_stt"
    stt_backend: Optional[str] = None
    confidence: Optional[float] = None
    agent_session_id: Optional[str] = None
    source_kind: Optional[SourceKind] = None
    platform_peer_id: Optional[str] = None
    dialogue_filter_reason: Optional[VoiceReason] = None
    interrupted: bool = False
    played_ms: Optional[int] = None
    created_at: str = Field(default_factory=utc_now_iso)

    @model_validator(mode="after")
    def _sync_defaults(self) -> "Utterance":
        if self.id == 0 and self.seq > 0:
            self.id = self.seq
        if self.stt_backend == "":
            self.stt_backend = None
        return self

    @property
    def duration_s(self) -> float:
        return round(max(0.1, (self.end_ms - self.start_ms) / 1000.0), 2)

    @property
    def timestamp(self) -> str:
        return time.strftime("%H:%M:%S", time.localtime(self.start_ms / 1000.0))

    def to_segment_dict(self) -> dict[str, Any]:
        return {
            "seq": self.seq,
            "ts": self.timestamp,
            "startMs": self.start_ms,
            "endMs": self.end_ms,
            "durationSec": self.duration_s,
            "speaker": self.speaker,
            "trackId": self.track_id,
            "text": self.text,
            "participantWav": self.participant_wav,
            "isBot": self.is_bot,
            "sttBackend": self.stt_backend or "",
            "source": self.source,
        }

    def to_wire_dict(self, meeting_id: Optional[str] = None) -> dict[str, Any]:
        """Return exact JSON fields expected by Rust ``callega_protocol::Utterance``."""
        out: dict[str, Any] = {
            "id": int(self.id if self.id > 0 else self.seq),
            "seq": int(self.seq),
            "meeting_id": meeting_id if meeting_id is not None else self.meeting_id,
            "speaker": self.speaker,
            "text": self.text,
            "start_ms": max(0, int(self.start_ms)),
            "end_ms": max(0, int(self.end_ms)),
            "is_bot": bool(self.is_bot),
            "source": self.source,
            "created_at": self.created_at or utc_now_iso(),
        }
        if self.stt_backend:
            out["stt_backend"] = self.stt_backend
        if self.confidence is not None:
            out["confidence"] = float(self.confidence)
        if self.agent_session_id:
            out["agent_session_id"] = self.agent_session_id
        if self.source_kind is not None:
            out["source_kind"] = self.source_kind
        if self.platform_peer_id:
            out["platform_peer_id"] = self.platform_peer_id
        if self.dialogue_filter_reason is not None:
            out["dialogue_filter_reason"] = self.dialogue_filter_reason
        if self.interrupted:
            out["interrupted"] = True
        if self.played_ms is not None:
            out["played_ms"] = max(0, int(self.played_ms))
        return out


class ScreenFrame(BaseModel):
    """Captured or deduplicated screen-share keyframe metadata (Tier-1/Tier-2)."""

    model_config = ConfigDict(extra="ignore")

    event_seq: int = 0
    frame_id: str
    reused: bool = False
    reused_of: Optional[str] = None
    is_revisit: bool = False
    revisit_of_frame: Optional[str] = None
    ts_ms: int = 0
    captured_at: str = ""
    time_str: str = ""
    presenter: str = "Screen Share"
    title: str = ""
    width: int = 0
    height: int = 0
    size_bytes: int = 0
    dhash: str = ""
    path: str = ""
    file_path: str = ""
    luma_diff: Optional[float] = None
    digest: str = ""
    digest_text: str = ""

    @model_validator(mode="after")
    def _sync_wire_aliases(self) -> "ScreenFrame":
        if self.file_path and not self.path:
            self.path = self.file_path
        elif self.path and not self.file_path:
            self.file_path = self.path
        if self.digest_text and not self.digest:
            self.digest = self.digest_text
        elif self.digest and not self.digest_text:
            self.digest_text = self.digest
        if self.is_revisit and not self.reused:
            self.reused = True
        elif self.reused and not self.is_revisit:
            self.is_revisit = True
        if self.revisit_of_frame and not self.reused_of:
            self.reused_of = self.revisit_of_frame
        elif self.reused_of and not self.revisit_of_frame:
            self.revisit_of_frame = self.reused_of
        if not self.captured_at:
            self.captured_at = ms_to_utc_iso(self.ts_ms)
        return self

    def tier1_line(self) -> str:
        t_str = self.time_str or time.strftime("%H:%M:%S", time.localtime(self.ts_ms / 1000.0))
        desc = self.digest_text or self.digest or self.title or f"{self.width}x{self.height}"
        reused_tag = " (повтор слайда)" if (self.is_revisit or self.reused) else ""
        return f"[{t_str} Экран ({self.presenter}): {desc}{reused_tag} -> {self.frame_id}]"

    def to_wire_dict(self) -> dict[str, Any]:
        """Return exact JSON fields expected by Rust ``callega_protocol::ScreenFrame``."""
        out: dict[str, Any] = {
            "frame_id": self.frame_id,
            "dhash": self.dhash,
            "presenter": self.presenter or "Screen Share",
            "file_path": self.file_path or self.path,
            "width": max(0, int(self.width)),
            "height": max(0, int(self.height)),
            "size_bytes": max(0, int(self.size_bytes)),
            "digest_text": self.digest_text or self.digest or self.title,
            "is_revisit": bool(self.is_revisit or self.reused),
            "captured_at": self.captured_at or ms_to_utc_iso(self.ts_ms),
        }
        rev = self.revisit_of_frame or self.reused_of
        if rev:
            out["revisit_of_frame"] = rev
        return out


class BotStatus(BaseModel):
    """Live meeting worker status snapshot."""

    model_config = ConfigDict(extra="ignore")

    meeting_id: str = ""
    platform: str = ""
    url: str = ""
    state: MeetingState = "joining"
    in_call: bool = False
    lobby_waiting: bool = False
    participants: list[str] = Field(default_factory=list)
    active_tracks: int = 0
    utterances_count: int = 0
    transcript_lines: int = 0
    screens_count: int = 0
    screen_share_active: bool = False
    screen_presenter: Optional[str] = None
    mic_muted: bool = True
    camera_avatar_active: bool = False
    auto_reply: bool = False
    dialogue_state: DialogueState = "idle"
    dialogue_standby: bool = False
    stt_backend: str = ""
    tts_backend: str = ""
    last_speech_end_to_first_audio_ms: Optional[float] = None
    last_barge_in_stop_latency_ms: Optional[float] = None
    error: Optional[str] = None
    leave_reason: Optional[str] = None
    pid: int = Field(default_factory=os.getpid)


class ActionItem(BaseModel):
    """Concrete follow-up action extracted from meeting transcript & slides."""

    model_config = ConfigDict(extra="ignore")

    owner: str = "Unassigned"
    task: str
    priority: PriorityLevel = "medium"
    due: Optional[str] = None
    source_quote: str = ""
    status: str = "open"


class MeetingSummary(BaseModel):
    """Structured post-meeting summary and proactive action plan."""

    model_config = ConfigDict(extra="ignore")

    meeting_id: str
    platform: str = ""
    generated_at: str = Field(default_factory=utc_now_iso)
    executive_summary: str
    key_decisions: list[str] = Field(default_factory=list)
    action_plan: list[ActionItem] = Field(default_factory=list)
    open_questions: list[str] = Field(default_factory=list)
    participants: list[str] = Field(default_factory=list)
    slides_referenced: list[str] = Field(default_factory=list)
    backend: str = "offline"


class JoinCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["join"] = "join"
    session_id: str = ""
    url: str
    platform: Optional[PlatformId] = None
    guest_name: str = "Callega"
    use_saved_auth: bool = False
    headed: bool = False
    save_participant_wavs: bool = True
    language: str = "ru"
    duration_secs: Optional[int] = None
    auto_reply: bool = False
    dialogue_prompt: Optional[str] = None
    bot_profile_id: Optional[str] = None
    service_config: Optional[ServiceConfig] = None
    out_dir: Optional[str] = None
    bots_root: Optional[str] = None
    sandbox_policy: Optional[SandboxPolicy] = None
    ipc_voice_version: Optional[int] = None
    daemon_epoch: Optional[str] = None
    effective_voice: Optional[EffectiveVoice] = None
    room_policy: Optional[RoomPolicy] = None
    virtual_camera_avatar: bool = True


class SayCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["say"] = "say"
    request_id: Optional[str] = None
    text: str
    voice: Optional[str] = None
    wait_finish: bool = False
    reservation_id: Optional[str] = None
    turn_id: Optional[str] = None


class SetMicMutedCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["set_mic_muted"] = "set_mic_muted"
    request_id: Optional[str] = None
    muted: bool


class SetDialogueCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["set_dialogue"] = "set_dialogue"
    request_id: Optional[str] = None
    enabled: bool
    system_prompt: Optional[str] = None
    voice: Optional[str] = None
    model: Optional[str] = None
    standby: Optional[bool] = None


class CaptureScreenNowCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["capture_screen_now"] = "capture_screen_now"
    request_id: Optional[str] = None
    image_base64: Optional[str] = None
    data_url: Optional[str] = None
    presenter: Optional[str] = None
    title: Optional[str] = None


class FlushTracksCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["flush_tracks"] = "flush_tracks"
    request_id: Optional[str] = None
    utterance: Optional[dict[str, Any]] = None


class LeaveCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["leave"] = "leave"
    request_id: Optional[str] = None
    reason: str = "client_request"


class PingCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["ping"] = "ping"
    request_id: Optional[str] = None


class ConfigureVoiceCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["configure_voice"] = "configure_voice"
    session_id: str = ""
    request_id: Optional[str] = None
    expected_voice_revision: int
    effective_voice: EffectiveVoice


class QueryVoiceCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["query_voice"] = "query_voice"
    session_id: str = ""
    request_id: Optional[str] = None


class VoiceStopCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["voice_stop"] = "voice_stop"
    session_id: str = ""
    request_id: Optional[str] = None
    reason: str = ""


class RoomRosterCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["room_roster"] = "room_roster"
    session_id: str = ""
    daemon_epoch: str = ""
    roster_rev: int = 0
    ttl_ms: int = 2000
    bots: list[RoomBotEntry] = Field(default_factory=list)


class FloorIntentResultCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["floor_intent_result"] = "floor_intent_result"
    session_id: str = ""
    turn_id: str
    reservation_id: Optional[str] = None
    error_code: Optional[str] = None


class FloorResultCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["floor_result"] = "floor_result"
    session_id: str = ""
    nonce: str
    turn_id: str
    lease: Optional[FloorLease] = None
    error_code: Optional[str] = None


class FloorRevokeCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["floor_revoke"] = "floor_revoke"
    session_id: str = ""
    daemon_epoch: str = ""
    lease_id: str
    fence: int
    reason: str = ""


class RoomEchoHintCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["room_echo_hint"] = "room_echo_hint"
    session_id: str = ""
    daemon_epoch: str = ""
    fence: int = 0
    chunk_index: int = 0
    phase: SpeechPhase = "started"
    played_ms: int = 0
    signatures: list[str] = Field(default_factory=list)
    ttl_ms: int = 800


WorkerCommandUnion = Annotated[
    Union[
        JoinCommand,
        SayCommand,
        SetMicMutedCommand,
        SetDialogueCommand,
        CaptureScreenNowCommand,
        FlushTracksCommand,
        LeaveCommand,
        PingCommand,
        ConfigureVoiceCommand,
        QueryVoiceCommand,
        VoiceStopCommand,
        RoomRosterCommand,
        FloorIntentResultCommand,
        FloorResultCommand,
        FloorRevokeCommand,
        RoomEchoHintCommand,
    ],
    Field(discriminator="type"),
]

_IPC_COMMAND_ADAPTER: TypeAdapter[WorkerCommandUnion] = TypeAdapter(WorkerCommandUnion)


class IpcCommand:
    """Flat JSONL command parser matching Rust ``callega_protocol::WorkerCommand``."""

    @staticmethod
    def model_validate(obj: Any) -> WorkerCommandUnion:
        return _IPC_COMMAND_ADAPTER.validate_python(obj)

    @staticmethod
    def model_validate_json(raw: str) -> WorkerCommandUnion:
        return _IPC_COMMAND_ADAPTER.validate_json(raw)


class IpcEvent(BaseModel):
    """Flat outbound JSONL event matching Rust ``callega_protocol::WorkerEvent``."""

    model_config = ConfigDict(extra="allow")

    type: IpcEventName
