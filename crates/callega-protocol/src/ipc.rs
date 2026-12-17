//! Строгий JSONL IPC-контракт между `callega-daemon` (Rust) и Python-воркером
//! `callega-core` (BotSessionRunner): по одной JSON-строке на сообщение,
//! tagged enum `#[serde(tag = "type", rename_all = "snake_case")]`.
//!
//! * [`WorkerCommand`] — Rust → Python (stdin воркера).
//! * [`WorkerEvent`] — Python → Rust (stdout воркера).
//!
//! Для кодирования/декодирования строк используйте [`encode_command_line`] /
//! [`decode_command_line`] / [`encode_event_line`] / [`decode_event_line`].

use serde::{Deserialize, Serialize};

use crate::meeting::{
    DialogueState, MeetingStatus, Participant, PlatformId, ScreenFrame, SpeakerLevel, Utterance,
};
use crate::services::ServiceConfig;
use crate::voice::{
    ActiveVoiceSource, EffectiveVoice, FloorIntentKind, FloorLease, RoomBotEntry, RoomPolicy,
    SourcePeerInfo, SourceTrackInfo, SpeechPhase, VoiceReason, VoiceStage,
};

/// Ошибка JSONL IPC.
#[derive(Debug, thiserror::Error)]
pub enum IpcError {
    /// Строка не является валидным JSON-сообщением контракта.
    #[error("invalid JSONL IPC line: {0}")]
    Json(#[from] serde_json::Error),
    /// Пустая (или только whitespace) строка.
    #[error("empty IPC line")]
    EmptyLine,
}

fn default_true() -> bool {
    true
}

fn default_guest_name() -> String {
    "Callega".to_string()
}

fn default_language() -> String {
    "ru".to_string()
}

fn default_leave_reason() -> String {
    "client_request".to_string()
}

/// Уровень лога воркера.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogLevel {
    Trace,
    Debug,
    Info,
    Warn,
    Error,
}

