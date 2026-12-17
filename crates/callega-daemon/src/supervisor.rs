//! **Bot Farm Supervisor** (`BotSupervisor`) — управление N одновременными
//! встречами, дедупликация по нормализованному URL, спавн `callega-worker`
//! через `tokio::process::Command` с JSONL stdin/stdout IPC, контроль PID +
//! graceful leave/kill, строгая адресация операций только по явному `meeting_id`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use callega_protocol::{
    decode_event_line, encode_command_line, suggest_wake_phrase, validate_meeting_url,
    AgentAttribution, BotFarmStatus, BotProfile, DaemonEventPayload, DialogueState,
    EffectiveVoice, FieldValidationError, MeetingSession, MeetingStatus,
    MeetingSummary, PlatformId, RoomBotEntry, ScreenFrame, SourceKind, Utterance,
    UtteranceSource, VoiceActivationMode, VoiceModeConfig, VoicePresetId, VoiceReason,
    VoiceStage, WorkerCommand, WorkerEvent, IPC_VOICE_VERSION, REQUIRED_VOICE_CAPABILITIES,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, watch, Mutex, RwLock};
use uuid::Uuid;

use crate::db::{Database, DbError};
use crate::event_bus::EventBus;
use crate::room_floor::{
    FloorError, FloorTransition, RoomCoordinator, RoomKey, RoomMember, ROOM_ROSTER_TTL_MS,
};
use crate::sandbox::{CeSandbox, SandboxError};
use crate::summary;

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Максимальное число одновременных встреч в ферме по умолчанию.
pub const DEFAULT_MAX_CONCURRENT_MEETINGS: usize = 16;

/// Ошибки супервизора Bot Farm.
#[derive(Debug, thiserror::Error)]
pub enum SupervisorError {
    #[error("invalid or disallowed meeting URL: {0}")]
    InvalidUrl(String),
    #[error("explicit meeting_id is required and must not be empty")]
    MissingMeetingId,
    #[error("meeting {0:?} not found")]
    MeetingNotFound(String),
    #[error("meeting {0:?} is not active")]
    MeetingNotActive(String),
    #[error("bot already active on meeting {normalized_url} (existing meeting_id={existing_meeting_id}); pass force=true to allow duplicate")]
    DuplicateMeeting {
        existing_meeting_id: String,
        normalized_url: String,
    },
    #[error("bot farm capacity limit ({0}) reached")]
    CapacityLimit(usize),
    #[error("bot profile {0:?} not found")]
    BotProfileNotFound(String),
    #[error("sandbox violation: {0}")]
    Sandbox(#[from] SandboxError),
    #[error("room/floor conflict: {0}")]
    Floor(#[from] FloorError),
    #[error("invalid voice configuration")]
    VoiceConfigInvalid(Vec<FieldValidationError>),
    #[error("voice revision conflict: expected {expected}, actual {actual}")]
    RevisionConflict { expected: u64, actual: u64 },
    #[error("emergency mute is active; explicitly resume output first")]
    EmergencyMuted,
    #[error("voice output is disabled for this meeting")]
    VoiceDisabled,
    #[error("incompatible worker voice protocol: {0}")]
    IncompatibleWorker(String),
    #[error("worker ACK timed out: {0}")]
    WorkerAckTimeout(String),
    #[error("worker spawn/ipc error: {0}")]
    Worker(String),
    #[error("database error: {0}")]
    Db(#[from] DbError),
}

/// Снимок голосового состояния активной встречи (для `GET/PUT /api/v1/meetings/{id}/voice`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MeetingVoiceSnapshot {
    pub effective_voice: EffectiveVoice,
    pub stage: VoiceStage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<VoiceReason>,
    pub room_busy: bool,
    pub emergency_muted: bool,
    #[serde(default)]
    pub room_bots: Vec<RoomBotEntry>,
}

/// Запрос на подключение бота к встрече.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct JoinMeetingRequest {
    pub url: String,
    #[serde(default)]
    pub bot_profile_id: Option<String>,
    #[serde(default)]
    pub guest_name: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub use_saved_auth: bool,
    #[serde(default)]
    pub headed: bool,
    /// По умолчанию WAV-архивация выключена (приватность по аудиту GPT-6.2).
    #[serde(default)]
    pub save_participant_wavs: bool,
    #[serde(default = "default_language")]
    pub language: String,
    #[serde(default)]
    pub duration_secs: Option<u64>,
    #[serde(default)]
    pub auto_reply: bool,
    #[serde(default)]
    pub dialogue_prompt: Option<String>,
    /// Явно разрешить второго бота на уже обслуживаемый URL.
    #[serde(default)]
    pub force: bool,
    /// Опциональный override активации только для этой встречи (owner-only, например `off` при конфликте).
    #[serde(default)]
    pub activation_override: Option<VoiceActivationMode>,
    /// Явная передача запускаемой сессии указанной привязке Hermes этого профиля (owner-only).
    #[serde(default)]
    pub hermes_binding_id: Option<String>,
    /// Опциональный override виртуального аватара камеры для этой встречи (`None` -> из `BotProfile`).
    #[serde(default)]
    pub virtual_camera_avatar: Option<bool>,
}

fn default_language() -> String {
    "ru".to_string()
}

impl JoinMeetingRequest {
    pub fn minimal(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            bot_profile_id: None,
            guest_name: None,
            title: None,
            use_saved_auth: false,
            headed: false,
            save_participant_wavs: false,
            language: default_language(),
            duration_secs: None,
            auto_reply: false,
            dialogue_prompt: None,
            force: false,
            activation_override: None,
            hermes_binding_id: None,
            virtual_camera_avatar: None,
        }
    }
}

/// Настройки голосового диалога для `POST /api/v1/meetings/{id}/dialogue`.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct DialogueControlRequest {
    pub enabled: bool,
    #[serde(default)]
    pub system_prompt: Option<String>,
    #[serde(default)]
    pub voice: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub standby: Option<bool>,
}

/// Контекст спавна воркера, передаваемый в `WorkerSpawner`.
#[derive(Debug, Clone)]
pub struct WorkerSpawnContext {
    pub meeting_id: String,
    pub profile: BotProfile,
    pub profile_dir: PathBuf,
    pub session_dir: PathBuf,
    pub sandbox: CeSandbox,
}

/// Хэндл запущенного воркера (процесс или mock).
pub struct WorkerHandle {
    pub pid: u32,
    pub cmd_tx: mpsc::Sender<WorkerCommand>,
    pub event_rx: mpsc::Receiver<WorkerEvent>,
    pub kill_tx: Option<oneshot::Sender<()>>,
}

/// Pluggable интерфейс спавна воркеров (реальный Python `callega-worker` или mock в тестах).
#[async_trait]
pub trait WorkerSpawner: Send + Sync {
    async fn spawn(&self, ctx: WorkerSpawnContext) -> Result<WorkerHandle, SupervisorError>;
}

/// Реальный спавнер Python-воркера `callega-worker` через `tokio::process::Command`
/// с JSONL stdin/stdout IPC и принудительной CE Sandbox очисткой окружения.
pub struct ProcessWorkerSpawner {
    worker_bin: String,
    worker_args: Vec<String>,
}

impl ProcessWorkerSpawner {
    pub fn new(worker_bin: impl Into<String>, worker_args: Vec<String>) -> Self {
        Self {
            worker_bin: worker_bin.into(),
            worker_args,
        }
    }

    /// Разбирает строку аргументов `CALLEGA_WORKER_ARGS` (с поддержкой кавычек).
    pub fn parse_worker_args(raw: &str) -> Vec<String> {
        let mut args = Vec::new();
        let mut cur = String::new();
        let mut in_single = false;
        let mut in_double = false;
        for ch in raw.chars() {
            match ch {
                '\'' if !in_double => in_single = !in_single,
                '"' if !in_single => in_double = !in_double,
                c if c.is_whitespace() && !in_single && !in_double => {
                    if !cur.is_empty() {
                        args.push(std::mem::take(&mut cur));
                    }
                }
                other => cur.push(other),
            }
        }
        if !cur.is_empty() {
            args.push(cur);
        }
        args
    }

    /// Автопоиск бинарника `callega-worker` (`CALLEGA_WORKER_BIN` -> `VIRTUAL_ENV` -> `.venv` -> `PATH`).
    pub fn discover_worker_bin() -> String {
        if let Ok(bin) = std::env::var("CALLEGA_WORKER_BIN") {
            let trimmed = bin.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }

        let exe_name = if cfg!(windows) {
            "callega-worker.exe"
        } else {
            "callega-worker"
        };
        let scripts_dir = if cfg!(windows) { "Scripts" } else { "bin" };

        if let Ok(venv) = std::env::var("VIRTUAL_ENV") {
            let cand = PathBuf::from(venv.trim()).join(scripts_dir).join(exe_name);
            if cand.is_file() {
                return cand.to_string_lossy().to_string();
            }
        }

        let mut roots = Vec::new();
        if let Ok(cwd) = std::env::current_dir() {
            roots.push(cwd);
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                roots.push(dir.to_path_buf());
            }
        }
        for start in roots {
            for ancestor in start.ancestors().take(6) {
                for rel in [
                    PathBuf::from(".venv").join(scripts_dir).join(exe_name),
                    PathBuf::from("packages")
                        .join("callega-core")
                        .join(".venv")
                        .join(scripts_dir)
                        .join(exe_name),
                    PathBuf::from("venv").join(scripts_dir).join(exe_name),
                ] {
                    let cand = ancestor.join(rel);
                    if cand.is_file() {
                        return cand.to_string_lossy().to_string();
                    }
                }
            }
        }

        if let Some(path_var) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let cand = dir.join(exe_name);
                if cand.is_file() {
                    return cand.to_string_lossy().to_string();
                }
            }
        }

        "callega-worker".to_string()
    }

    /// Конфигурация из env (`CALLEGA_WORKER_BIN`, `CALLEGA_WORKER_ARGS`, автопоиск `.venv`/`PATH`).
    pub fn from_env() -> Self {
        let worker_bin = Self::discover_worker_bin();
        let worker_args = std::env::var("CALLEGA_WORKER_ARGS")
            .ok()
            .map(|raw| Self::parse_worker_args(&raw))
            .unwrap_or_default();
        Self::new(worker_bin, worker_args)
    }
}

#[async_trait]
impl WorkerSpawner for ProcessWorkerSpawner {
    async fn spawn(&self, ctx: WorkerSpawnContext) -> Result<WorkerHandle, SupervisorError> {
        let mut cmd = Command::new(&self.worker_bin);
        cmd.args(&self.worker_args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        ctx.sandbox
            .apply_to_command(&mut cmd, &ctx.profile, &ctx.profile_dir, &ctx.session_dir)?;

        let mut child = cmd
            .spawn()
            .map_err(|e| SupervisorError::Worker(format!("failed to spawn {}: {e}", self.worker_bin)))?;

        let pid = child.id().unwrap_or(0);
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| SupervisorError::Worker("missing child stdin".to_string()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| SupervisorError::Worker("missing child stdout".to_string()))?;
        let stderr = child.stderr.take();

        let (cmd_tx, mut cmd_rx) = mpsc::channel::<WorkerCommand>(64);
        let (event_tx, event_rx) = mpsc::channel::<WorkerEvent>(256);
        let (kill_tx, mut kill_rx) = oneshot::channel::<()>();

        // Писатель JSONL в stdin воркера.
        tokio::spawn(async move {
            while let Some(command) = cmd_rx.recv().await {
                if let Ok(line) = encode_command_line(&command) {
                    if stdin.write_all(line.as_bytes()).await.is_err() {
                        break;
                    }
                    if stdin.write_all(b"\n").await.is_err() {
                        break;
                    }
                    let _ = stdin.flush().await;
                }
            }
        });

        // Читатель JSONL из stdout воркера.
        let meeting_id_stdout = ctx.meeting_id.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                match decode_event_line(&line) {
                    Ok(ev) => {
                        if event_tx.send(ev).await.is_err() {
                            break;
                        }
                    }
                    Err(err) => {
                        tracing::warn!(meeting_id = %meeting_id_stdout, %err, "ignoring malformed worker JSONL line");
                    }
                }
            }
        });

        // Логирование stderr воркера.
        if let Some(stderr) = stderr {
            let meeting_id_err = ctx.meeting_id.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    tracing::debug!(meeting_id = %meeting_id_err, worker_stderr = %line);
                }
            });
        }

        // Контроль жизни процесса + принудительный kill по сигналу.
        tokio::spawn(async move {
            tokio::select! {
                _ = child.wait() => {},
                _ = &mut kill_rx => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                }
            }
        });

        Ok(WorkerHandle {
            pid,
            cmd_tx,
            event_rx,
            kill_tx: Some(kill_tx),
        })
    }
}