/// Команда Rust-супервизора Python-воркеру (одна JSONL-строка в stdin).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WorkerCommand {
    /// Подключиться к встрече по URL из allowlist.
    Join {
        session_id: String,
        /// URL строго из allowlist (проверен супервизором до спавна).
        url: String,
        platform: PlatformId,
        /// Отображаемое имя бота-гостя.
        #[serde(default = "default_guest_name")]
        guest_name: String,
        /// Использовать сохранённую авторизацию платформы.
        #[serde(default)]
        use_saved_auth: bool,
        /// Запуск браузера с окном (для отладки/интерактивного входа).
        #[serde(default)]
        headed: bool,
        /// Сохранять поканальные WAV участников.
        #[serde(default = "default_true")]
        save_participant_wavs: bool,
        /// Язык STT (`ru` по умолчанию).
        #[serde(default = "default_language")]
        language: String,
        /// Ограничение длительности встречи (секунды).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_secs: Option<u64>,
        /// Автоответы бота (Callega Built-In).
        #[serde(default)]
        auto_reply: bool,
        /// Системный промпт автономного диалога.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dialogue_prompt: Option<String>,
        /// Профиль бота Bot Farm.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bot_profile_id: Option<String>,
        /// Эффективная конфигурация STT/TTS/LLM сервисов (не логировать секреты).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        service_config: Option<ServiceConfig>,
        /// Версия голосового IPC-протокола (1).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ipc_voice_version: Option<u16>,
        /// Эпоха daemon для fencing lease.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        daemon_epoch: Option<String>,
        /// Эффективный голосовой снимок встречи.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effective_voice: Option<EffectiveVoice>,
        /// Политика роли бота в комнате.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        room_policy: Option<RoomPolicy>,
        /// Виртуальный анимированный аватар камеры в звонке.
        #[serde(default = "default_true")]
        virtual_camera_avatar: bool,
    },
    /// Произнести реплику через WebAudio micBus (48 кГц).
    Say {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        text: String,
        /// Голос TTS (override профиля, например `ru_m5`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        voice: Option<String>,
        /// Дождаться окончания проигрывания.
        #[serde(default)]
        wait_finish: bool,
        /// Идентификатор резервации floor (выдан daemon до старта `say`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reservation_id: Option<String>,
        /// Идентификатор хода для корреляции с floor и speech_progress.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
    },
    /// Заглушить/включить микрофон бота.
    SetMicMuted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        muted: bool,
    },
    /// Включить/выключить/перенастроить голосовой диалог на лету.
    SetDialogue {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        enabled: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        system_prompt: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        voice: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        standby: Option<bool>,
    },
    /// Принудительный захват кадра шаринга прямо сейчас.
    CaptureScreenNow {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
    },
    /// Flush всех WebRTC-треков (`__flushAllTracks` по всем фреймам).
    FlushTracks {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
    },
    /// Graceful выход: flush, закрытие WAV, финальные артефакты.
    Leave {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(default = "default_leave_reason")]
        reason: String,
    },
    /// Проверка живости воркера.
    Ping {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
    },
    /// Атомарно обновить голосовой снимок в живой сессии.
    ConfigureVoice {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        expected_voice_revision: u64,
        effective_voice: EffectiveVoice,
    },
    /// Запросить readback текущего голосового состояния и снимка воркера.
    QueryVoice {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
    },
    /// Экстренная остановка речи (latched mute, закрытие micBus gate, отмена LLM/TTS).
    VoiceStop {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(default)]
        reason: String,
    },
    /// Актуальный snapshot соседних ботов комнаты (D→W, рассылка и heartbeat 500 мс).
    RoomRoster {
        session_id: String,
        daemon_epoch: String,
        roster_rev: u64,
        ttl_ms: u32,
        #[serde(default)]
        bots: Vec<RoomBotEntry>,
    },
    /// Результат заявки `floor_intent` (резервация до вызова LLM).
    FloorIntentResult {
        session_id: String,
        turn_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reservation_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error_code: Option<String>,
    },
    /// Результат `floor_request` / `floor_renew`.
    FloorResult {
        session_id: String,
        nonce: String,
        turn_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lease: Option<FloorLease>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error_code: Option<String>,
    },
    /// Немедленный отзыв права речи (закрыть gate, отменить TTS/LLM).
    FloorRevoke {
        session_id: String,
        daemon_epoch: String,
        lease_id: String,
        fence: u64,
        reason: String,
    },
    /// Временная эхо-подсказка о речи соседнего бота (без текста и PCM, TTL <= 800 мс).
    RoomEchoHint {
        session_id: String,
        daemon_epoch: String,
        fence: u64,
        chunk_index: u32,
        phase: SpeechPhase,
        played_ms: u64,
        #[serde(default)]
        signatures: Vec<String>,
        ttl_ms: u32,
    },
}

/// Событие Python-воркера супервизору (одна JSONL-строка в stdout).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WorkerEvent {
    /// Воркер поднялся и готов к подключению.
    Ready {
        session_id: String,
        worker_pid: u32,
        platform: PlatformId,
        /// Директория артефактов встречи.
        artifacts_dir: String,
        /// Версия/описание браузера.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        browser: Option<String>,
        /// Поддерживаемая версия голосового IPC.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ipc_voice_version: Option<u16>,
        /// Поддерживаемые capabilities воркера (`room_floor_v1`, `mic_watchdog_v1`, `source_identity_v1`).
        #[serde(default)]
        capabilities: Vec<String>,
    },
    /// Смена состояния встречи + участники.
    MeetingStatus {
        session_id: String,
        status: MeetingStatus,
        in_call: bool,
        lobby_waiting: bool,
        #[serde(default)]
        participants: Vec<Participant>,
    },
    /// Новая распознанная реплика (или реплика бота).
    Utterance {
        session_id: String,
        utterance: Utterance,
    },
    /// Новый (или revisit) кадр шаринга экрана.
    ScreenFrame {
        session_id: String,
        frame: ScreenFrame,
    },
    /// RMS-уровни активных спикеров (10–15 Гц, не пишутся в SQLite).
    AudioLevels {
        session_id: String,
        #[serde(default)]
        levels: Vec<SpeakerLevel>,
    },
    /// Состояние голосового диалога + метрики латентности.
    DialogueState {
        session_id: String,
        state: DialogueState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        speech_end_to_first_audio_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        barge_in_stop_latency_ms: Option<u64>,
    },
    /// Результат выполнения команды.
    CommandResult {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error_code: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        voice_revision: Option<u64>,
    },
    /// Структурный лог воркера.
    Log {
        level: LogLevel,
        message: String,
    },
    /// Ошибка воркера (`fatal: true` — воркер умирает).
    Error {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        message: String,
        #[serde(default)]
        fatal: bool,
    },
    /// Встреча завершена, артефакты финализированы.
    Ended {
        session_id: String,
        reason: String,
        utterance_count: u64,
        screen_count: u64,
        artifacts_dir: String,
    },
    /// Ответ на `Ping`.
    Pong {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        worker_pid: u32,
    },
    /// Актуальный снимок участников и WebRTC-треков комнаты (W→D).
    SourceSnapshot {
        session_id: String,
        roster_seq: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        self_peer_id: Option<String>,
        #[serde(default)]
        peers: Vec<SourcePeerInfo>,
        #[serde(default)]
        tracks: Vec<SourceTrackInfo>,
    },
    /// Актуальная голосовая активность в комнате (W→D, heartbeat 100 мс).
    VoiceActivity {
        session_id: String,
        roster_rev: u64,
        activity_seq: u64,
        capture_ready: bool,
        #[serde(default)]
        active_sources: Vec<ActiveVoiceSource>,
    },
    /// Заявка воркера на генерацию ответа до вызова LLM (W→D).
    FloorIntent {
        session_id: String,
        turn_id: String,
        voice_revision: u64,
        speaker_key: String,
        kind: FloorIntentKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        addressed_bot_id: Option<String>,
    },
    /// Запрос аренды права речи перед подачей первого аудио-чанка (W→D).
    FloorRequest {
        session_id: String,
        turn_id: String,
        reservation_id: String,
        voice_revision: u64,
        nonce: String,
    },
    /// Продление активной аренды права речи (W→D, каждые 400 мс).
    FloorRenew {
        session_id: String,
        lease_id: String,
        fence: u64,
        nonce: String,
    },
    /// Освобождение аренды после закрытия browser gate (W→D).
    FloorRelease {
        session_id: String,
        lease_id: String,
        fence: u64,
        reason: String,
        gate_closed: bool,
    },
    /// Прогресс воспроизведения чанка речи (W→D, пересылается соседям как `room_echo_hint`).
    SpeechProgress {
        session_id: String,
        turn_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        fence: u64,
        chunk_index: u32,
        phase: SpeechPhase,
        played_ms: u64,
        #[serde(default)]
        echo_signatures: Vec<String>,
    },
    /// Детальное состояние голосового конвейера и readback `query_voice` (W→D).
    VoiceState {
        session_id: String,
        voice_revision: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        stage: VoiceStage,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<VoiceReason>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        speech_end_to_first_audio_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        barge_in_stop_latency_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effective_voice: Option<EffectiveVoice>,
    },
}

/// Кодирует команду в одну JSONL-строку (без завершающего перевода строки).
pub fn encode_command_line(command: &WorkerCommand) -> Result<String, IpcError> {
    Ok(serde_json::to_string(command)?)
}

/// Декодирует одну строку stdin IPC (краевые пробелы/переводы строк обрезаются).
pub fn decode_command_line(line: &str) -> Result<WorkerCommand, IpcError> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Err(IpcError::EmptyLine);
    }
    Ok(serde_json::from_str(trimmed)?)
}

/// Кодирует событие в одну JSONL-строку (без завершающего перевода строки).
pub fn encode_event_line(event: &WorkerEvent) -> Result<String, IpcError> {
    Ok(serde_json::to_string(event)?)
}