/// Быстрый in-memory mock-спавнер воркеров для unit и integration тестов.
pub struct MockWorkerSpawner {
    next_pid: std::sync::atomic::AtomicU32,
}

impl MockWorkerSpawner {
    pub fn new() -> Self {
        Self {
            next_pid: std::sync::atomic::AtomicU32::new(41_000),
        }
    }
}

impl Default for MockWorkerSpawner {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl WorkerSpawner for MockWorkerSpawner {
    async fn spawn(&self, ctx: WorkerSpawnContext) -> Result<WorkerHandle, SupervisorError> {
        // Проверяем песочницу так же строго, как и в реальном спавнере!
        let _ = ctx
            .sandbox
            .build_sanitized_env(&ctx.profile, &ctx.profile_dir, &ctx.session_dir)?;

        let pid = self
            .next_pid
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (cmd_tx, mut cmd_rx) = mpsc::channel::<WorkerCommand>(64);
        let (event_tx, event_rx) = mpsc::channel::<WorkerEvent>(256);
        let (kill_tx, mut kill_rx) = oneshot::channel::<()>();

        let meeting_id = ctx.meeting_id.clone();
        let bot_name = ctx.profile.display_name.clone();
        let artifacts_dir = ctx.session_dir.to_string_lossy().to_string();

        tokio::spawn(async move {
            let mut utt_seq: u64 = 0;
            let mut screen_seq: u64 = 0;
            let mut cur_effective_voice: Option<EffectiveVoice> = None;
            loop {
                tokio::select! {
                    _ = &mut kill_rx => {
                        break;
                    }
                    maybe_cmd = cmd_rx.recv() => {
                        let Some(cmd) = maybe_cmd else { break };
                        match cmd {
                            WorkerCommand::Join { session_id, platform, effective_voice, .. } => {
                                cur_effective_voice = effective_voice;
                                let _ = event_tx.send(WorkerEvent::Ready {
                                    session_id: session_id.clone(),
                                    worker_pid: pid,
                                    platform,
                                    artifacts_dir: artifacts_dir.clone(),
                                    browser: Some("mock-chromium".to_string()),
                                    ipc_voice_version: Some(IPC_VOICE_VERSION),
                                    capabilities: REQUIRED_VOICE_CAPABILITIES
                                        .iter()
                                        .map(|s| (*s).to_string())
                                        .collect(),
                                }).await;
                                let _ = event_tx.send(WorkerEvent::MeetingStatus {
                                    session_id,
                                    status: MeetingStatus::InCall,
                                    in_call: true,
                                    lobby_waiting: false,
                                    participants: vec![],
                                }).await;
                            }
                            WorkerCommand::Say { request_id, text, .. } => {
                                utt_seq += 1;
                                let _ = event_tx.send(WorkerEvent::Utterance {
                                    session_id: meeting_id.clone(),
                                    utterance: Utterance {
                                        id: 0,
                                        seq: utt_seq,
                                        meeting_id: meeting_id.clone(),
                                        speaker: bot_name.clone(),
                                        text,
                                        start_ms: utt_seq * 1000,
                                        end_ms: utt_seq * 1000 + 800,
                                        is_bot: true,
                                        source: UtteranceSource::BotSay,
                                        stt_backend: None,
                                        confidence: Some(1.0),
                                        agent_session_id: None,
                                        created_at: Utc::now(),
                                        source_kind: Some(SourceKind::SelfBot),
                                        platform_peer_id: None,
                                        dialogue_filter_reason: None,
                                        interrupted: false,
                                        played_ms: Some(800),
                                    },
                                }).await;
                                let _ = event_tx.send(WorkerEvent::CommandResult {
                                    session_id: Some(meeting_id.clone()),
                                    request_id,
                                    ok: true,
                                    error: None,
                                    duration_ms: Some(12),
                                    error_code: None,
                                    voice_revision: None,
                                }).await;
                            }
                            WorkerCommand::SetDialogue { request_id, enabled, standby, .. } => {
                                let state = if !enabled {
                                    DialogueState::Idle
                                } else if standby.unwrap_or(false) {
                                    DialogueState::Standby
                                } else {
                                    DialogueState::Listening
                                };
                                let _ = event_tx.send(WorkerEvent::DialogueState {
                                    session_id: meeting_id.clone(),
                                    state,
                                    speech_end_to_first_audio_ms: None,
                                    barge_in_stop_latency_ms: None,
                                }).await;
                                let _ = event_tx.send(WorkerEvent::CommandResult {
                                    session_id: Some(meeting_id.clone()),
                                    request_id,
                                    ok: true,
                                    error: None,
                                    duration_ms: Some(5),
                                    error_code: None,
                                    voice_revision: None,
                                }).await;
                            }
                            WorkerCommand::ConfigureVoice { request_id, effective_voice, .. } => {
                                let rev = effective_voice.voice_revision;
                                let stage = if effective_voice.suspended || !effective_voice.config.output_enabled {
                                    VoiceStage::Idle
                                } else if effective_voice.config.activation == VoiceActivationMode::WakePhrase {
                                    VoiceStage::Standby
                                } else if effective_voice.config.activation == VoiceActivationMode::Open {
                                    VoiceStage::Listening
                                } else {
                                    VoiceStage::Idle
                                };
                                cur_effective_voice = Some(effective_voice.clone());
                                let _ = event_tx.send(WorkerEvent::VoiceState {
                                    session_id: meeting_id.clone(),
                                    voice_revision: rev,
                                    request_id: request_id.clone(),
                                    stage,
                                    reason: None,
                                    turn_id: None,
                                    speech_end_to_first_audio_ms: None,
                                    barge_in_stop_latency_ms: None,
                                    effective_voice: Some(effective_voice),
                                }).await;
                                let _ = event_tx.send(WorkerEvent::CommandResult {
                                    session_id: Some(meeting_id.clone()),
                                    request_id,
                                    ok: true,
                                    error: None,
                                    duration_ms: Some(4),
                                    error_code: None,
                                    voice_revision: Some(rev),
                                }).await;
                            }
                            WorkerCommand::QueryVoice { request_id, .. } => {
                                let rev = cur_effective_voice.as_ref().map(|v| v.voice_revision).unwrap_or(1);
                                let _ = event_tx.send(WorkerEvent::VoiceState {
                                    session_id: meeting_id.clone(),
                                    voice_revision: rev,
                                    request_id: request_id.clone(),
                                    stage: VoiceStage::Idle,
                                    reason: None,
                                    turn_id: None,
                                    speech_end_to_first_audio_ms: None,
                                    barge_in_stop_latency_ms: None,
                                    effective_voice: cur_effective_voice.clone(),
                                }).await;
                                let _ = event_tx.send(WorkerEvent::CommandResult {
                                    session_id: Some(meeting_id.clone()),
                                    request_id,
                                    ok: true,
                                    error: None,
                                    duration_ms: Some(2),
                                    error_code: None,
                                    voice_revision: Some(rev),
                                }).await;
                            }
                            WorkerCommand::VoiceStop { request_id, .. } => {
                                let rev = cur_effective_voice.as_ref().map(|v| v.voice_revision).unwrap_or(1);
                                let _ = event_tx.send(WorkerEvent::VoiceState {
                                    session_id: meeting_id.clone(),
                                    voice_revision: rev,
                                    request_id: request_id.clone(),
                                    stage: VoiceStage::Interrupted,
                                    reason: Some(VoiceReason::Cancelled),
                                    turn_id: None,
                                    speech_end_to_first_audio_ms: None,
                                    barge_in_stop_latency_ms: None,
                                    effective_voice: cur_effective_voice.clone(),
                                }).await;
                                let _ = event_tx.send(WorkerEvent::CommandResult {
                                    session_id: Some(meeting_id.clone()),
                                    request_id,
                                    ok: true,
                                    error: None,
                                    duration_ms: Some(2),
                                    error_code: None,
                                    voice_revision: Some(rev),
                                }).await;
                            }
                            WorkerCommand::CaptureScreenNow { request_id } => {
                                screen_seq += 1;
                                let frame_id = format!("f_{screen_seq:04}");
                                let _ = event_tx.send(WorkerEvent::ScreenFrame {
                                    session_id: meeting_id.clone(),
                                    frame: ScreenFrame {
                                        frame_id: frame_id.clone(),
                                        dhash: format!("{screen_seq:016x}"),
                                        presenter: "Mock Presenter".to_string(),
                                        file_path: format!("screens/{frame_id}.webp"),
                                        width: 1920,
                                        height: 1080,
                                        size_bytes: 64_000,
                                        digest_text: format!("Слайд #{screen_seq}"),
                                        is_revisit: false,
                                        revisit_of_frame: None,
                                        captured_at: Utc::now(),
                                    },
                                }).await;
                                let _ = event_tx.send(WorkerEvent::CommandResult {
                                    session_id: Some(meeting_id.clone()),
                                    request_id,
                                    ok: true,
                                    error: None,
                                    duration_ms: Some(8),
                                    error_code: None,
                                    voice_revision: None,
                                }).await;
                            }
                            WorkerCommand::FlushTracks { request_id } => {
                                let _ = event_tx.send(WorkerEvent::CommandResult {
                                    session_id: Some(meeting_id.clone()),
                                    request_id,
                                    ok: true,
                                    error: None,
                                    duration_ms: Some(3),
                                    error_code: None,
                                    voice_revision: None,
                                }).await;
                            }
                            WorkerCommand::SetMicMuted { request_id, .. } => {
                                let _ = event_tx.send(WorkerEvent::CommandResult {
                                    session_id: Some(meeting_id.clone()),
                                    request_id,
                                    ok: true,
                                    error: None,
                                    duration_ms: Some(2),
                                    error_code: None,
                                    voice_revision: None,
                                }).await;
                            }
                            WorkerCommand::Ping { request_id } => {
                                let _ = event_tx.send(WorkerEvent::Pong {
                                    request_id,
                                    worker_pid: pid,
                                }).await;
                            }
                            WorkerCommand::Leave { request_id, reason } => {
                                let _ = event_tx.send(WorkerEvent::CommandResult {
                                    session_id: Some(meeting_id.clone()),
                                    request_id,
                                    ok: true,
                                    error: None,
                                    duration_ms: Some(2),
                                    error_code: None,
                                    voice_revision: None,
                                }).await;
                                let _ = event_tx.send(WorkerEvent::Ended {
                                    session_id: meeting_id.clone(),
                                    reason,
                                    utterance_count: utt_seq,
                                    screen_count: screen_seq,
                                    artifacts_dir: artifacts_dir.clone(),
                                }).await;
                                break;
                            }
                            WorkerCommand::RoomRoster { .. }
                            | WorkerCommand::FloorIntentResult { .. }
                            | WorkerCommand::FloorResult { .. }
                            | WorkerCommand::FloorRevoke { .. }
                            | WorkerCommand::RoomEchoHint { .. } => {}
                        }
                    }
                }
            }
        });

        Ok(WorkerHandle {
            pid,
            cmd_tx,
            event_rx,
            kill_tx: Some(kill_tx),
        })
    }
}

/// Строгая валидация и каноническая нормализация URL встречи для allowlist и дедупликации.
///
/// Отвергает небезопасные схемы (`http://`, `javascript:`, `file:`), посторонние хосты
/// (`meet.google.com.evil.com`), userinfo (`user@host`) и URL без пути комнаты.
pub fn normalize_meeting_url(raw: &str) -> Result<(PlatformId, String), SupervisorError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(SupervisorError::InvalidUrl("URL is empty".to_string()));
    }
    if trimmed.contains(char::is_whitespace) {
        return Err(SupervisorError::InvalidUrl("URL must not contain whitespace".to_string()));
    }

    // Проверяем схему: допускается только `https://` или URL без схемы.
    let rest = if let Some((scheme, after)) = trimmed.split_once("://") {
        if !scheme.eq_ignore_ascii_case("https") {
            return Err(SupervisorError::InvalidUrl(format!(
                "only https:// meeting URLs are allowed, got scheme {scheme:?}"
            )));
        }
        after
    } else if trimmed.contains(':') && !trimmed.starts_with("meet.google.com:") && !trimmed.starts_with("telemost.") {
        return Err(SupervisorError::InvalidUrl(format!(
            "unsupported URL scheme in {trimmed:?}"
        )));
    } else {
        trimmed
    };

    // Строгая проверка allowlist из callega-protocol.
    let platform = validate_meeting_url(&format!("https://{rest}"))
        .map_err(|e| SupervisorError::InvalidUrl(e.to_string()))?;

    // Разделяем authority и path (query и fragment отбрасываем при нормализации).
    let without_frag = rest.split('#').next().unwrap_or_default();
    let without_query = without_frag.split('?').next().unwrap_or_default();
    let (authority, path_raw) = without_query
        .split_once('/')
        .ok_or_else(|| SupervisorError::InvalidUrl("meeting URL is missing room path".to_string()))?;

    if authority.contains('@') {
        return Err(SupervisorError::InvalidUrl("userinfo in meeting URL is forbidden".to_string()));
    }
    let host = authority
        .split(':')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();

    let clean_path = path_raw.trim_matches('/');
    if clean_path.is_empty() {
        return Err(SupervisorError::InvalidUrl("meeting room path must not be empty".to_string()));
    }

    let normalized_path = match platform {
        PlatformId::GoogleMeet => clean_path.to_ascii_lowercase(),
        PlatformId::YandexTelemost => {
            if !clean_path.starts_with("j/") && !clean_path.starts_with("J/") {
                return Err(SupervisorError::InvalidUrl(
                    "Yandex Telemost URL must have /j/<room_id> path".to_string(),
                ));
            }
            format!("j/{}", &clean_path[2..])
        }
        _ => clean_path.to_string(),
    };

    Ok((platform, format!("https://{host}/{normalized_path}")))
}