/// Декодирует одну строку stdout IPC (краевые пробелы/переводы строк обрезаются).
pub fn decode_event_line(line: &str) -> Result<WorkerEvent, IpcError> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Err(IpcError::EmptyLine);
    }
    Ok(serde_json::from_str(trimmed)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::de::DeserializeOwned;

    fn fixed_ts() -> chrono::DateTime<chrono::Utc> {
        "2026-12-11T17:25:14.312Z".parse().expect("valid timestamp")
    }

    fn round_trip<T: Serialize + DeserializeOwned>(value: &T) -> T {
        let json = serde_json::to_string(value).expect("serialize");
        serde_json::from_str(&json).expect("deserialize")
    }

    fn sample_utterance(seq: u64) -> Utterance {
        Utterance {
            id: seq,
            seq,
            meeting_id: "gm_abc_20261211_1720".to_string(),
            speaker: "Никита".to_string(),
            text: "Давайте посмотрим на архитектуру шлюза.".to_string(),
            start_ms: 312_400,
            end_ms: 315_100,
            is_bot: false,
            source: crate::meeting::UtteranceSource::WebrtcStt,
            stt_backend: Some("gigaam-v4".to_string()),
            confidence: None,
            agent_session_id: None,
            source_kind: None,
            platform_peer_id: None,
            dialogue_filter_reason: None,
            interrupted: false,
            played_ms: None,
            created_at: fixed_ts(),
        }
    }

    fn sample_frame(frame_id: &str) -> ScreenFrame {
        ScreenFrame {
            frame_id: frame_id.to_string(),
            dhash: "9f8a7b6c5d4e3f21".to_string(),
            presenter: "Screen Share".to_string(),
            file_path: "screens/f_0001.webp".to_string(),
            width: 1920,
            height: 1080,
            size_bytes: 148_320,
            digest_text: "Слайд: архитектура".to_string(),
            is_revisit: false,
            revisit_of_frame: None,
            captured_at: fixed_ts(),
        }
    }

    fn sample_commands() -> Vec<WorkerCommand> {
        vec![
            WorkerCommand::Join {
                session_id: "gm_s1".to_string(),
                url: "https://meet.google.com/abc-defg-hij".to_string(),
                platform: PlatformId::GoogleMeet,
                guest_name: "Callega".to_string(),
                use_saved_auth: false,
                headed: false,
                save_participant_wavs: true,
                language: "ru".to_string(),
                duration_secs: Some(2700),
                auto_reply: false,
                dialogue_prompt: None,
                bot_profile_id: Some("bot_default".to_string()),
                service_config: None,
                ipc_voice_version: Some(1),
                daemon_epoch: Some("ep_1".to_string()),
                effective_voice: None,
                room_policy: None,
                virtual_camera_avatar: true,
            },
            WorkerCommand::Join {
                session_id: "yt_s2".to_string(),
                url: "https://telemost.yandex.ru/j/123456".to_string(),
                platform: PlatformId::YandexTelemost,
                guest_name: "Callega".to_string(),
                use_saved_auth: true,
                headed: true,
                save_participant_wavs: true,
                language: "ru".to_string(),
                duration_secs: None,
                auto_reply: true,
                dialogue_prompt: Some("Ты краткий ассистент".to_string()),
                bot_profile_id: None,
                service_config: Some(ServiceConfig::default()),
                ipc_voice_version: Some(1),
                daemon_epoch: None,
                effective_voice: None,
                room_policy: None,
                virtual_camera_avatar: false,
            },
            WorkerCommand::Say {
                request_id: Some("req-1".to_string()),
                text: "Привет, я Callega.".to_string(),
                voice: Some("ru_m5".to_string()),
                wait_finish: false,
                reservation_id: None,
                turn_id: None,
            },
            WorkerCommand::SetMicMuted {
                request_id: None,
                muted: true,
            },
            WorkerCommand::SetDialogue {
                request_id: Some("req-2".to_string()),
                enabled: true,
                system_prompt: Some("Отвечай 1-2 предложениями".to_string()),
                voice: None,
                model: Some("qwen3".to_string()),
                standby: Some(true),
            },
            WorkerCommand::CaptureScreenNow {
                request_id: Some("req-3".to_string()),
            },
            WorkerCommand::FlushTracks { request_id: None },
            WorkerCommand::Leave {
                request_id: Some("req-4".to_string()),
                reason: "client_request".to_string(),
            },
            WorkerCommand::Ping { request_id: None },
        ]
    }

    fn sample_events() -> Vec<WorkerEvent> {
        vec![
            WorkerEvent::Ready {
                session_id: "gm_s1".to_string(),
                worker_pid: 4242,
                platform: PlatformId::GoogleMeet,
                artifacts_dir: "C:/artifacts/gm_s1".to_string(),
                browser: Some("Chrome 158".to_string()),
                ipc_voice_version: Some(1),
                capabilities: vec!["room_floor_v1".to_string()],
            },
            WorkerEvent::MeetingStatus {
                session_id: "gm_s1".to_string(),
                status: MeetingStatus::InCall,
                in_call: true,
                lobby_waiting: false,
                participants: vec![Participant {
                    display_name: "Никита".to_string(),
                    platform_peer_id: None,
                    is_bot: false,
                    audio_seconds: 12.5,
                    utterance_count: 3,
                    first_seen_at: fixed_ts(),
                    last_seen_at: fixed_ts(),
                }],
            },
            WorkerEvent::Utterance {
                session_id: "gm_s1".to_string(),
                utterance: sample_utterance(42),
            },
            WorkerEvent::ScreenFrame {
                session_id: "gm_s1".to_string(),
                frame: sample_frame("f_0001"),
            },
            WorkerEvent::AudioLevels {
                session_id: "gm_s1".to_string(),
                levels: vec![
                    SpeakerLevel {
                        speaker: "Никита".to_string(),
                        rms: 0.42,
                        speaking: true,
                    },
                    SpeakerLevel {
                        speaker: "Callega".to_string(),
                        rms: 0.0,
                        speaking: false,
                    },
                ],
            },
            WorkerEvent::DialogueState {
                session_id: "gm_s1".to_string(),
                state: DialogueState::Speaking,
                speech_end_to_first_audio_ms: Some(310),
                barge_in_stop_latency_ms: Some(1),
            },
            WorkerEvent::CommandResult {
                session_id: Some("gm_s1".to_string()),
                request_id: Some("req-1".to_string()),
                ok: true,
                error: None,
                duration_ms: Some(1820),
                error_code: None,
                voice_revision: None,
            },
            WorkerEvent::CommandResult {
                session_id: None,
                request_id: None,
                ok: false,
                error: Some("meeting not in call".to_string()),
                duration_ms: None,
                error_code: Some("meeting_not_in_call".to_string()),
                voice_revision: None,
            },
            WorkerEvent::Log {
                level: LogLevel::Info,
                message: "joined as guest".to_string(),
            },
            WorkerEvent::Error {
                session_id: Some("gm_s1".to_string()),
                message: "browser crashed".to_string(),
                fatal: true,
            },
            WorkerEvent::Ended {
                session_id: "gm_s1".to_string(),
                reason: "duration_elapsed".to_string(),
                utterance_count: 118,
                screen_count: 9,
                artifacts_dir: "C:/artifacts/gm_s1".to_string(),
            },
            WorkerEvent::Pong {
                request_id: Some("req-5".to_string()),
                worker_pid: 4242,
            },
        ]
    }

    #[test]
    fn worker_command_round_trip_all_variants() {
        for command in sample_commands() {
            assert_eq!(round_trip(&command), command, "command: {command:?}");
        }
    }

    #[test]
    fn worker_command_tag_is_snake_case_type() {
        for (command, tag) in [
            (sample_commands()[0].clone(), "join"),
            (sample_commands()[2].clone(), "say"),
            (sample_commands()[3].clone(), "set_mic_muted"),
            (sample_commands()[4].clone(), "set_dialogue"),
            (sample_commands()[5].clone(), "capture_screen_now"),
            (sample_commands()[6].clone(), "flush_tracks"),
            (sample_commands()[7].clone(), "leave"),
            (sample_commands()[8].clone(), "ping"),
        ] {
            let json = serde_json::to_value(&command).expect("serialize");
            assert_eq!(json["type"], serde_json::json!(tag), "command: {command:?}");
        }
    }

    #[test]
    fn worker_command_defaults_apply_from_minimal_json() {
        // Минимальный join без опциональных полей → строгие дефолты.
        let command: WorkerCommand = serde_json::from_value(serde_json::json!({
            "type": "join",
            "session_id": "gm_s3",
            "url": "https://meet.google.com/xyz",
            "platform": "google_meet"
        }))
        .expect("deserialize");
        match command {
            WorkerCommand::Join {
                session_id,
                guest_name,
                language,
                use_saved_auth,
                headed,
                save_participant_wavs,
                duration_secs,
                auto_reply,
                virtual_camera_avatar,
                ..
            } => {
                assert_eq!(session_id, "gm_s3");
                assert_eq!(guest_name, "Callega");
                assert_eq!(language, "ru");
                assert!(!use_saved_auth);
                assert!(!headed);
                assert!(save_participant_wavs);
                assert_eq!(duration_secs, None);
                assert!(!auto_reply);
                assert!(virtual_camera_avatar);
            }
            other => panic!("expected Join, got {other:?}"),
        }
    }

    #[test]
    fn worker_event_round_trip_all_variants() {
        for event in sample_events() {
            assert_eq!(round_trip(&event), event, "event: {event:?}");
        }
    }

    #[test]
    fn worker_event_tag_is_snake_case_type() {
        for (event, tag) in [
            (sample_events()[0].clone(), "ready"),
            (sample_events()[1].clone(), "meeting_status"),
            (sample_events()[2].clone(), "utterance"),
            (sample_events()[3].clone(), "screen_frame"),
            (sample_events()[4].clone(), "audio_levels"),
            (sample_events()[5].clone(), "dialogue_state"),
            (sample_events()[6].clone(), "command_result"),
            (sample_events()[8].clone(), "log"),
            (sample_events()[9].clone(), "error"),
            (sample_events()[10].clone(), "ended"),
            (sample_events()[11].clone(), "pong"),
        ] {
            let json = serde_json::to_value(&event).expect("serialize");
            assert_eq!(json["type"], serde_json::json!(tag), "event: {event:?}");
        }
    }

    #[test]
    fn worker_event_jsonl_line_helpers_round_trip() {
        for event in sample_events() {
            let line = encode_event_line(&event).expect("encode");
            assert!(!line.contains('\n'), "one JSONL line, no embedded newline");
            // Реальные строки IPC приходят с завершающим \n и пробелами.
            let noisy = format!("  {line} \r\n");
            let back = decode_event_line(&noisy).expect("decode");
            assert_eq!(back, event);
        }
        for command in sample_commands() {
            let line = encode_command_line(&command).expect("encode");
            assert!(!line.contains('\n'));
            let back = decode_command_line(&format!("{line}\n")).expect("decode");
            assert_eq!(back, command);
        }
    }

    #[test]
    fn ipc_rejects_empty_and_unknown_lines() {
        for line in ["", "   ", "\n", "\r\n"] {
            assert!(matches!(
                decode_command_line(line),
                Err(IpcError::EmptyLine)
            ));
            assert!(matches!(decode_event_line(line), Err(IpcError::EmptyLine)));
        }
        // Неизвестный type тега — ошибка контракта, а не тихий пропуск.
        assert!(decode_command_line(r#"{"type":"rm_rf"}"#).is_err());
        assert!(decode_event_line(r#"{"type":"nope"}"#).is_err());
        // Не-JSON.
        assert!(decode_event_line("not json at all").is_err());
    }
}