/// Подтверждение выполнения команды от Python-воркера (`WorkerEvent::CommandResult`).
#[derive(Debug, Clone)]
struct CommandAck {
    ok: bool,
    error: Option<String>,
    #[allow(dead_code)]
    error_code: Option<String>,
    #[allow(dead_code)]
    voice_revision: Option<u64>,
    #[allow(dead_code)]
    duration_ms: Option<u64>,
}

type PendingAcks = Arc<Mutex<HashMap<String, oneshot::Sender<CommandAck>>>>;

const DEFAULT_READY_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_SAY_WAIT_TIMEOUT: Duration = Duration::from_secs(60);
const SAY_IDEMPOTENCY_TTL: Duration = Duration::from_secs(60);

/// Внутреннее состояние одного активного бота в ферме.
struct ActiveBot {
    session: MeetingSession,
    normalized_url: String,
    #[allow(dead_code)]
    room_key: RoomKey,
    dialogue_state: DialogueState,
    effective_voice: EffectiveVoice,
    voice_stage: VoiceStage,
    voice_reason: Option<VoiceReason>,
    emergency_muted: bool,
    cmd_tx: mpsc::Sender<WorkerCommand>,
    kill_tx: Option<oneshot::Sender<()>>,
    ended_rx: watch::Receiver<bool>,
    pending_acks: PendingAcks,
}

/// Супервизор Bot Farm: управляет N параллельными сессиями встреч,
/// координацией ростера комнаты и арендой права речи (floor control).
pub struct BotSupervisor {
    native_stt: Option<(Arc<crate::stt::SttEngine>, u16)>,
    db: Arc<Database>,
    event_bus: Arc<EventBus>,
    sandbox: Arc<CeSandbox>,
    spawner: Arc<dyn WorkerSpawner>,
    active: Arc<RwLock<HashMap<String, ActiveBot>>>,
    room_coordinator: Arc<Mutex<RoomCoordinator>>,
    say_idempotency: Arc<Mutex<HashMap<(String, String, String), (Instant, String)>>>,
    max_concurrent: usize,
}

impl BotSupervisor {
    pub(crate) fn with_stt(mut self, engine: Arc<crate::stt::SttEngine>, port: u16) -> Self {
        self.native_stt = Some((engine, port));
        self
    }

    pub(crate) async fn route_worker_stt(
        &self,
        stt: &mut callega_protocol::SttConfig,
        external_port: u16,
    ) {
        use callega_protocol::{SttMode, SttModelCatalog};
        let Some((engine, port)) = &self.native_stt else { return };
        if stt.mode != SttMode::LocalOneClick { return; }
        let selected = SttModelCatalog::local(stt).selected_model_id;
        if !engine.installed(&selected) { return; }
        let external = tokio::time::timeout(
            Duration::from_millis(400),
            tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, external_port)),
        ).await;
        if !matches!(external, Ok(Ok(_))) {
            // callega-core only honors custom loopback URLs in manual mode.
            // This is the private Join copy, never the stored owner config.
            stt.mode = SttMode::Manual;
            stt.endpoint = Some(format!("http://127.0.0.1:{port}/v1/audio/transcriptions"));
            stt.model = Some(selected);
            stt.api_key = None;
        }
    }

    pub fn new(
        db: Arc<Database>,
        event_bus: Arc<EventBus>,
        sandbox: Arc<CeSandbox>,
        spawner: Arc<dyn WorkerSpawner>,
    ) -> Self {
        let active: Arc<RwLock<HashMap<String, ActiveBot>>> =
            Arc::new(RwLock::new(HashMap::new()));
        let room_coordinator = Arc::new(Mutex::new(RoomCoordinator::new(event_bus.daemon_epoch())));

        // Фоновый цикл TTL-экспирации floor leases и heartbeat ростера комнаты (500 мс).
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let active_bg = active.clone();
            let coord_bg = room_coordinator.clone();
            let bus_bg = event_bus.clone();
            handle.spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_millis(500));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    ticker.tick().await;
                    let now_ms = now_epoch_ms();
                    let (expired, rosters, epoch) = {
                        let mut c = coord_bg.lock().await;
                        let expired = c.expire_stale_leases(now_ms);
                        let rosters = c.all_room_rosters();
                        let epoch = c.daemon_epoch().to_string();
                        (expired, rosters, epoch)
                    };

                    if !expired.is_empty() || !rosters.is_empty() {
                        let guard = active_bg.read().await;
                        for (sid, lease, trans) in expired {
                            if let Some(bot) = guard.get(&sid) {
                                let _ = bot.cmd_tx.try_send(WorkerCommand::FloorRevoke {
                                    session_id: sid.clone(),
                                    daemon_epoch: epoch.clone(),
                                    lease_id: lease.lease_id,
                                    fence: lease.fence,
                                    reason: "lease_ttl_expired".to_string(),
                                });
                            }
                            publish_floor_transition(&bus_bg, &trans, Some(sid));
                        }
                        for (roster_rev, bots, sessions) in rosters {
                            for sid in sessions {
                                if let Some(bot) = guard.get(&sid) {
                                    let _ = bot.cmd_tx.try_send(WorkerCommand::RoomRoster {
                                        session_id: sid,
                                        daemon_epoch: epoch.clone(),
                                        roster_rev,
                                        ttl_ms: ROOM_ROSTER_TTL_MS,
                                        bots: bots.clone(),
                                    });
                                }
                            }
                        }
                    }
                }
            });
        }

        Self {
            native_stt: None,
            db,
            event_bus,
            sandbox,
            spawner,
            active,
            room_coordinator,
            say_idempotency: Arc::new(Mutex::new(HashMap::new())),
            max_concurrent: DEFAULT_MAX_CONCURRENT_MEETINGS,
        }
    }

    /// Возвращает ссылку на `RoomCoordinator` (для диагностики и тестов).
    pub fn room_coordinator(&self) -> Arc<Mutex<RoomCoordinator>> {
        self.room_coordinator.clone()
    }

    /// Есть ли активные сессии, использующие указанный профиль бота.
    pub async fn has_active_meetings_for_profile(&self, profile_id: &str) -> bool {
        self.active
            .read()
            .await
            .values()
            .any(|b| b.session.bot_profile_id == profile_id && b.session.is_active())
    }

    pub fn with_max_concurrent(mut self, max_concurrent: usize) -> Self {
        self.max_concurrent = max_concurrent.max(1);
        self
    }

    /// Проверяет, что передан явный непустой `meeting_id` (запрет автоподстановки последней встречи).
    pub fn require_meeting_id(meeting_id: &str) -> Result<&str, SupervisorError> {
        let trimmed = meeting_id.trim();
        if trimmed.is_empty() {
            return Err(SupervisorError::MissingMeetingId);
        }
        Ok(trimmed)
    }

    /// Подключает нового бота к встрече (с проверкой allowlist, дедупликацией URL и fail-closed CE Sandbox).
    pub async fn join_meeting(
        &self,
        req: JoinMeetingRequest,
        attribution: Option<AgentAttribution>,
    ) -> Result<MeetingSession, SupervisorError> {
        let (platform, normalized_url) = normalize_meeting_url(&req.url)?;

        // 1. Дедупликация по нормализованному URL и проверка лимита фермы.
        {
            let guard = self.active.read().await;
            if guard.len() >= self.max_concurrent {
                return Err(SupervisorError::CapacityLimit(self.max_concurrent));
            }
            if !req.force {
                if let Some((existing_id, _)) = guard
                    .iter()
                    .find(|(_, bot)| bot.normalized_url == normalized_url && bot.session.is_active())
                {
                    return Err(SupervisorError::DuplicateMeeting {
                        existing_meeting_id: existing_id.clone(),
                        normalized_url,
                    });
                }
            }
        }

        // 2. Загружаем профиль бота и провижиним/валидируем CE Sandbox (fail-closed для CallegaBuiltIn).
        let profile_id = req
            .bot_profile_id
            .clone()
            .unwrap_or_else(|| "bot_hermes_default".to_string());
        let profile = self
            .db
            .get_bot_profile(&profile_id)?
            .ok_or_else(|| SupervisorError::BotProfileNotFound(profile_id.clone()))?;
        let provisioned = self.sandbox.provision_profile(&profile)?;

        // 3. Вычисляем и валидируем эффективный VoiceModeConfig и политику комнаты ДО спавна.
        let guest_name = req
            .guest_name
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| profile.display_name.clone());

        let mut voice_cfg = profile.voice_config.clone();
        if let Some(act_override) = req.activation_override {
            voice_cfg.activation = act_override;
            if act_override == VoiceActivationMode::Off {
                voice_cfg.preset_id = VoicePresetId::Custom;
                if !req.auto_reply {
                    // Режим «Только текст»: безусловная тишина на уровне сессии до явного включения голоса.
                    voice_cfg.output_enabled = false;
                }
            } else {
                voice_cfg.output_enabled = true;
                if act_override == VoiceActivationMode::WakePhrase && voice_cfg.wake_phrases.is_empty() {
                    let phrase = suggest_wake_phrase(&guest_name)
                        .unwrap_or_else(|| format!("эй {}", guest_name.trim()));
                    voice_cfg.wake_phrases = vec![phrase];
                }
            }
        } else if req.auto_reply && voice_cfg.activation == VoiceActivationMode::Off {
            // Legacy-совместимость для auto_reply=true без явного voice_config.
            voice_cfg.activation = VoiceActivationMode::WakePhrase;
            voice_cfg.output_enabled = true;
            if voice_cfg.wake_phrases.is_empty() {
                let phrase = suggest_wake_phrase(&guest_name)
                    .unwrap_or_else(|| format!("эй {}", guest_name.trim()));
                voice_cfg.wake_phrases = vec![phrase];
            }
        }
        if let Err(errs) = voice_cfg.validate_and_normalize() {
            return Err(SupervisorError::VoiceConfigInvalid(errs));
        }

        let room_key = RoomKey::from_normalized_url(platform, &normalized_url);
        let room_policy = {
            let coord = self.room_coordinator.lock().await;
            // Инвариант: даже при force=true проверяем запрет на два open и конфликт wake-фраз!
            coord.check_join_policy(&room_key, &guest_name, &voice_cfg, None)?
        };

        let effective_voice = EffectiveVoice {
            voice_revision: 1,
            profile_revision: profile.profile_revision.max(1),
            suspended: false,
            config: voice_cfg.clone(),
        };
        let initial_voice_stage = initial_stage_for_voice(&effective_voice);

        // 4. Создаём сессию и изолированную директорию артефактов.
        let mut session = MeetingSession::new(
            &normalized_url,
            platform,
            &profile.id,
            "",
        );
        let session_dir = self.sandbox.prepare_meeting_dir(&session.id)?;
        session.artifacts_dir = session_dir.to_string_lossy().to_string();
        session.title = req.title.clone();
        session.agent_attribution = attribution;
        session.owner_binding_id = req.hermes_binding_id.clone();
        session.voice = Some(effective_voice.clone());

        // 5. Спавним воркер.
        let handle = self
            .spawner
            .spawn(WorkerSpawnContext {
                meeting_id: session.id.clone(),
                profile: profile.clone(),
                profile_dir: provisioned.profile_dir,
                session_dir,
                sandbox: (*self.sandbox).clone(),
            })
            .await?;

        session.worker_pid = Some(handle.pid);
        self.db.insert_meeting(&session, &normalized_url)?;

        let (ended_tx, ended_rx) = watch::channel(false);
        let (ready_tx, ready_rx) = oneshot::channel::<Result<(), String>>();
        let pending_acks: PendingAcks = Arc::new(Mutex::new(HashMap::new()));
        let cmd_tx = handle.cmd_tx.clone();
        {
            let mut guard = self.active.write().await;
            guard.insert(
                session.id.clone(),
                ActiveBot {
                    session: session.clone(),
                    normalized_url: normalized_url.clone(),
                    room_key: room_key.clone(),
                    dialogue_state: DialogueState::Idle,
                    effective_voice: effective_voice.clone(),
                    voice_stage: initial_voice_stage,
                    voice_reason: None,
                    emergency_muted: false,
                    cmd_tx: handle.cmd_tx,
                    kill_tx: handle.kill_tx,
                    ended_rx,
                    pending_acks: pending_acks.clone(),
                },
            );
        }

        // Регистрируем бота в RoomCoordinator и рассылаем обновлённый RoomRoster всей комнате.
        let (roster_rev, roster_bots, roster_sessions, daemon_epoch) = {
            let mut coord = self.room_coordinator.lock().await;
            let mut aliases = vec![guest_name.to_lowercase()];
            if profile.name.to_lowercase() != guest_name.to_lowercase() {
                aliases.push(profile.name.to_lowercase());
            }
            let (rev, entries, sessions) = coord.register_member(
                room_key,
                RoomMember {
                    session_id: session.id.clone(),
                    bot_profile_id: profile.id.clone(),
                    display_name: guest_name.clone(),
                    aliases,
                    platform_peer_id: None,
                    wake_phrases: voice_cfg.wake_phrases.clone(),
                    activation: voice_cfg.activation,
                    output_enabled: voice_cfg.output_enabled,
                    role: room_policy.role,
                },
            );
            (rev, entries, sessions, coord.daemon_epoch().to_string())
        };
        broadcast_room_roster(&self.active, &daemon_epoch, roster_rev, roster_bots, roster_sessions).await;

        // Публикуем начальное событие статуса.
        self.event_bus.publish(
            Some(session.id.clone()),
            DaemonEventPayload::MeetingStatus {
                status: MeetingStatus::Joining,
                in_call: false,
                lobby_waiting: false,
                participants: vec![],
            },
        );

        // 6. Запускаем фоновую обработку WorkerEvent.
        self.spawn_event_pump(
            session.id.clone(),
            handle.event_rx,
            ended_tx,
            pending_acks,
            Some(ready_tx),
        );

        // 7. Собираем эффективный ServiceConfig (P1-04, без логирования секретов) и отправляем Join.
        let mut effective_service_config = self.db.get_service_config().unwrap_or_default();
        // Pass through private IPC only, never widen the sandbox environment allowlist.
        effective_service_config.stt.api_key = crate::services::cloud_key(&effective_service_config.stt);
        self.route_worker_stt(&mut effective_service_config.stt, 8765).await;
        if let Some(ref voice) = profile.tts_voice {
            if !voice.trim().is_empty() {
                effective_service_config.tts.voice = voice.clone();
            }
        }
        if let Some(ref llm_ep) = profile.llm_endpoint {
            if !llm_ep.trim().is_empty() {
                effective_service_config.llm.endpoint = Some(llm_ep.clone());
            }
        }

        let join_cmd = WorkerCommand::Join {
            session_id: session.id.clone(),
            url: normalized_url,
            platform,
            guest_name,
            use_saved_auth: req.use_saved_auth,
            headed: req.headed,
            save_participant_wavs: req.save_participant_wavs,
            language: req.language,
            duration_secs: req.duration_secs,
            auto_reply: req.auto_reply,
            dialogue_prompt: req.dialogue_prompt.or_else(|| {
                if profile.instructions.trim().is_empty() {
                    None
                } else {
                    Some(profile.instructions.clone())
                }
            }),
            bot_profile_id: Some(profile.id),
            service_config: Some(effective_service_config),
            ipc_voice_version: Some(IPC_VOICE_VERSION),
            daemon_epoch: Some(daemon_epoch),
            effective_voice: Some(effective_voice),
            room_policy: Some(room_policy),
            virtual_camera_avatar: req
                .virtual_camera_avatar
                .unwrap_or(profile.virtual_camera_avatar),
        };
        if cmd_tx.send(join_cmd).await.is_err() {
            self.abort_failed_join(&session.id, "worker stdin channel closed immediately").await;
            return Err(SupervisorError::Worker("worker stdin channel closed immediately".to_string()));
        }

        // 7. Ждём подтверждения Ready (или фатальной ошибки/EOF) с таймаутом (P1-01).
        match tokio::time::timeout(DEFAULT_READY_TIMEOUT, ready_rx).await {
            Ok(Ok(Ok(()))) => {
                let updated = self.get_meeting(&session.id).await.unwrap_or(session);
                Ok(updated)
            }
            Ok(Ok(Err(msg))) => {
                self.abort_failed_join(&session.id, &msg).await;
                Err(SupervisorError::Worker(msg))
            }
            Ok(Err(_)) => {
                let msg = "worker exited unexpectedly before ready".to_string();
                self.abort_failed_join(&session.id, &msg).await;
                Err(SupervisorError::Worker(msg))
            }
            Err(_) => {
                let msg = "timed out waiting for worker ready handshake".to_string();
                self.abort_failed_join(&session.id, &msg).await;
                Err(SupervisorError::Worker(msg))
            }
        }
    }

    async fn abort_failed_join(&self, meeting_id: &str, reason: &str) {
        let (roster_update, floor_trans, epoch) = {
            let mut coord = self.room_coordinator.lock().await;
            let (ru, ft) = coord.unregister_member(meeting_id);
            (ru, ft, coord.daemon_epoch().to_string())
        };
        if let Some((rev, bots, sessions)) = roster_update {
            broadcast_room_roster(&self.active, &epoch, rev, bots, sessions).await;
        }
        if let Some(trans) = floor_trans {
            publish_floor_transition(&self.event_bus, &trans, Some(meeting_id.to_string()));
        }
        if let Some(mut bot) = self.active.write().await.remove(meeting_id) {
            if let Some(kill_tx) = bot.kill_tx.take() {
                let _ = kill_tx.send(());
            }
            bot.session.status = MeetingStatus::Error;
            bot.session.ended_at = Some(Utc::now());
            bot.session.leave_reason = Some(reason.to_string());
            let _ = self.db.update_meeting(&bot.session);
            self.event_bus.publish(
                Some(meeting_id.to_string()),
                DaemonEventPayload::MeetingStatus {
                    status: MeetingStatus::Error,
                    in_call: false,
                    lobby_waiting: false,
                    participants: bot.session.participants,
                },
            );
        }
    }

    fn spawn_event_pump(
        &self,
        meeting_id: String,
        mut event_rx: mpsc::Receiver<WorkerEvent>,
        ended_tx: watch::Sender<bool>,
        pending_acks: PendingAcks,
        mut ready_tx: Option<oneshot::Sender<Result<(), String>>>,
    ) {
        let db = self.db.clone();
        let event_bus = self.event_bus.clone();
        let active = self.active.clone();
        let room_coordinator = self.room_coordinator.clone();

        tokio::spawn(async move {
            let mut finalized = false;
            while let Some(event) = event_rx.recv().await {
                match event {
                    WorkerEvent::Ready {
                        worker_pid,
                        ipc_voice_version,
                        capabilities,
                        .. 
                    } => {
                        // Проверяем совместимость голосового IPC если воркер заявил версию.
                        if let Some(ver) = ipc_voice_version {
                            if ver != IPC_VOICE_VERSION {
                                if let Some(tx) = ready_tx.take() {
                                    let _ = tx.send(Err(format!(
                                        "incompatible worker ipc_voice_version={ver}, expected {IPC_VOICE_VERSION}"
                                    )));
                                }
                                continue;
                            }
                            let missing: Vec<&str> = REQUIRED_VOICE_CAPABILITIES
                                .iter()
                                .copied()
                                .filter(|req| !capabilities.iter().any(|c| c == req))
                                .collect();
                            if !missing.is_empty() {
                                if let Some(tx) = ready_tx.take() {
                                    let _ = tx.send(Err(format!(
                                        "worker missing required voice capabilities: {}",
                                        missing.join(", ")
                                    )));
                                }
                                continue;
                            }
                        }
                        if let Some(bot) = active.write().await.get_mut(&meeting_id) {
                            bot.session.worker_pid = Some(worker_pid);
                            let _ = db.update_meeting(&bot.session);
                        }
                        if let Some(tx) = ready_tx.take() {
                            let _ = tx.send(Ok(()));
                        }
                    }
                    WorkerEvent::MeetingStatus {
                        status,
                        in_call,
                        lobby_waiting,
                        participants,
                        ..
                    } => {
                        if let Some(bot) = active.write().await.get_mut(&meeting_id) {
                            bot.session.status = status;
                            bot.session.participants = participants.clone();
                            let _ = db.update_meeting(&bot.session);
                        }
                        event_bus.publish(
                            Some(meeting_id.clone()),
                            DaemonEventPayload::MeetingStatus {
                                status,
                                in_call,
                                lobby_waiting,
                                participants,
                            },
                        );
                    }
                    WorkerEvent::Utterance { mut utterance, .. } => {
                        utterance.meeting_id = meeting_id.clone();
                        if utterance.seq == 0 {
                            utterance.seq = db.next_utterance_seq(&meeting_id).unwrap_or(1);
                        }
                        let saved = match db.insert_utterance(&utterance) {
                            Ok(s) => s,
                            Err(err) => {
                                // Если seq совпал (например после рестарта), пересчитываем seq.
                                tracing::debug!(%err, "retrying utterance insert with next_seq");
                                utterance.seq = db.next_utterance_seq(&meeting_id).unwrap_or(utterance.seq + 1);
                                db.insert_utterance(&utterance).unwrap_or(utterance)
                            }
                        };
                        if let Some(bot) = active.write().await.get_mut(&meeting_id) {
                            bot.session.utterance_count += 1;
                        }
                        event_bus.publish(
                            Some(meeting_id.clone()),
                            DaemonEventPayload::TranscriptUtterance { utterance: saved },
                        );
                    }
                    WorkerEvent::ScreenFrame { frame, .. } => {
                        let _ = db.insert_screen_frame(&meeting_id, &frame);
                        if let Some(bot) = active.write().await.get_mut(&meeting_id) {
                            bot.session.screen_count += 1;
                        }
                        event_bus.publish(
                            Some(meeting_id.clone()),
                            DaemonEventPayload::ScreenFrame { frame },
                        );
                    }
                    WorkerEvent::AudioLevels { levels, .. } => {
                        // RMS-уровни не пишутся в SQLite.
                        event_bus.publish(
                            Some(meeting_id.clone()),
                            DaemonEventPayload::AudioLevels { levels },
                        );
                    }
                    WorkerEvent::DialogueState {
                        state,
                        speech_end_to_first_audio_ms,
                        barge_in_stop_latency_ms,
                        ..
                    } => {
                        if let Some(bot) = active.write().await.get_mut(&meeting_id) {
                            bot.dialogue_state = state;
                        }
                        event_bus.publish(
                            Some(meeting_id.clone()),
                            DaemonEventPayload::DialogueState {
                                state,
                                speech_end_to_first_audio_ms,
                                barge_in_stop_latency_ms,
                            },
                        );
                    }
                    WorkerEvent::CommandResult {
                        request_id,
                        ok,
                        error,
                        duration_ms,
                        error_code,
                        voice_revision,
                        ..
                    } => {
                        if let Some(req_id) = request_id {
                            let tx = pending_acks.lock().await.remove(&req_id);
                            if let Some(tx) = tx {
                                let _ = tx.send(CommandAck {
                                    ok,
                                    error,
                                    error_code,
                                    voice_revision,
                                    duration_ms,
                                });
                            }
                        }
                    }
                    WorkerEvent::SourceSnapshot { self_peer_id, .. } => {
                        let update = {
                            let mut coord = room_coordinator.lock().await;
                            let res = coord.update_member_peer_id(&meeting_id, self_peer_id);
                            res.map(|u| (u, coord.daemon_epoch().to_string()))
                        };
                        if let Some(((rev, bots, sessions), epoch)) = update {
                            broadcast_room_roster(&active, &epoch, rev, bots, sessions).await;
                        }
                    }
                    WorkerEvent::VoiceActivity {
                        capture_ready,
                        active_sources,
                        ..
                    } => {
                        let mut coord = room_coordinator.lock().await;
                        coord.update_voice_activity(&meeting_id, capture_ready, active_sources, now_epoch_ms());
                    }
                    WorkerEvent::FloorIntent {
                        turn_id,
                        speaker_key,
                        kind,
                        addressed_bot_id,
                        ..
                    } => {
                        let decision = {
                            let mut coord = room_coordinator.lock().await;
                            coord.register_intent(
                                &meeting_id,
                                &turn_id,
                                &speaker_key,
                                kind,
                                addressed_bot_id,
                                now_epoch_ms(),
                            )
                        };
                        if let Some(bot) = active.read().await.get(&meeting_id) {
                            let _ = bot.cmd_tx.try_send(WorkerCommand::FloorIntentResult {
                                session_id: meeting_id.clone(),
                                turn_id,
                                reservation_id: decision.reservation_id,
                                error_code: decision.error_code,
                            });
                        }
                    }
                    WorkerEvent::FloorRequest {
                        turn_id,
                        reservation_id,
                        nonce,
                        ..
                    } => {
                        let res = {
                            let mut coord = room_coordinator.lock().await;
                            coord.request_lease(&meeting_id, &reservation_id, &turn_id, now_epoch_ms())
                        };
                        match res {
                            Ok((lease, trans)) => {
                                if let Some(bot) = active.read().await.get(&meeting_id) {
                                    let _ = bot.cmd_tx.try_send(WorkerCommand::FloorResult {
                                        session_id: meeting_id.clone(),
                                        nonce,
                                        turn_id,
                                        lease: Some(lease),
                                        error_code: None,
                                    });
                                }
                                publish_floor_transition(&event_bus, &trans, Some(meeting_id.clone()));
                            }
                            Err(err) => {
                                if let Some(bot) = active.read().await.get(&meeting_id) {
                                    let _ = bot.cmd_tx.try_send(WorkerCommand::FloorResult {
                                        session_id: meeting_id.clone(),
                                        nonce,
                                        turn_id,
                                        lease: None,
                                        error_code: Some(err.code().to_string()),
                                    });
                                }
                            }
                        }
                    }
                    WorkerEvent::FloorRenew {
                        lease_id,
                        fence,
                        nonce,
                        ..
                    } => {
                        let res = {
                            let mut coord = room_coordinator.lock().await;
                            coord.renew_lease(&meeting_id, &lease_id, fence, now_epoch_ms())
                        };
                        if let Some(bot) = active.read().await.get(&meeting_id) {
                            match res {
                                Ok(lease) => {
                                    let _ = bot.cmd_tx.try_send(WorkerCommand::FloorResult {
                                        session_id: meeting_id.clone(),
                                        nonce,
                                        turn_id: String::new(),
                                        lease: Some(lease),
                                        error_code: None,
                                    });
                                }
                                Err(err) => {
                                    let _ = bot.cmd_tx.try_send(WorkerCommand::FloorResult {
                                        session_id: meeting_id.clone(),
                                        nonce,
                                        turn_id: String::new(),
                                        lease: None,
                                        error_code: Some(err.code().to_string()),
                                    });
                                }
                            }
                        }
                    }
                    WorkerEvent::FloorRelease {
                        lease_id,
                        fence,
                        reason,
                        ..
                    } => {
                        let trans = {
                            let mut coord = room_coordinator.lock().await;
                            coord.release_lease(&meeting_id, &lease_id, fence, &reason, now_epoch_ms())
                        };
                        if let Some(t) = trans {
                            publish_floor_transition(&event_bus, &t, Some(meeting_id.clone()));
                        }
                    }
                    WorkerEvent::SpeechProgress {
                        fence,
                        chunk_index,
                        phase,
                        played_ms,
                        echo_signatures,
                        ..
                    } => {
                        let accepted = {
                            let mut coord = room_coordinator.lock().await;
                            coord.accept_speech_progress(
                                &meeting_id,
                                fence,
                                chunk_index,
                                phase,
                                played_ms,
                                echo_signatures,
                                now_epoch_ms(),
                            )
                        };
                        if let Some((maybe_trans, bcast)) = accepted {
                            if let Some(t) = maybe_trans {
                                publish_floor_transition(&event_bus, &t, Some(meeting_id.clone()));
                            }
                            let guard = active.read().await;
                            for peer_sid in bcast.peer_session_ids {
                                if let Some(peer) = guard.get(&peer_sid) {
                                    let _ = peer.cmd_tx.try_send(WorkerCommand::RoomEchoHint {
                                        session_id: peer_sid,
                                        daemon_epoch: bcast.daemon_epoch.clone(),
                                        fence: bcast.fence,
                                        chunk_index: bcast.chunk_index,
                                        phase: bcast.phase,
                                        played_ms: bcast.played_ms,
                                        signatures: bcast.signatures.clone(),
                                        ttl_ms: bcast.ttl_ms,
                                    });
                                }
                            }
                        }
                    }
                    WorkerEvent::VoiceState {
                        voice_revision,
                        stage,
                        reason,
                        turn_id,
                        speech_end_to_first_audio_ms,
                        barge_in_stop_latency_ms,
                        effective_voice,
                        ..
                    } => {
                        if let Some(bot) = active.write().await.get_mut(&meeting_id) {
                            bot.voice_stage = stage;
                            bot.voice_reason = reason;
                            if let Some(ev) = effective_voice {
                                bot.effective_voice = ev.clone();
                                bot.session.voice = Some(ev);
                                let _ = db.update_meeting(&bot.session);
                            }
                        }
                        event_bus.publish(
                            Some(meeting_id.clone()),
                            DaemonEventPayload::VoiceState {
                                voice_revision,
                                stage,
                                reason,
                                turn_id,
                                speech_end_to_first_audio_ms,
                                barge_in_stop_latency_ms,
                            },
                        );
                    }
                    WorkerEvent::Error { message, fatal, .. } => {
                        tracing::warn!(meeting_id = %meeting_id, fatal, %message, "worker error event");
                        if fatal {
                            finalized = true;
                            if let Some(tx) = ready_tx.take() {
                                let _ = tx.send(Err(message.clone()));
                            }
                            if let Some(mut bot) = active.write().await.remove(&meeting_id) {
                                bot.session.status = MeetingStatus::Error;
                                bot.session.ended_at = Some(Utc::now());
                                bot.session.leave_reason = Some(message.clone());
                                let _ = db.update_meeting(&bot.session);
                            }
                            event_bus.publish(
                                Some(meeting_id.clone()),
                                DaemonEventPayload::MeetingStatus {
                                    status: MeetingStatus::Error,
                                    in_call: false,
                                    lobby_waiting: false,
                                    participants: vec![],
                                },
                            );
                            break;
                        }
                    }
                    WorkerEvent::Ended { reason, .. } => {
                        finalized = true;
                        let title = if let Some(mut bot) = active.write().await.remove(&meeting_id) {
                            bot.session.status = MeetingStatus::Ended;
                            bot.session.ended_at = Some(Utc::now());
                            bot.session.leave_reason = Some(reason);
                            let _ = db.update_meeting(&bot.session);
                            bot.session.title
                        } else {
                            None
                        };
                        event_bus.publish(
                            Some(meeting_id.clone()),
                            DaemonEventPayload::MeetingStatus {
                                status: MeetingStatus::Ended,
                                in_call: false,
                                lobby_waiting: false,
                                participants: vec![],
                            },
                        );
                        // Проактивная автогенерация итогов после завершения встречи.
                        if db.get_summary(&meeting_id).ok().flatten().is_none() {
                            let utts = db.list_utterances(&meeting_id, None, None, 2000).unwrap_or_default();
                            let screens = db.list_screen_frames(&meeting_id, 500).unwrap_or_default();
                            let cfg = db.get_service_config().ok();
                            let sum = summary::generate_summary_with_title(
                                &meeting_id,
                                title.as_deref(),
                                &utts,
                                &screens,
                                cfg.as_ref().map(|c| &c.llm),
                            )
                            .await;
                            let _ = db.upsert_summary(&sum);
                        }
                        break;
                    }
                    WorkerEvent::Log { level, message } => {
                        tracing::debug!(meeting_id = %meeting_id, ?level, %message, "worker log");
                    }
                    WorkerEvent::Pong { .. } => {}
                }
            }

            // Сбрасываем незавершённый Ready и все ожидающие CommandResult при завершении/EOF воркера.
            if let Some(tx) = ready_tx.take() {
                let _ = tx.send(Err("worker exited unexpectedly before ready".to_string()));
            }
            {
                let mut pending = pending_acks.lock().await;
                for (_, tx) in pending.drain() {
                    let _ = tx.send(CommandAck {
                        ok: false,
                        error: Some("worker exited unexpectedly".to_string()),
                        error_code: Some("worker_eof".to_string()),
                        voice_revision: None,
                        duration_ms: None,
                    });
                }
            }
            // Освобождаем участие в RoomCoordinator и рассылаем обновлённый ростер.
            {
                let (ru, ft, epoch) = {
                    let mut coord = room_coordinator.lock().await;
                    let (ru, ft) = coord.unregister_member(&meeting_id);
                    (ru, ft, coord.daemon_epoch().to_string())
                };
                if let Some((rev, bots, sessions)) = ru {
                    broadcast_room_roster(&active, &epoch, rev, bots, sessions).await;
                }
                if let Some(trans) = ft {
                    publish_floor_transition(&event_bus, &trans, Some(meeting_id.clone()));
                }
            }

            // Неожиданный EOF / падение воркера без Ended/fatal Error: переводим в Error и освобождаем слот (P1-01).
            if !finalized {
                if let Some(mut bot) = active.write().await.remove(&meeting_id) {
                    let participants = bot.session.participants.clone();
                    bot.session.status = MeetingStatus::Error;
                    bot.session.ended_at = Some(Utc::now());
                    bot.session.leave_reason = Some("worker_unexpected_eof".to_string());
                    let _ = db.update_meeting(&bot.session);
                    event_bus.publish(
                        Some(meeting_id.clone()),
                        DaemonEventPayload::MeetingStatus {
                            status: MeetingStatus::Error,
                            in_call: false,
                            lobby_waiting: false,
                            participants,
                        },
                    );
                }
            }
            let _ = ended_tx.send(true);
        });
    }

    /// Статус всех активных ботов в ферме.
    pub async fn farm_status(&self) -> Vec<BotFarmStatus> {
        let guard = self.active.read().await;
        guard
            .values()
            .map(|bot| BotFarmStatus::from_session(&bot.session))
            .collect()
    }

    /// Число активных встреч.
    pub async fn active_count(&self) -> usize {
        self.active.read().await.len()
    }

    /// Возвращает актуальное состояние встречи (из памяти, если активна, иначе из SQLite).
    pub async fn get_meeting(&self, meeting_id: &str) -> Result<MeetingSession, SupervisorError> {
        let meeting_id = Self::require_meeting_id(meeting_id)?;
        if let Some(bot) = self.active.read().await.get(meeting_id) {
            return Ok(bot.session.clone());
        }
        self.db
            .get_meeting(meeting_id)?
            .ok_or_else(|| SupervisorError::MeetingNotFound(meeting_id.to_string()))
    }

    /// Текущее состояние голосового диалога встречи.
    pub async fn dialogue_state(&self, meeting_id: &str) -> Option<DialogueState> {
        self.active
            .read()
            .await
            .get(meeting_id)
            .map(|b| b.dialogue_state)
    }

    async fn get_active_cmd_handle(
        &self,
        meeting_id: &str,
    ) -> Result<(mpsc::Sender<WorkerCommand>, PendingAcks), SupervisorError> {
        let meeting_id = Self::require_meeting_id(meeting_id)?;
        let guard = self.active.read().await;
        if let Some(bot) = guard.get(meeting_id) {
            return Ok((bot.cmd_tx.clone(), bot.pending_acks.clone()));
        }
        drop(guard);
        if self.db.get_meeting(meeting_id)?.is_some() {
            Err(SupervisorError::MeetingNotActive(meeting_id.to_string()))
        } else {
            Err(SupervisorError::MeetingNotFound(meeting_id.to_string()))
        }
    }

    /// Отправляет команду воркеру и ждёт подтверждения `WorkerEvent::CommandResult` по `request_id` (P1-01).
    async fn send_command_with_ack(
        &self,
        meeting_id: &str,
        cmd_name: &str,
        timeout: Duration,
        build_cmd: impl FnOnce(String) -> WorkerCommand,
    ) -> Result<String, SupervisorError> {
        let (cmd_tx, pending_acks) = self.get_active_cmd_handle(meeting_id).await?;
        let request_id = format!("req_{}", Uuid::new_v4().simple());
        let (ack_tx, ack_rx) = oneshot::channel::<CommandAck>();
        pending_acks.lock().await.insert(request_id.clone(), ack_tx);

        if cmd_tx.send(build_cmd(request_id.clone())).await.is_err() {
            pending_acks.lock().await.remove(&request_id);
            return Err(SupervisorError::Worker("worker command channel closed".to_string()));
        }

        match tokio::time::timeout(timeout, ack_rx).await {
            Ok(Ok(ack)) if ack.ok => Ok(request_id),
            Ok(Ok(ack)) => Err(SupervisorError::Worker(
                ack.error
                    .unwrap_or_else(|| format!("worker rejected {cmd_name} command")),
            )),
            Ok(Err(_)) => Err(SupervisorError::Worker(format!(
                "worker exited before acknowledging {cmd_name}"
            ))),
            Err(_) => {
                pending_acks.lock().await.remove(&request_id);
                Err(SupervisorError::Worker(format!(
                    "timed out waiting for worker ACK on {cmd_name}"
                )))
            }
        }
    }

    /// Произнести реплику в конкретной встрече (строго по явному `meeting_id`, с floor reservation и ACK).
    pub async fn say(
        &self,
        meeting_id: &str,
        text: String,
        voice: Option<String>,
        wait_finish: bool,
    ) -> Result<String, SupervisorError> {
        self.say_with_idempotency(meeting_id, text, voice, wait_finish, None, None)
            .await
    }

    /// Произнести реплику с идемпотентностью по `(meeting_id, caller_id, idempotency_key)` в течение 60 с.
    pub async fn say_with_idempotency(
        &self,
        meeting_id: &str,
        text: String,
        voice: Option<String>,
        wait_finish: bool,
        caller_id: Option<&str>,
        idempotency_key: Option<&str>,
    ) -> Result<String, SupervisorError> {
        let meeting_id = Self::require_meeting_id(meeting_id)?;
        if text.trim().is_empty() {
            return Err(SupervisorError::Worker("say text must not be empty".to_string()));
        }

        // Идемпотентность в окне 60 с.
        let idem_tuple = caller_id
            .zip(idempotency_key)
            .filter(|(c, k)| !c.trim().is_empty() && !k.trim().is_empty())
            .map(|(c, k)| (meeting_id.to_string(), c.trim().to_string(), k.trim().to_string()));
        if let Some(ref key) = idem_tuple {
            let mut cache = self.say_idempotency.lock().await;
            let now = Instant::now();
            cache.retain(|_, (ts, _)| now.duration_since(*ts) <= SAY_IDEMPOTENCY_TTL);
            if let Some((_, existing_req_id)) = cache.get(key) {
                return Ok(existing_req_id.clone());
            }
        }

        // Проверяем emergency_muted и output_enabled до резервации floor.
        {
            let guard = self.active.read().await;
            let Some(bot) = guard.get(meeting_id) else {
                drop(guard);
                if self.db.get_meeting(meeting_id)?.is_some() {
                    return Err(SupervisorError::MeetingNotActive(meeting_id.to_string()));
                }
                return Err(SupervisorError::MeetingNotFound(meeting_id.to_string()));
            };
            if bot.emergency_muted {
                return Err(SupervisorError::EmergencyMuted);
            }
            if !bot.effective_voice.config.output_enabled {
                return Err(SupervisorError::VoiceDisabled);
            }
        }

        let turn_id = format!("turn_say_{}", Uuid::new_v4().simple());
        let reservation_id = {
            let mut coord = self.room_coordinator.lock().await;
            coord.reserve_for_say(meeting_id, &turn_id, now_epoch_ms())?
        };

        let timeout = if wait_finish {
            DEFAULT_SAY_WAIT_TIMEOUT
        } else {
            DEFAULT_COMMAND_TIMEOUT
        };
        let res = self
            .send_command_with_ack(meeting_id, "say", timeout, |request_id| WorkerCommand::Say {
                request_id: Some(request_id),
                text,
                voice,
                wait_finish,
                reservation_id: Some(reservation_id.clone()),
                turn_id: Some(turn_id.clone()),
            })
            .await;

        match res {
            Ok(req_id) => {
                if let Some(key) = idem_tuple {
                    self.say_idempotency
                        .lock()
                        .await
                        .insert(key, (Instant::now(), req_id.clone()));
                }
                Ok(req_id)
            }
            Err(err) => {
                // При сбое/таймауте немедленно отзываем reservation/lease (no late playback).
                let (revoked_lease, trans, epoch) = {
                    let mut coord = self.room_coordinator.lock().await;
                    let (rl, tr) = coord.revoke_session(meeting_id, "say_failed_or_timeout");
                    (rl, tr, coord.daemon_epoch().to_string())
                };
                if let Some(lease) = revoked_lease {
                    if let Some(bot) = self.active.read().await.get(meeting_id) {
                        let _ = bot.cmd_tx.try_send(WorkerCommand::FloorRevoke {
                            session_id: meeting_id.to_string(),
                            daemon_epoch: epoch,
                            lease_id: lease.lease_id,
                            fence: lease.fence,
                            reason: "say_failed_or_timeout".to_string(),
                        });
                    }
                }
                if let Some(t) = trans {
                    publish_floor_transition(&self.event_bus, &t, Some(meeting_id.to_string()));
                }
                Err(err)
            }
        }
    }

    /// Возвращает актуальный голосовой снимок встречи (`GET /api/v1/meetings/{id}/voice`).
    pub async fn get_voice_snapshot(&self, meeting_id: &str) -> Result<MeetingVoiceSnapshot, SupervisorError> {
        let meeting_id = Self::require_meeting_id(meeting_id)?;
        let guard = self.active.read().await;
        if let Some(bot) = guard.get(meeting_id) {
            let (room_busy, room_bots) = {
                let coord = self.room_coordinator.lock().await;
                (
                    coord.is_room_busy_for(meeting_id, now_epoch_ms()),
                    coord.room_bots_for(meeting_id),
                )
            };
            return Ok(MeetingVoiceSnapshot {
                effective_voice: bot.effective_voice.clone(),
                stage: bot.voice_stage,
                reason: bot.voice_reason,
                room_busy,
                emergency_muted: bot.emergency_muted,
                room_bots,
            });
        }
        drop(guard);
        let session = self
            .db
            .get_meeting(meeting_id)?
            .ok_or_else(|| SupervisorError::MeetingNotFound(meeting_id.to_string()))?;
        let effective_voice = session.voice.unwrap_or_else(|| EffectiveVoice {
            voice_revision: 1,
            profile_revision: 1,
            suspended: true,
            config: VoiceModeConfig::quiet_secretary(),
        });
        Ok(MeetingVoiceSnapshot {
            effective_voice,
            stage: VoiceStage::Idle,
            reason: Some(VoiceReason::VoiceDisabled),
            room_busy: false,
            emergency_muted: false,
            room_bots: Vec::new(),
        })
    }

    /// Атомарно обновляет голосовые настройки живой встречи (`PUT /api/v1/meetings/{id}/voice`).
    pub async fn configure_voice(
        &self,
        meeting_id: &str,
        expected_voice_revision: u64,
        mut config: VoiceModeConfig,
        suspended: bool,
    ) -> Result<MeetingVoiceSnapshot, SupervisorError> {
        let meeting_id = Self::require_meeting_id(meeting_id)?;
        let (cur_rev, src_prof_rev) = {
            let guard = self.active.read().await;
            let Some(bot) = guard.get(meeting_id) else {
                drop(guard);
                if self.db.get_meeting(meeting_id)?.is_some() {
                    return Err(SupervisorError::MeetingNotActive(meeting_id.to_string()));
                }
                return Err(SupervisorError::MeetingNotFound(meeting_id.to_string()));
            };
            (
                bot.effective_voice.voice_revision,
                bot.effective_voice.profile_revision,
            )
        };
        if cur_rev != expected_voice_revision {
            return Err(SupervisorError::RevisionConflict {
                expected: expected_voice_revision,
                actual: cur_rev,
            });
        }
        if let Err(errs) = config.validate_and_normalize() {
            return Err(SupervisorError::VoiceConfigInvalid(errs));
        }

        // Проверяем и обновляем политику комнаты до применения.
        let (roster_rev, roster_bots, roster_sessions, epoch) = {
            let mut coord = self.room_coordinator.lock().await;
            let (rev, bots, sessions) = coord.update_member_voice(meeting_id, &config)?;
            (rev, bots, sessions, coord.daemon_epoch().to_string())
        };
        if !roster_sessions.is_empty() {
            broadcast_room_roster(&self.active, &epoch, roster_rev, roster_bots, roster_sessions).await;
        }

        let next_effective = EffectiveVoice {
            voice_revision: cur_rev + 1,
            profile_revision: src_prof_rev,
            suspended,
            config,
        };
        let next_stage = initial_stage_for_voice(&next_effective);

        self.send_command_with_ack(
            meeting_id,
            "configure_voice",
            DEFAULT_COMMAND_TIMEOUT,
            |request_id| WorkerCommand::ConfigureVoice {
                session_id: meeting_id.to_string(),
                request_id: Some(request_id),
                expected_voice_revision,
                effective_voice: next_effective.clone(),
            },
        )
        .await?;

        if let Some(bot) = self.active.write().await.get_mut(meeting_id) {
            bot.effective_voice = next_effective.clone();
            bot.voice_stage = next_stage;
            bot.session.voice = Some(next_effective.clone());
            let _ = self.db.update_meeting(&bot.session);
        }
        self.get_voice_snapshot(meeting_id).await
    }

    /// Экстренная остановка речи с latched mute (`POST /api/v1/meetings/{id}/voice/stop`).
    pub async fn voice_stop(&self, meeting_id: &str) -> Result<String, SupervisorError> {
        let meeting_id = Self::require_meeting_id(meeting_id)?;
        // Немедленно отзываем floor lease/reservation в координаторе комнаты.
        let (revoked_lease, trans, epoch) = {
            let mut coord = self.room_coordinator.lock().await;
            let (rl, tr) = coord.revoke_session(meeting_id, "emergency_stop");
            (rl, tr, coord.daemon_epoch().to_string())
        };
        if let Some(lease) = revoked_lease {
            if let Some(bot) = self.active.read().await.get(meeting_id) {
                let _ = bot.cmd_tx.try_send(WorkerCommand::FloorRevoke {
                    session_id: meeting_id.to_string(),
                    daemon_epoch: epoch,
                    lease_id: lease.lease_id,
                    fence: lease.fence,
                    reason: "emergency_stop".to_string(),
                });
            }
        }
        if let Some(t) = trans {
            publish_floor_transition(&self.event_bus, &t, Some(meeting_id.to_string()));
        }

        let req_id = self
            .send_command_with_ack(
                meeting_id,
                "voice_stop",
                DEFAULT_COMMAND_TIMEOUT,
                |request_id| WorkerCommand::VoiceStop {
                    session_id: meeting_id.to_string(),
                    request_id: Some(request_id),
                    reason: "owner_emergency_stop".to_string(),
                },
            )
            .await?;

        if let Some(bot) = self.active.write().await.get_mut(meeting_id) {
            bot.emergency_muted = true;
            bot.voice_stage = VoiceStage::Interrupted;
            bot.voice_reason = Some(VoiceReason::Cancelled);
        }
        Ok(req_id)
    }

    /// Явное снятие latched mute (`POST /api/v1/meetings/{id}/voice/resume-output`).
    /// Не включает автоответ само по себе и не выдаёт floor.
    pub async fn voice_resume_output(&self, meeting_id: &str) -> Result<MeetingVoiceSnapshot, SupervisorError> {
        let meeting_id = Self::require_meeting_id(meeting_id)?;
        self.send_command_with_ack(
            meeting_id,
            "set_mic_muted",
            DEFAULT_COMMAND_TIMEOUT,
            |request_id| WorkerCommand::SetMicMuted {
                request_id: Some(request_id),
                muted: false,
            },
        )
        .await?;
        if let Some(bot) = self.active.write().await.get_mut(meeting_id) {
            bot.emergency_muted = false;
            bot.voice_stage = initial_stage_for_voice(&bot.effective_voice);
            bot.voice_reason = None;
        }
        self.get_voice_snapshot(meeting_id).await
    }

    /// Включить/выключить/настроить голосовой диалог (строго по явному `meeting_id`, с ожиданием ACK).
    pub async fn set_dialogue(
        &self,
        meeting_id: &str,
        req: DialogueControlRequest,
    ) -> Result<String, SupervisorError> {
        let meeting_id = Self::require_meeting_id(meeting_id)?;
        self.send_command_with_ack(
            meeting_id,
            "set_dialogue",
            DEFAULT_COMMAND_TIMEOUT,
            |request_id| WorkerCommand::SetDialogue {
                request_id: Some(request_id),
                enabled: req.enabled,
                system_prompt: req.system_prompt,
                voice: req.voice,
                model: req.model,
                standby: req.standby,
            },
        )
        .await
    }

    /// Запросить немедленный захват слайда экрана (строго по явному `meeting_id`, с ожиданием ACK).
    pub async fn capture_screen(&self, meeting_id: &str) -> Result<String, SupervisorError> {
        let meeting_id = Self::require_meeting_id(meeting_id)?;
        self.send_command_with_ack(
            meeting_id,
            "capture_screen_now",
            DEFAULT_COMMAND_TIMEOUT,
            |request_id| WorkerCommand::CaptureScreenNow {
                request_id: Some(request_id),
            },
        )
        .await
    }

    /// Принудительный flush аудио-треков встречи (строго по явному `meeting_id`, с ожиданием ACK).
    pub async fn flush(&self, meeting_id: &str) -> Result<String, SupervisorError> {
        let meeting_id = Self::require_meeting_id(meeting_id)?;
        self.send_command_with_ack(
            meeting_id,
            "flush_tracks",
            DEFAULT_COMMAND_TIMEOUT,
            |request_id| WorkerCommand::FlushTracks {
                request_id: Some(request_id),
            },
        )
        .await
    }

    /// Сгенерировать (или перегенерировать) Proactive Summary & Action Plan для встречи.
    pub async fn generate_summary(&self, meeting_id: &str) -> Result<MeetingSummary, SupervisorError> {
        let meeting_id = Self::require_meeting_id(meeting_id)?;
        let meeting = self.get_meeting(meeting_id).await?;
        let utts = self.db.list_utterances(meeting_id, None, None, 2000)?;
        let screens = self.db.list_screen_frames(meeting_id, 500)?;
        let cfg = self.db.get_service_config().ok();
        let generated = summary::generate_summary_with_title(
            meeting_id,
            meeting.title.as_deref(),
            &utts,
            &screens,
            cfg.as_ref().map(|c| &c.llm),
        )
        .await;
        self.db.upsert_summary(&generated)?;
        Ok(generated)
    }

    /// Graceful leave + принудительный kill при таймауте + финализация в SQLite (строго по явному `meeting_id`).
    pub async fn leave_meeting(
        &self,
        meeting_id: &str,
        reason: Option<String>,
    ) -> Result<MeetingSession, SupervisorError> {
        let meeting_id = Self::require_meeting_id(meeting_id)?;
        let reason_str = reason
            .filter(|r| !r.trim().is_empty())
            .unwrap_or_else(|| "client_request".to_string());

        let (cmd_tx, mut ended_rx, pending_acks) = {
            let mut guard = self.active.write().await;
            let Some(bot) = guard.get_mut(meeting_id) else {
                drop(guard);
                if let Some(existing) = self.db.get_meeting(meeting_id)? {
                    return Ok(existing);
                }
                return Err(SupervisorError::MeetingNotFound(meeting_id.to_string()));
            };
            bot.session.status = MeetingStatus::Leaving;
            let _ = self.db.update_meeting(&bot.session);
            (bot.cmd_tx.clone(), bot.ended_rx.clone(), bot.pending_acks.clone())
        };

        let request_id = format!("req_{}", Uuid::new_v4().simple());
        let (ack_tx, ack_rx) = oneshot::channel::<CommandAck>();
        pending_acks.lock().await.insert(request_id.clone(), ack_tx);

        if cmd_tx
            .send(WorkerCommand::Leave {
                request_id: Some(request_id.clone()),
                reason: reason_str.clone(),
            })
            .await
            .is_err()
        {
            pending_acks.lock().await.remove(&request_id);
        } else {
            // Ждём CommandResult ACK или завершения Ended (до 5 секунд).
            let wait_leave = async {
                let got_ack_before_end = tokio::select! {
                    ack = ack_rx => {
                        if let Ok(ack) = ack {
                            if !ack.ok {
                                return Err(SupervisorError::Worker(
                                    ack.error.unwrap_or_else(|| "worker rejected leave command".to_string()),
                                ));
                            }
                        }
                        true
                    }
                    _ = ended_rx.wait_for(|v| *v) => false,
                };
                if got_ack_before_end && !*ended_rx.borrow() {
                    let _ = tokio::time::timeout(Duration::from_secs(3), ended_rx.wait_for(|v| *v)).await;
                }
                Ok(())
            };
            match tokio::time::timeout(Duration::from_secs(5), wait_leave).await {
                Ok(Err(err)) => return Err(err),
                _ => {}
            }
            pending_acks.lock().await.remove(&request_id);
        }

        if let Some(mut bot) = self.active.write().await.remove(meeting_id) {
            let (ru, ft, epoch) = {
                let mut coord = self.room_coordinator.lock().await;
                let (ru, ft) = coord.unregister_member(meeting_id);
                (ru, ft, coord.daemon_epoch().to_string())
            };
            if let Some((rev, bots, sessions)) = ru {
                broadcast_room_roster(&self.active, &epoch, rev, bots, sessions).await;
            }
            if let Some(trans) = ft {
                publish_floor_transition(&self.event_bus, &trans, Some(meeting_id.to_string()));
            }
            if let Some(kill_tx) = bot.kill_tx.take() {
                let _ = kill_tx.send(());
            }
            bot.session.status = MeetingStatus::Ended;
            bot.session.ended_at = Some(Utc::now());
            bot.session.leave_reason = Some(reason_str);
            let _ = self.db.update_meeting(&bot.session);
            self.event_bus.publish(
                Some(meeting_id.to_string()),
                DaemonEventPayload::MeetingStatus {
                    status: MeetingStatus::Ended,
                    in_call: false,
                    lobby_waiting: false,
                    participants: bot.session.participants.clone(),
                },
            );
        }

        // Убеждаемся, что сводка создана.
        if self.db.get_summary(meeting_id)?.is_none() {
            let _ = self.generate_summary(meeting_id).await;
        }

        self.get_meeting(meeting_id).await
    }

    /// Graceful остановка всех активных ботов при выключении демона.
    pub async fn shutdown_all(&self) {
        let ids: Vec<String> = self.active.read().await.keys().cloned().collect();
        for id in ids {
            let _ = self.leave_meeting(&id, Some("daemon_shutdown".to_string())).await;
        }
    }
}

fn initial_stage_for_voice(ev: &EffectiveVoice) -> VoiceStage {
    if ev.suspended || !ev.config.output_enabled {
        VoiceStage::Idle
    } else {
        match ev.config.activation {
            VoiceActivationMode::Off => VoiceStage::Idle,
            VoiceActivationMode::WakePhrase => VoiceStage::Standby,
            VoiceActivationMode::Open => VoiceStage::Listening,
        }
    }
}

async fn broadcast_room_roster(
    active: &Arc<RwLock<HashMap<String, ActiveBot>>>,
    daemon_epoch: &str,
    roster_rev: u64,
    bots: Vec<RoomBotEntry>,
    sessions: Vec<String>,
) {
    let guard = active.read().await;
    for sid in sessions {
        if let Some(bot) = guard.get(&sid) {
            let _ = bot.cmd_tx.try_send(WorkerCommand::RoomRoster {
                session_id: sid,
                daemon_epoch: daemon_epoch.to_string(),
                roster_rev,
                ttl_ms: ROOM_ROSTER_TTL_MS,
                bots: bots.clone(),
            });
        }
    }
}

fn publish_floor_transition(
    event_bus: &EventBus,
    trans: &FloorTransition,
    meeting_id: Option<String>,
) {
    let target = meeting_id.or_else(|| trans.owner_meeting_id.clone());
    event_bus.publish(
        target,
        DaemonEventPayload::FloorChanged {
            owner_meeting_id: trans.owner_meeting_id.clone(),
            state: trans.state,
            reason: trans.reason.clone(),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_supervisor() -> (tempfile::TempDir, BotSupervisor) {
        let tmp = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(Database::open_in_memory().expect("db"));
        let bus = Arc::new(EventBus::with_defaults());
        let sandbox = Arc::new(CeSandbox::new(tmp.path()).expect("sandbox"));
        let spawner = Arc::new(MockWorkerSpawner::new());
        (tmp, BotSupervisor::new(db, bus, sandbox, spawner))
    }

    #[test]
    fn url_normalization_and_allowlist_rules() {
        let (p1, u1) = normalize_meeting_url("https://Meet.Google.com/ABC-defg-HIJ/?authuser=1#top").unwrap();
        assert_eq!(p1, PlatformId::GoogleMeet);
        assert_eq!(u1, "https://meet.google.com/abc-defg-hij");

        let (p2, u2) = normalize_meeting_url("telemost.yandex.ru/j/1234567890?from=web").unwrap();
        assert_eq!(p2, PlatformId::YandexTelemost);
        assert_eq!(u2, "https://telemost.yandex.ru/j/1234567890");

        for bad in [
            "",
            "http://meet.google.com/abc-defg-hij",
            "https://meet.google.com/",
            "https://meet.google.com.evil.com/abc-defg-hij",
            "https://user@meet.google.com/abc-defg-hij",
            "https://telemost.yandex.ru/not-a-room",
            "javascript:alert(1)",
            "file:///etc/passwd",
        ] {
            assert!(normalize_meeting_url(bad).is_err(), "must reject {bad:?}");
        }
    }

    #[tokio::test]
    async fn bot_farm_supports_multiple_meetings_dedup_and_strict_ids() {
        let (_tmp, sup) = make_supervisor();

        // 1. Подключаем 2 одновременные встречи (Google Meet + Yandex Telemost).
        let s1 = sup
            .join_meeting(JoinMeetingRequest::minimal("https://meet.google.com/abc-defg-hij"), None)
            .await
            .expect("join 1");
        let s2 = sup
            .join_meeting(JoinMeetingRequest::minimal("https://telemost.yandex.ru/j/987654321"), None)
            .await
            .expect("join 2");
        assert_eq!(sup.active_count().await, 2);

        // 2. Дубликат URL (с другим регистром и query) отклоняется без force.
        let dup = sup
            .join_meeting(JoinMeetingRequest::minimal("https://MEET.GOOGLE.COM/ABC-DEFG-HIJ?pli=1"), None)
            .await;
        assert!(matches!(dup, Err(SupervisorError::DuplicateMeeting { .. })));

        // 3. С force=true дубль разрешён.
        let mut forced_req = JoinMeetingRequest::minimal("https://meet.google.com/abc-defg-hij");
        forced_req.force = true;
        let s3 = sup.join_meeting(forced_req, None).await.expect("forced join");
        assert_eq!(sup.active_count().await, 3);

        // 4. Пустой meeting_id всегда отвергается (никакой автоподстановки последней встречи!).
        assert!(matches!(
            sup.say("", "Привет".to_string(), None, false).await,
            Err(SupervisorError::MissingMeetingId)
        ));
        assert!(matches!(
            sup.leave_meeting("   ", None).await,
            Err(SupervisorError::MissingMeetingId)
        ));

        // 5. Say + capture_screen + leave по явному ID.
        sup.say(&s1.id, "Решили запустить релиз завтра.".to_string(), None, false)
            .await
            .expect("say");
        sup.capture_screen(&s1.id).await.expect("screen");
        tokio::time::sleep(Duration::from_millis(60)).await;

        let ended = sup.leave_meeting(&s1.id, Some("done".to_string())).await.expect("leave");
        assert_eq!(ended.status, MeetingStatus::Ended);
        assert_eq!(sup.active_count().await, 2);

        // Проверяем сохранённую автосводку до ручной перегенерации.
        let auto = sup.db.get_summary(&s1.id).unwrap().expect("automatic summary");
        assert_eq!(auto.source.as_deref(), Some("offline"));
        assert!(!auto.key_decisions.is_empty());
        let sum = sup.generate_summary(&s1.id).await.expect("summary");
        assert!(!sum.key_decisions.is_empty());

        sup.leave_meeting(&s2.id, None).await.expect("leave 2");
        sup.leave_meeting(&s3.id, None).await.expect("leave 3");
        assert_eq!(sup.active_count().await, 0);
    }

    #[tokio::test]
    async fn automatic_and_manual_briefings_pass_the_meeting_title() {
        use axum::{routing::post, Json, Router};
        use serde_json::{json, Value};

        let (_tmp, sup) = make_supervisor();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut cfg = sup.db.get_service_config().unwrap();
        cfg.llm.endpoint = Some(format!("http://{}", listener.local_addr().unwrap()));
        cfg.llm.model = Some("test-model".into());
        sup.db.save_service_config(&cfg).unwrap();
        let app = Router::new().route(
            "/chat/completions",
            post(|Json(body): Json<Value>| async move {
                let input = body["messages"][1]["content"].as_str().unwrap();
                let content = if input.contains("Q4 release review") {
                    r#"{"executive_summary":"Release reviewed."}"#
                } else {
                    "{}"
                };
                Json(json!({"choices": [{"message": {"content": content}}]}))
            }),
        );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let mut req = JoinMeetingRequest::minimal("https://meet.google.com/abc-defg-hij");
        req.title = Some("Q4 release review".into());
        let id = sup.join_meeting(req, None).await.unwrap().id;
        sup.say(&id, "We shipped the update.".into(), None, false).await.unwrap();
        sup.leave_meeting(&id, None).await.unwrap();
        let auto = sup.db.get_summary(&id).unwrap().expect("automatic summary");
        assert_eq!(auto.source.as_deref(), Some("llm"));
        let manual = sup.generate_summary(&id).await.unwrap();
        assert_eq!(manual.executive_summary, "Release reviewed.");
    }

    #[test]
    fn parse_worker_args_handles_flags_and_quotes() {
        assert_eq!(
            ProcessWorkerSpawner::parse_worker_args("--dry-run --label \"my bot\" 'extra'"),
            vec!["--dry-run", "--label", "my bot", "extra"]
        );
        assert!(ProcessWorkerSpawner::parse_worker_args("   ").is_empty());
    }

    struct RejectingAndCrashingSpawner {
        crash_on_say: bool,
    }

    #[async_trait]
    impl WorkerSpawner for RejectingAndCrashingSpawner {
        async fn spawn(&self, ctx: WorkerSpawnContext) -> Result<WorkerHandle, SupervisorError> {
            let (cmd_tx, mut cmd_rx) = mpsc::channel::<WorkerCommand>(16);
            let (event_tx, event_rx) = mpsc::channel::<WorkerEvent>(32);
            let (kill_tx, _kill_rx) = oneshot::channel::<()>();
            let crash_on_say = self.crash_on_say;
            let mid = ctx.meeting_id.clone();
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        WorkerCommand::Join { session_id, platform, .. } => {
                            let _ = event_tx.send(WorkerEvent::Ready {
                                session_id: session_id.clone(),
                                worker_pid: 9999,
                                platform,
                                artifacts_dir: ctx.session_dir.to_string_lossy().to_string(),
                                browser: Some("test".to_string()),
                                ipc_voice_version: Some(IPC_VOICE_VERSION),
                                capabilities: REQUIRED_VOICE_CAPABILITIES
                                    .iter()
                                    .map(|s| (*s).to_string())
                                    .collect(),
                            }).await;
                            let _ = event_tx.send(WorkerEvent::MeetingStatus {
                                session_id,
                                status: MeetingStatus::InCall,
                                in_call: true,
                                lobby_waiting: false,
                                participants: vec![],
                            }).await;
                        }
                        WorkerCommand::Say { request_id, .. } => {
                            if crash_on_say {
                                // Внезапное падение / EOF без CommandResult и без Ended.
                                drop(event_tx);
                                return;
                            }
                            let _ = event_tx.send(WorkerEvent::CommandResult {
                                session_id: Some(mid.clone()),
                                request_id,
                                ok: false,
                                error: Some("sandbox denied meeting_say".to_string()),
                                duration_ms: Some(1),
                                error_code: Some("sandbox_policy_violation".to_string()),
                                voice_revision: None,
                            }).await;
                        }
                        WorkerCommand::Leave { request_id, reason } => {
                            let _ = event_tx.send(WorkerEvent::CommandResult {
                                session_id: Some(mid.clone()),
                                request_id,
                                ok: true,
                                error: None,
                                duration_ms: Some(1),
                                error_code: None,
                                voice_revision: None,
                            }).await;
                            let _ = event_tx.send(WorkerEvent::Ended {
                                session_id: mid.clone(),
                                reason,
                                utterance_count: 0,
                                screen_count: 0,
                                artifacts_dir: ctx.session_dir.to_string_lossy().to_string(),
                            }).await;
                            return;
                        }
                        _ => {}
                    }
                }
            });
            Ok(WorkerHandle {
                pid: 9999,
                cmd_tx,
                event_rx,
                kill_tx: Some(kill_tx),
            })
        }
    }

    #[tokio::test]
    async fn command_result_failure_returns_error_and_eof_marks_meeting_error() {
        // 1. CommandResult ok=false -> supervisor.say должен вернуть Err (P1-01).
        let tmp1 = tempfile::tempdir().unwrap();
        let db1 = Arc::new(Database::open_in_memory().unwrap());
        let bus1 = Arc::new(EventBus::with_defaults());
        let sb1 = Arc::new(CeSandbox::new(tmp1.path()).unwrap());
        let sup1 = BotSupervisor::new(
            db1,
            bus1,
            sb1,
            Arc::new(RejectingAndCrashingSpawner { crash_on_say: false }),
        );
        let s1 = sup1
            .join_meeting(JoinMeetingRequest::minimal("https://meet.google.com/abc-defg-hij"), None)
            .await
            .expect("join");
        let err = sup1
            .say(&s1.id, "запрещённая фраза".to_string(), None, false)
            .await
            .expect_err("say must fail when worker returns ok: false");
        assert!(err.to_string().contains("sandbox denied meeting_say"));
        sup1.leave_meeting(&s1.id, None).await.expect("leave");

        // 2. Внезапный EOF/падение воркера -> MeetingStatus::Error, active_count=0, событие в EventBus.
        let tmp2 = tempfile::tempdir().unwrap();
        let db2 = Arc::new(Database::open_in_memory().unwrap());
        let bus2 = Arc::new(EventBus::with_defaults());
        let sb2 = Arc::new(CeSandbox::new(tmp2.path()).unwrap());
        let sup2 = BotSupervisor::new(
            db2,
            bus2.clone(),
            sb2,
            Arc::new(RejectingAndCrashingSpawner { crash_on_say: true }),
        );
        let s2 = sup2
            .join_meeting(JoinMeetingRequest::minimal("https://meet.google.com/xyz-uvwx-rst"), None)
            .await
            .expect("join 2");
        let err2 = sup2
            .say(&s2.id, "crash trigger".to_string(), None, false)
            .await
            .expect_err("say must fail when worker crashes");
        assert!(err2.to_string().contains("exited"));

        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(sup2.active_count().await, 0);
        let crashed = sup2.get_meeting(&s2.id).await.expect("get crashed meeting");
        assert_eq!(crashed.status, MeetingStatus::Error);
        let events = bus2.replay_since(0, Some(&s2.id));
        assert!(events.iter().any(|e| matches!(
            e.payload,
            DaemonEventPayload::MeetingStatus { status: MeetingStatus::Error, .. }
        )));
    }

    struct SharedRecordingJoinSpawner {
        seen: Arc<std::sync::Mutex<Vec<bool>>>,
    }

    #[async_trait]
    impl WorkerSpawner for SharedRecordingJoinSpawner {
        async fn spawn(&self, ctx: WorkerSpawnContext) -> Result<WorkerHandle, SupervisorError> {
            let (cmd_tx, mut cmd_rx) = mpsc::channel::<WorkerCommand>(16);
            let (event_tx, event_rx) = mpsc::channel::<WorkerEvent>(32);
            let (kill_tx, _kill_rx) = oneshot::channel::<()>();
            let seen = self.seen.clone();
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        WorkerCommand::Join {
                            session_id,
                            platform,
                            virtual_camera_avatar,
                            ..
                        } => {
                            seen.lock().unwrap().push(virtual_camera_avatar);
                            let _ = event_tx
                                .send(WorkerEvent::Ready {
                                    session_id: session_id.clone(),
                                    worker_pid: 7777,
                                    platform,
                                    artifacts_dir: ctx.session_dir.to_string_lossy().to_string(),
                                    browser: Some("test".to_string()),
                                    ipc_voice_version: Some(IPC_VOICE_VERSION),
                                    capabilities: REQUIRED_VOICE_CAPABILITIES
                                        .iter()
                                        .map(|s| (*s).to_string())
                                        .collect(),
                                })
                                .await;
                            let _ = event_tx
                                .send(WorkerEvent::MeetingStatus {
                                    session_id,
                                    status: MeetingStatus::InCall,
                                    in_call: true,
                                    lobby_waiting: false,
                                    participants: vec![],
                                })
                                .await;
                        }
                        WorkerCommand::Leave { request_id, reason } => {
                            let _ = event_tx
                                .send(WorkerEvent::CommandResult {
                                    session_id: Some(ctx.meeting_id.clone()),
                                    request_id,
                                    ok: true,
                                    error: None,
                                    duration_ms: Some(1),
                                    error_code: None,
                                    voice_revision: None,
                                })
                                .await;
                            let _ = event_tx
                                .send(WorkerEvent::Ended {
                                    session_id: ctx.meeting_id.clone(),
                                    reason,
                                    utterance_count: 0,
                                    screen_count: 0,
                                    artifacts_dir: ctx.session_dir.to_string_lossy().to_string(),
                                })
                                .await;
                            return;
                        }
                        _ => {}
                    }
                }
            });
            Ok(WorkerHandle {
                pid: 7777,
                cmd_tx,
                event_rx,
                kill_tx: Some(kill_tx),
            })
        }
    }

    #[tokio::test]
    async fn join_resolves_virtual_camera_avatar_from_request_or_profile() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Arc::new(Database::open_in_memory().unwrap());
        let bus = Arc::new(EventBus::with_defaults());
        let sb = Arc::new(CeSandbox::new(tmp.path()).unwrap());
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sup = BotSupervisor::new(
            db.clone(),
            bus,
            sb,
            Arc::new(SharedRecordingJoinSpawner { seen: seen.clone() }),
        );

        // 1. По умолчанию профиль = true, req = None -> Join получает true.
        let s1 = sup
            .join_meeting(JoinMeetingRequest::minimal("https://meet.google.com/abc-defg-hij"), None)
            .await
            .expect("join 1");
        sup.leave_meeting(&s1.id, None).await.expect("leave 1");

        // 2. В профиле virtual_camera_avatar = false, req = None -> Join получает false.
        let mut no_cam_profile = BotProfile::new("nocam", "NoCam Bot", callega_protocol::BotMode::HermesConnected);
        no_cam_profile.id = "bot_nocam".to_string();
        no_cam_profile.virtual_camera_avatar = false;
        db.upsert_bot_profile(&no_cam_profile).unwrap();

        let mut req2 = JoinMeetingRequest::minimal("https://meet.google.com/abc-defg-hij");
        req2.bot_profile_id = Some("bot_nocam".to_string());
        let s2 = sup.join_meeting(req2, None).await.expect("join 2");
        sup.leave_meeting(&s2.id, None).await.expect("leave 2");

        // 3. В профиле false, но req.virtual_camera_avatar = Some(true) -> Join получает true.
        let mut req3 = JoinMeetingRequest::minimal("https://meet.google.com/abc-defg-hij");
        req3.bot_profile_id = Some("bot_nocam".to_string());
        req3.virtual_camera_avatar = Some(true);
        let s3 = sup.join_meeting(req3, None).await.expect("join 3");
        sup.leave_meeting(&s3.id, None).await.expect("leave 3");

        assert_eq!(*seen.lock().unwrap(), vec![true, false, true]);
    }
}
