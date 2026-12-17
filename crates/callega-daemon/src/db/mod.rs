//! SQLite-хранилище Callega (`rusqlite` bundled, WAL + FTS5).
//!
//! Таблицы: `meetings`, `utterances` (+ FTS5 `utterances_fts`), `screen_frames`,
//! `bot_profiles`, `summaries`, `agent_audit`, `service_configs`, `api_tokens`.

use std::path::Path;
use std::sync::Mutex;

use callega_protocol::{
    ActionItem, AgentAttribution, AgentAuditEntry, AgentAuditEventType, AuditResultStatus,
    BotMode, BotProfile, DecisionItem, EffectiveVoice, HermesBinding, HermesBindingStatus,
    HermesTarget, MeetingSession, MeetingStatus, MeetingSummary, Participant, PlatformId,
    ResponseStyle, SandboxPolicy, ScreenFrame, ServiceConfig, SourceKind, SummaryChapter,
    SummaryQuote, Utterance, UtteranceSource, VoiceActivationMode, VoiceDefaultsV1,
    VoiceModeConfig, VoiceReason,
};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

const SCHEMA_SQL: &str = include_str!("schema.sql");

/// Ошибка слоя БД.
#[derive(Debug, thiserror::Error)]
pub enum DbError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("database lock poisoned")]
    LockPoisoned,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

/// Результат полнотекстового поиска по транскриптам (FTS5).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranscriptSearchHit {
    pub utterance: Utterance,
    pub snippet: String,
    pub rank: f64,
}

/// Запись Bearer API-токена в БД (без plaintext-секрета).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiTokenRecord {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing)]
    pub token_hash: String,
    pub scopes: Vec<String>,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<DateTime<Utc>>,
}

/// Строка таблицы `hermes_bindings` (включая служебный `token_id` и `operation_id`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HermesBindingRow {
    pub binding: HermesBinding,
    pub token_id: String,
    pub expected_config_digest: Option<String>,
    pub operation_id: String,
}

/// Фильтр списка встреч.
#[derive(Debug, Clone, Default)]
pub struct MeetingListFilter {
    pub status: Option<MeetingStatus>,
    pub platform: Option<PlatformId>,
    pub limit: usize,
    pub offset: usize,
}

/// Фильтр журнала аудита.
#[derive(Debug, Clone, Default)]
pub struct AuditListFilter {
    pub meeting_id: Option<String>,
    pub agent_session_id: Option<String>,
    pub event_type: Option<AgentAuditEventType>,
    pub limit: usize,
}

/// Потокобезопасный репозиторий SQLite WAL + FTS5.
pub struct Database {
    conn: Mutex<Connection>,
}

impl Database {
    /// Открывает (или создаёт) SQLite-файл, включает WAL и применяет DDL.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, DbError> {
        let path = path.as_ref();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let conn = Connection::open(path)?;
        Self::init_connection(conn)
    }

    /// In-memory база для быстрых unit/integration тестов.
    pub fn open_in_memory() -> Result<Self, DbError> {
        let conn = Connection::open_in_memory()?;
        Self::init_connection(conn)
    }

    fn init_connection(mut conn: Connection) -> Result<Self, DbError> {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch(SCHEMA_SQL)?;
        Self::run_migrations(&mut conn)?;
        let db = Self {
            conn: Mutex::new(conn),
        };
        db.seed_default_profiles()?;
        Ok(db)
    }

    /// Транзакционная миграция схемы SQLite на основе `PRAGMA user_version`
    /// (v1: Voice Mode + Hermes Bindings; v2: разделы и источник автосводки).
    fn run_migrations(conn: &mut Connection) -> Result<(), DbError> {
        let user_version: i64 = conn.query_row("PRAGMA user_version;", [], |row| row.get(0))?;
        if user_version < 1 {
            let tx = conn.transaction()?;
            ensure_column(&tx, "bot_profiles", "voice_config_json", "TEXT")?;
            ensure_column(&tx, "bot_profiles", "profile_revision", "INTEGER NOT NULL DEFAULT 1")?;
            ensure_column(&tx, "meetings", "owner_binding_id", "TEXT")?;
            ensure_column(&tx, "meetings", "effective_voice_json", "TEXT")?;
            ensure_column(&tx, "utterances", "source_kind", "TEXT")?;
            ensure_column(&tx, "utterances", "platform_peer_id", "TEXT")?;
            ensure_column(&tx, "utterances", "dialogue_filter_reason", "TEXT")?;
            ensure_column(&tx, "utterances", "interrupted", "INTEGER NOT NULL DEFAULT 0")?;
            ensure_column(&tx, "utterances", "played_ms", "INTEGER")?;

            // Мигрируем существующие legacy профили без `voice_config_json`:
            // activation=off (безопасный дефолт), output_enabled=voice_enabled, barge_in.enabled=barge_in_enabled.
            let legacy_rows: Vec<(String, i64, i64)> = {
                let mut stmt = tx.prepare(
                    "SELECT id, voice_enabled, barge_in_enabled FROM bot_profiles WHERE voice_config_json IS NULL",
                )?;
                let iter = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
                let mut out = Vec::new();
                for item in iter {
                    out.push(item?);
                }
                out
            };
            for (id, voice_enabled, barge_in_enabled) in legacy_rows {
                let mut vc = VoiceModeConfig::quiet_secretary();
                vc.activation = VoiceActivationMode::Off;
                vc.output_enabled = voice_enabled != 0;
                vc.barge_in.enabled = barge_in_enabled != 0;
                let json = serde_json::to_string(&vc)?;
                tx.execute(
                    "UPDATE bot_profiles SET voice_config_json = ?2, profile_revision = COALESCE(profile_revision, 1) WHERE id = ?1",
                    params![id, json],
                )?;
            }

            tx.execute_batch("PRAGMA user_version = 1;")?;
            tx.commit()?;
        }
        if user_version < 2 {
            let tx = conn.transaction()?;
            for column in ["key_topics_json", "completed_work_json"] {
                ensure_column(&tx, "summaries", column, "TEXT NOT NULL DEFAULT '[]'")?;
            }
            ensure_column(&tx, "summaries", "source", "TEXT")?;
            ensure_column(&tx, "summaries", "model", "TEXT")?;
            tx.execute_batch("PRAGMA user_version = 2;")?;
            tx.commit()?;
        }
        if user_version < 3 {
            let tx = conn.transaction()?;
            ensure_column(
                &tx,
                "bot_profiles",
                "virtual_camera_avatar",
                "INTEGER NOT NULL DEFAULT 1",
            )?;
            for column in [
                "chapters_json",
                "decisions_detailed_json",
                "notable_quotes_json",
            ] {
                ensure_column(&tx, "summaries", column, "TEXT NOT NULL DEFAULT '[]'")?;
            }
            tx.execute_batch("PRAGMA user_version = 3;")?;
            tx.commit()?;
        }
        Ok(())
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, DbError> {
        self.conn.lock().map_err(|_| DbError::LockPoisoned)
    }

    /// Проверяет, что journal_mode установлен (в файловой БД это `wal`, в in-memory — `memory`).
    pub fn journal_mode(&self) -> Result<String, DbError> {
        let conn = self.lock()?;
        let mode: String = conn.query_row("PRAGMA journal_mode;", [], |row| row.get(0))?;
        Ok(mode)
    }

    /// Создаёт базовые профили (Hermes-connected и Callega Built-In), если таблица пуста.
    pub fn seed_default_profiles(&self) -> Result<(), DbError> {
        let existing = self.list_bot_profiles()?;
        if existing.is_empty() {
            let mut hermes = BotProfile::hermes_connected_default();
            hermes.id = "bot_hermes_default".to_string();
            self.upsert_bot_profile(&hermes)?;

            let mut builtin = BotProfile::built_in_default();
            builtin.id = "bot_callega_builtin".to_string();
            builtin.instructions =
                "Ты встроенный помощник Callega на встрече. Отвечай кратко, по делу, 1-2 предложения без markdown.".to_string();
            self.upsert_bot_profile(&builtin)?;
        }
        Ok(())
    }

    // =========================================================================
    // Bot Profiles CRUD
    // =========================================================================

    pub fn upsert_bot_profile(&self, profile: &BotProfile) -> Result<(), DbError> {
        let conn = self.lock()?;
        Self::write_bot_profile(&conn, profile)
    }

    /// Проверяем UNIQUE до записи файлов, но публикуем профиль только после провижининга.
    pub(crate) fn upsert_bot_profile_with<T, E: From<DbError>>(
        &self,
        profile: &BotProfile,
        provision: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, E> {
        let mut conn = self.lock()?;
        let tx = conn.transaction().map_err(DbError::from)?;
        Self::write_bot_profile(&tx, profile)?;
        let result = provision()?;
        tx.commit().map_err(DbError::from)?;
        Ok(result)
    }

    fn write_bot_profile(conn: &Connection, profile: &BotProfile) -> Result<(), DbError> {
        let now = Utc::now().to_rfc3339();
        let mode_str = enum_to_snake(&profile.mode)?;
        let style_str = enum_to_snake(&profile.response_style)?;
        let sandbox_json = serde_json::to_string(&profile.sandbox)?;
        let voice_config_json = serde_json::to_string(&profile.voice_config)?;
        conn.execute(
            "INSERT INTO bot_profiles (
                id, name, mode, display_name, instructions, response_style,
                voice_enabled, barge_in_enabled, sandbox_json, llm_endpoint, tts_voice,
                voice_config_json, profile_revision, virtual_camera_avatar,
                created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?15)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                mode = excluded.mode,
                display_name = excluded.display_name,
                instructions = excluded.instructions,
                response_style = excluded.response_style,
                voice_enabled = excluded.voice_enabled,
                barge_in_enabled = excluded.barge_in_enabled,
                sandbox_json = excluded.sandbox_json,
                llm_endpoint = excluded.llm_endpoint,
                tts_voice = excluded.tts_voice,
                voice_config_json = excluded.voice_config_json,
                profile_revision = excluded.profile_revision,
                virtual_camera_avatar = excluded.virtual_camera_avatar,
                updated_at = excluded.updated_at",
            params![
                profile.id,
                profile.name,
                mode_str,
                profile.display_name,
                profile.instructions,
                style_str,
                bool_to_int(profile.voice_enabled),
                bool_to_int(profile.barge_in_enabled),
                sandbox_json,
                profile.llm_endpoint,
                profile.tts_voice,
                voice_config_json,
                profile.profile_revision.max(1) as i64,
                bool_to_int(profile.virtual_camera_avatar),
                now,
            ],
        )?;
        Ok(())
    }

    pub fn get_bot_profile(&self, id: &str) -> Result<Option<BotProfile>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, name, mode, display_name, instructions, response_style,
                    voice_enabled, barge_in_enabled, sandbox_json, llm_endpoint, tts_voice,
                    voice_config_json, profile_revision, virtual_camera_avatar
             FROM bot_profiles WHERE id = ?1",
        )?;
        let row = stmt
            .query_row(params![id], map_bot_profile_row)
            .optional()?;
        row.transpose()
    }

    pub fn list_bot_profiles(&self) -> Result<Vec<BotProfile>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, name, mode, display_name, instructions, response_style,
                    voice_enabled, barge_in_enabled, sandbox_json, llm_endpoint, tts_voice,
                    voice_config_json, profile_revision, virtual_camera_avatar
             FROM bot_profiles ORDER BY created_at ASC, id ASC",
        )?;
        let rows = stmt.query_map([], map_bot_profile_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r??);
        }
        Ok(out)
    }

    pub fn delete_bot_profile(&self, id: &str) -> Result<bool, DbError> {
        let conn = self.lock()?;
        let affected = conn.execute("DELETE FROM bot_profiles WHERE id = ?1", params![id])?;
        Ok(affected > 0)
    }

    // =========================================================================
    // Meetings CRUD
    // =========================================================================

    /// Воркеры предыдущего процесса не переходят к новому супервизору.
    pub(crate) fn end_stale_meetings(&self) -> Result<(), DbError> {
        self.lock()?.execute(
            "UPDATE meetings SET status = 'ended', ended_at = COALESCE(ended_at, ?1)
             WHERE status IN ('in_call', 'joining', 'lobby', 'leaving')",
            [Utc::now().to_rfc3339()],
        )?;
        Ok(())
    }

    pub fn insert_meeting(&self, session: &MeetingSession, normalized_url: &str) -> Result<(), DbError> {
        let conn = self.lock()?;
        let platform_str = enum_to_snake(&session.platform)?;
        let status_str = enum_to_snake(&session.status)?;
        let participants_json = serde_json::to_string(&session.participants)?;
        let attr_json = session
            .agent_attribution
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let voice_json = session
            .voice
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        conn.execute(
            "INSERT INTO meetings (
                id, url, normalized_url, platform, bot_profile_id, status, title,
                participants_json, utterance_count, screen_count, started_at, ended_at,
                worker_pid, agent_attribution_json, artifacts_dir, leave_reason,
                stt_backend, tts_backend, owner_binding_id, effective_voice_json
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)",
            params![
                session.id,
                session.url,
                normalized_url,
                platform_str,
                session.bot_profile_id,
                status_str,
                session.title,
                participants_json,
                session.utterance_count as i64,
                session.screen_count as i64,
                session.started_at.to_rfc3339(),
                session.ended_at.map(|t| t.to_rfc3339()),
                session.worker_pid.map(|p| p as i64),
                attr_json,
                session.artifacts_dir,
                session.leave_reason,
                session.stt_backend,
                session.tts_backend,
                session.owner_binding_id,
                voice_json,
            ],
        )?;
        Ok(())
    }

    pub fn update_meeting(&self, session: &MeetingSession) -> Result<bool, DbError> {
        let conn = self.lock()?;
        let status_str = enum_to_snake(&session.status)?;
        let participants_json = serde_json::to_string(&session.participants)?;
        let attr_json = session
            .agent_attribution
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let voice_json = session
            .voice
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let affected = conn.execute(
            "UPDATE meetings SET
                status = ?2,
                title = ?3,
                participants_json = ?4,
                utterance_count = ?5,
                screen_count = ?6,
                ended_at = ?7,
                worker_pid = ?8,
                agent_attribution_json = ?9,
                leave_reason = ?10,
                stt_backend = ?11,
                tts_backend = ?12,
                owner_binding_id = ?13,
                effective_voice_json = ?14
             WHERE id = ?1",
            params![
                session.id,
                status_str,
                session.title,
                participants_json,
                session.utterance_count as i64,
                session.screen_count as i64,
                session.ended_at.map(|t| t.to_rfc3339()),
                session.worker_pid.map(|p| p as i64),
                attr_json,
                session.leave_reason,
                session.stt_backend,
                session.tts_backend,
                session.owner_binding_id,
                voice_json,
            ],
        )?;
        Ok(affected > 0)
    }

    pub fn get_meeting(&self, id: &str) -> Result<Option<MeetingSession>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, url, platform, bot_profile_id, status, title, participants_json,
                    utterance_count, screen_count, started_at, ended_at, worker_pid,
                    agent_attribution_json, artifacts_dir, leave_reason, stt_backend, tts_backend,
                    owner_binding_id, effective_voice_json
             FROM meetings WHERE id = ?1",
        )?;
        let row = stmt
            .query_row(params![id], map_meeting_row)
            .optional()?;
        row.transpose()
    }

    pub fn list_meetings(&self, filter: &MeetingListFilter) -> Result<Vec<MeetingSession>, DbError> {
        let conn = self.lock()?;
        let limit = if filter.limit == 0 { 100 } else { filter.limit.min(500) } as i64;
        let offset = filter.offset as i64;
        let status_filter = filter
            .status
            .as_ref()
            .map(enum_to_snake)
            .transpose()?;
        let platform_filter = filter
            .platform
            .as_ref()
            .map(enum_to_snake)
            .transpose()?;

        let mut stmt = conn.prepare(
            "SELECT id, url, platform, bot_profile_id, status, title, participants_json,
                    utterance_count, screen_count, started_at, ended_at, worker_pid,
                    agent_attribution_json, artifacts_dir, leave_reason, stt_backend, tts_backend,
                    owner_binding_id, effective_voice_json
             FROM meetings
             WHERE (?1 IS NULL OR status = ?1)
               AND (?2 IS NULL OR platform = ?2)
             ORDER BY started_at DESC
             LIMIT ?3 OFFSET ?4",
        )?;
        let rows = stmt.query_map(
            params![status_filter, platform_filter, limit, offset],
            map_meeting_row,
        )?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r??);
        }
        Ok(out)
    }

    pub fn delete_meeting(&self, id: &str) -> Result<bool, DbError> {
        let conn = self.lock()?;
        let affected = conn.execute("DELETE FROM meetings WHERE id = ?1", params![id])?;
        Ok(affected > 0)
    }

    // =========================================================================
    // Utterances CRUD + FTS5 Search
    // =========================================================================

    pub fn insert_utterance(&self, utterance: &Utterance) -> Result<Utterance, DbError> {
        let conn = self.lock()?;
        let source_str = enum_to_snake(&utterance.source)?;
        let source_kind_str = utterance
            .source_kind
            .as_ref()
            .map(enum_to_snake)
            .transpose()?;
        let filter_reason_str = utterance
            .dialogue_filter_reason
            .as_ref()
            .map(enum_to_snake)
            .transpose()?;
        conn.execute(
            "INSERT INTO utterances (
                meeting_id, seq, speaker, text, start_ms, end_ms, is_bot,
                source, stt_backend, confidence, agent_session_id, created_at,
                source_kind, platform_peer_id, dialogue_filter_reason, interrupted, played_ms
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
            params![
                utterance.meeting_id,
                utterance.seq as i64,
                utterance.speaker,
                utterance.text,
                utterance.start_ms as i64,
                utterance.end_ms as i64,
                bool_to_int(utterance.is_bot),
                source_str,
                utterance.stt_backend,
                utterance.confidence,
                utterance.agent_session_id,
                utterance.created_at.to_rfc3339(),
                source_kind_str,
                utterance.platform_peer_id,
                filter_reason_str,
                bool_to_int(utterance.interrupted),
                utterance.played_ms.map(|v| v as i64),
            ],
        )?;
        let row_id = conn.last_insert_rowid() as u64;
        conn.execute(
            "UPDATE meetings SET utterance_count = (SELECT COUNT(*) FROM utterances WHERE meeting_id = ?1) WHERE id = ?1",
            params![utterance.meeting_id],
        )?;
        let mut saved = utterance.clone();
        saved.id = row_id;
        Ok(saved)
    }

    pub fn next_utterance_seq(&self, meeting_id: &str) -> Result<u64, DbError> {
        let conn = self.lock()?;
        let max_seq: Option<i64> = conn.query_row(
            "SELECT MAX(seq) FROM utterances WHERE meeting_id = ?1",
            params![meeting_id],
            |row| row.get(0),
        )?;
        Ok(max_seq.map(|v| (v + 1) as u64).unwrap_or(1))
    }

    pub fn list_utterances(
        &self,
        meeting_id: &str,
        since_seq: Option<u64>,
        speaker: Option<&str>,
        limit: usize,
    ) -> Result<Vec<Utterance>, DbError> {
        let conn = self.lock()?;
        let lim = if limit == 0 { 500 } else { limit.min(2000) } as i64;
        let since = since_seq.unwrap_or(0) as i64;
        let mut stmt = conn.prepare(
            "SELECT id, meeting_id, seq, speaker, text, start_ms, end_ms, is_bot,
                    source, stt_backend, confidence, agent_session_id, created_at,
                    source_kind, platform_peer_id, dialogue_filter_reason, interrupted, played_ms
             FROM utterances
             WHERE meeting_id = ?1
               AND seq > ?2
               AND (?3 IS NULL OR LOWER(speaker) = LOWER(?3))
             ORDER BY seq ASC
             LIMIT ?4",
        )?;
        let rows = stmt.query_map(params![meeting_id, since, speaker, lim], map_utterance_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r??);
        }
        Ok(out)
    }

    /// Полнотекстовый поиск по транскриптам через SQLite FTS5 (`utterances_fts`).
    pub fn search_utterances(
        &self,
        query: &str,
        meeting_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<TranscriptSearchHit>, DbError> {
        let sanitized = sanitize_fts5_query(query);
        if sanitized.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.lock()?;
        let lim = if limit == 0 { 50 } else { limit.min(200) } as i64;
        let mut stmt = conn.prepare(
            "SELECT u.id, u.meeting_id, u.seq, u.speaker, u.text, u.start_ms, u.end_ms, u.is_bot,
                    u.source, u.stt_backend, u.confidence, u.agent_session_id, u.created_at,
                    u.source_kind, u.platform_peer_id, u.dialogue_filter_reason, u.interrupted, u.played_ms,
                    snippet(utterances_fts, 0, '[', ']', '...', 16) AS snip,
                    bm25(utterances_fts) AS rank
             FROM utterances_fts
             JOIN utterances u ON u.id = utterances_fts.rowid
             WHERE utterances_fts MATCH ?1
               AND (?2 IS NULL OR u.meeting_id = ?2)
             ORDER BY rank ASC, u.created_at DESC
             LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![sanitized, meeting_id, lim], |row| {
            let utt = map_utterance_row(row)?;
            let snippet: String = row.get(18)?;
            let rank: f64 = row.get(19)?;
            Ok((utt, snippet, rank))
        })?;
        let mut hits = Vec::new();
        for r in rows {
            let (utt_res, snippet, rank) = r?;
            hits.push(TranscriptSearchHit {
                utterance: utt_res?,
                snippet,
                rank,
            });
        }
        Ok(hits)
    }

    // =========================================================================
    // Screen Frames CRUD
    // =========================================================================

    pub fn insert_screen_frame(&self, meeting_id: &str, frame: &ScreenFrame) -> Result<(), DbError> {
        let conn = self.lock()?;
        conn.execute(
            "INSERT OR REPLACE INTO screen_frames (
                meeting_id, frame_id, dhash, presenter, file_path, width, height,
                size_bytes, digest_text, is_revisit, revisit_of_frame, captured_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                meeting_id,
                frame.frame_id,
                frame.dhash,
                frame.presenter,
                frame.file_path,
                frame.width as i64,
                frame.height as i64,
                frame.size_bytes as i64,
                frame.digest_text,
                bool_to_int(frame.is_revisit),
                frame.revisit_of_frame,
                frame.captured_at.to_rfc3339(),
            ],
        )?;
        conn.execute(
            "UPDATE meetings SET screen_count = (SELECT COUNT(*) FROM screen_frames WHERE meeting_id = ?1) WHERE id = ?1",
            params![meeting_id],
        )?;
        Ok(())
    }

    pub fn list_screen_frames(&self, meeting_id: &str, limit: usize) -> Result<Vec<ScreenFrame>, DbError> {
        let conn = self.lock()?;
        let lim = if limit == 0 { 200 } else { limit.min(500) } as i64;
        let mut stmt = conn.prepare(
            "SELECT frame_id, dhash, presenter, file_path, width, height, size_bytes,
                    digest_text, is_revisit, revisit_of_frame, captured_at
             FROM screen_frames
             WHERE meeting_id = ?1
             ORDER BY captured_at ASC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![meeting_id, lim], map_screen_frame_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r??);
        }
        Ok(out)
    }

    // =========================================================================
    // Summaries CRUD
    // =========================================================================

    pub fn upsert_summary(&self, summary: &MeetingSummary) -> Result<(), DbError> {
        let conn = self.lock()?;
        let decisions = serde_json::to_string(&summary.key_decisions)?;
        let action_plan = serde_json::to_string(&summary.action_plan)?;
        let open_questions = serde_json::to_string(&summary.open_questions)?;
        let chapters = serde_json::to_string(&summary.chapters)?;
        let decisions_detailed = serde_json::to_string(&summary.decisions_detailed)?;
        let notable_quotes = serde_json::to_string(&summary.notable_quotes)?;
        conn.execute(
            "INSERT INTO summaries (
                meeting_id, executive_summary, key_decisions_json, action_plan_json,
                open_questions_json, generated_at, key_topics_json, completed_work_json,
                source, model, chapters_json, decisions_detailed_json, notable_quotes_json, revision
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 1)
            ON CONFLICT(meeting_id) DO UPDATE SET
                executive_summary = excluded.executive_summary,
                key_decisions_json = excluded.key_decisions_json,
                action_plan_json = excluded.action_plan_json,
                open_questions_json = excluded.open_questions_json,
                generated_at = excluded.generated_at,
                key_topics_json = excluded.key_topics_json,
                completed_work_json = excluded.completed_work_json,
                source = excluded.source,
                model = excluded.model,
                chapters_json = excluded.chapters_json,
                decisions_detailed_json = excluded.decisions_detailed_json,
                notable_quotes_json = excluded.notable_quotes_json,
                revision = summaries.revision + 1",
            params![
                summary.meeting_id,
                summary.executive_summary,
                decisions,
                action_plan,
                open_questions,
                summary.generated_at.to_rfc3339(),
                serde_json::to_string(&summary.key_topics)?,
                serde_json::to_string(&summary.completed_work)?,
                summary.source,
                summary.model,
                chapters,
                decisions_detailed,
                notable_quotes,
            ],
        )?;
        Ok(())
    }

    pub fn get_summary(&self, meeting_id: &str) -> Result<Option<MeetingSummary>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT meeting_id, executive_summary, key_decisions_json, action_plan_json,
                    open_questions_json, generated_at, key_topics_json, completed_work_json,
                    source, model, chapters_json, decisions_detailed_json, notable_quotes_json
             FROM summaries WHERE meeting_id = ?1",
        )?;
        let row = stmt
            .query_row(params![meeting_id], map_summary_row)
            .optional()?;
        row.transpose()
    }

    // =========================================================================
    // Agent Audit CRUD
    // =========================================================================

    pub fn insert_audit(&self, entry: &AgentAuditEntry) -> Result<AgentAuditEntry, DbError> {
        let conn = self.lock()?;
        let event_type = enum_to_snake(&entry.event_type)?;
        let result_status = enum_to_snake(&entry.result_status)?;
        conn.execute(
            "INSERT INTO agent_audit (
                agent_session_id, meeting_id, event_type, action_name,
                args_summary_json, result_status, error_message, latency_ms, created_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                entry.agent_session_id,
                entry.meeting_id,
                event_type,
                entry.action_name,
                entry.args_summary_json,
                result_status,
                entry.error_message,
                entry.latency_ms.map(|v| v as i64),
                entry.created_at.to_rfc3339(),
            ],
        )?;
        let mut saved = entry.clone();
        saved.id = conn.last_insert_rowid() as u64;
        Ok(saved)
    }

    pub fn list_audit(&self, filter: &AuditListFilter) -> Result<Vec<AgentAuditEntry>, DbError> {
        let conn = self.lock()?;
        let lim = if filter.limit == 0 { 100 } else { filter.limit.min(500) } as i64;
        let event_type = filter
            .event_type
            .as_ref()
            .map(enum_to_snake)
            .transpose()?;
        let mut stmt = conn.prepare(
            "SELECT id, agent_session_id, meeting_id, event_type, action_name,
                    args_summary_json, result_status, error_message, latency_ms, created_at
             FROM agent_audit
             WHERE (?1 IS NULL OR meeting_id = ?1)
               AND (?2 IS NULL OR agent_session_id = ?2)
               AND (?3 IS NULL OR event_type = ?3)
             ORDER BY id DESC
             LIMIT ?4",
        )?;
        let rows = stmt.query_map(
            params![filter.meeting_id, filter.agent_session_id, event_type, lim],
            map_audit_row,
        )?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r??);
        }
        Ok(out)
    }

    // =========================================================================
    // Service Configs CRUD
    // =========================================================================

    pub fn get_service_config(&self) -> Result<ServiceConfig, DbError> {
        let conn = self.lock()?;
        let json: Option<String> = conn
            .query_row(
                "SELECT config_json FROM service_configs WHERE id = 'default'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        match json {
            Some(raw) => Ok(serde_json::from_str(&raw)?),
            None => Ok(ServiceConfig::default()),
        }
    }

    pub fn save_service_config(&self, config: &ServiceConfig) -> Result<(), DbError> {
        let conn = self.lock()?;
        let json = serde_json::to_string(config)?;
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO service_configs (id, config_json, updated_at) VALUES ('default', ?1, ?2)
             ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at",
            params![json, now],
        )?;
        Ok(())
    }

    // =========================================================================
    // Voice Defaults (service_configs['voice_defaults'])
    // =========================================================================

    pub fn get_voice_defaults(&self) -> Result<VoiceDefaultsV1, DbError> {
        let conn = self.lock()?;
        let json: Option<String> = conn
            .query_row(
                "SELECT config_json FROM service_configs WHERE id = 'voice_defaults'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        match json {
            Some(raw) => Ok(serde_json::from_str(&raw)?),
            None => Ok(VoiceDefaultsV1::default()),
        }
    }

    pub fn save_voice_defaults(&self, defaults: &VoiceDefaultsV1) -> Result<(), DbError> {
        let conn = self.lock()?;
        let json = serde_json::to_string(defaults)?;
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO service_configs (id, config_json, updated_at) VALUES ('voice_defaults', ?1, ?2)
             ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at",
            params![json, now],
        )?;
        Ok(())
    }

    // =========================================================================
    // Hermes Bindings CRUD
    // =========================================================================

    pub fn insert_hermes_binding(&self, row: &HermesBindingRow) -> Result<(), DbError> {
        let conn = self.lock()?;
        let scopes_json = serde_json::to_string(&row.binding.scopes)?;
        let status_str = enum_to_snake(&row.binding.status)?;
        conn.execute(
            "INSERT INTO hermes_bindings (
                id, callega_profile_id, install_id, hermes_profile_id, target_label,
                server_name, scopes_json, status, reason, token_id,
                expected_config_digest, operation_id, last_checked_at, last_seen_at,
                created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![
                row.binding.id,
                row.binding.callega_profile_id,
                row.binding.target.install_id,
                row.binding.target.hermes_profile_id,
                row.binding.target.label,
                row.binding.server_name,
                scopes_json,
                status_str,
                row.binding.reason,
                row.token_id,
                row.expected_config_digest,
                row.operation_id,
                row.binding.last_checked_at.map(|t| t.to_rfc3339()),
                row.binding.last_seen_at.map(|t| t.to_rfc3339()),
                row.binding.created_at.to_rfc3339(),
                row.binding.updated_at.to_rfc3339(),
            ],
        )?;
        Ok(())
    }

    pub fn get_hermes_binding(&self, id: &str) -> Result<Option<HermesBindingRow>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, callega_profile_id, install_id, hermes_profile_id, target_label,
                    server_name, scopes_json, status, reason, token_id,
                    expected_config_digest, operation_id, last_checked_at, last_seen_at,
                    created_at, updated_at
             FROM hermes_bindings WHERE id = ?1",
        )?;
        let row = stmt
            .query_row(params![id], map_hermes_binding_row)
            .optional()?;
        row.transpose()
    }

    pub fn find_hermes_binding_by_token_id(&self, token_id: &str) -> Result<Option<HermesBindingRow>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, callega_profile_id, install_id, hermes_profile_id, target_label,
                    server_name, scopes_json, status, reason, token_id,
                    expected_config_digest, operation_id, last_checked_at, last_seen_at,
                    created_at, updated_at
             FROM hermes_bindings WHERE token_id = ?1",
        )?;
        let row = stmt
            .query_row(params![token_id], map_hermes_binding_row)
            .optional()?;
        row.transpose()
    }

    pub fn find_active_hermes_binding_for_target(
        &self,
        callega_profile_id: &str,
        install_id: &str,
        hermes_profile_id: &str,
    ) -> Result<Option<HermesBindingRow>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, callega_profile_id, install_id, hermes_profile_id, target_label,
                    server_name, scopes_json, status, reason, token_id,
                    expected_config_digest, operation_id, last_checked_at, last_seen_at,
                    created_at, updated_at
             FROM hermes_bindings
             WHERE callega_profile_id = ?1
               AND install_id = ?2
               AND hermes_profile_id = ?3
               AND status != 'revoked'
             LIMIT 1",
        )?;
        let row = stmt
            .query_row(params![callega_profile_id, install_id, hermes_profile_id], map_hermes_binding_row)
            .optional()?;
        row.transpose()
    }

    pub fn list_hermes_bindings(
        &self,
        callega_profile_id: Option<&str>,
    ) -> Result<Vec<HermesBindingRow>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, callega_profile_id, install_id, hermes_profile_id, target_label,
                    server_name, scopes_json, status, reason, token_id,
                    expected_config_digest, operation_id, last_checked_at, last_seen_at,
                    created_at, updated_at
             FROM hermes_bindings
             WHERE (?1 IS NULL OR callega_profile_id = ?1)
             ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map(params![callega_profile_id], map_hermes_binding_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r??);
        }
        Ok(out)
    }

    pub fn commit_hermes_binding(&self, id: &str, expected_config_digest: &str) -> Result<bool, DbError> {
        let conn = self.lock()?;
        let now = Utc::now().to_rfc3339();
        let affected = conn.execute(
            "UPDATE hermes_bindings SET status = 'configured', expected_config_digest = ?2, updated_at = ?3
             WHERE id = ?1 AND status = 'pending'",
            params![id, expected_config_digest, now],
        )?;
        Ok(affected > 0)
    }

    pub fn update_hermes_binding_probe(&self, id: &str, reason: Option<&str>) -> Result<(), DbError> {
        let conn = self.lock()?;
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "UPDATE hermes_bindings SET last_checked_at = ?2, reason = ?3, updated_at = ?2 WHERE id = ?1",
            params![id, now, reason],
        )?;
        Ok(())
    }

    pub fn touch_hermes_binding_seen(&self, id: &str) -> Result<(), DbError> {
        let conn = self.lock()?;
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "UPDATE hermes_bindings SET last_seen_at = ?2, reason = NULL, updated_at = ?2 WHERE id = ?1",
            params![id, now],
        )?;
        Ok(())
    }

    pub fn revoke_hermes_binding(&self, id: &str, reason: Option<&str>) -> Result<(), DbError> {
        let conn = self.lock()?;
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "UPDATE hermes_bindings SET status = 'revoked', reason = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, reason, now],
        )?;
        Ok(())
    }

    // =========================================================================
    // API Tokens CRUD
    // =========================================================================

    pub fn insert_api_token(&self, token: &ApiTokenRecord) -> Result<(), DbError> {
        let conn = self.lock()?;
        let scopes_json = serde_json::to_string(&token.scopes)?;
        conn.execute(
            "INSERT INTO api_tokens (id, label, token_hash, scopes_json, created_at, last_used_at, revoked_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                token.id,
                token.label,
                token.token_hash,
                scopes_json,
                token.created_at.to_rfc3339(),
                token.last_used_at.map(|t| t.to_rfc3339()),
                token.revoked_at.map(|t| t.to_rfc3339()),
            ],
        )?;
        Ok(())
    }

    pub fn find_api_token_by_hash(&self, token_hash: &str) -> Result<Option<ApiTokenRecord>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, label, token_hash, scopes_json, created_at, last_used_at, revoked_at
             FROM api_tokens WHERE token_hash = ?1",
        )?;
        let row = stmt
            .query_row(params![token_hash], map_token_row)
            .optional()?;
        row.transpose()
    }

    pub fn touch_api_token(&self, id: &str) -> Result<(), DbError> {
        let conn = self.lock()?;
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "UPDATE api_tokens SET last_used_at = ?2 WHERE id = ?1",
            params![id, now],
        )?;
        Ok(())
    }

    pub fn list_api_tokens(&self) -> Result<Vec<ApiTokenRecord>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, label, token_hash, scopes_json, created_at, last_used_at, revoked_at
             FROM api_tokens ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map([], map_token_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r??);
        }
        Ok(out)
    }

    pub fn revoke_api_token(&self, id: &str) -> Result<bool, DbError> {
        let conn = self.lock()?;
        let now = Utc::now().to_rfc3339();
        let affected = conn.execute(
            "UPDATE api_tokens SET revoked_at = ?2 WHERE id = ?1 AND revoked_at IS NULL",
            params![id, now],
        )?;
        Ok(affected > 0)
    }
}

// =============================================================================
// Helpers & Row Mappers
// =============================================================================

fn ensure_column(conn: &Connection, table: &str, col: &str, definition: &str) -> Result<(), DbError> {
    let pragma_sql = format!("PRAGMA table_info({table});");
    let mut stmt = conn.prepare(&pragma_sql)?;
    let exists = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .filter_map(Result::ok)
        .any(|name| name.eq_ignore_ascii_case(col));
    if !exists {
        let alter = format!("ALTER TABLE {table} ADD COLUMN {col} {definition};");
        conn.execute(&alter, [])?;
    }
    Ok(())
}

fn bool_to_int(v: bool) -> i64 {
    if v { 1 } else { 0 }
}

fn enum_to_snake<T: Serialize>(value: &T) -> Result<String, DbError> {
    let v = serde_json::to_value(value)?;
    Ok(v.as_str().unwrap_or_default().to_string())
}

fn snake_to_enum<T: for<'de> Deserialize<'de>>(s: &str) -> Result<T, DbError> {
    Ok(serde_json::from_value(serde_json::Value::String(s.to_string()))?)
}

fn parse_ts(raw: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| dt.with_timezone(&Utc))
        .unwrap_or_else(|_| Utc::now())
}

/// Безопасно превращает пользовательский запрос в FTS5 MATCH-выражение
/// (каждый токен экранируется в двойные кавычки с prefix `*`, чтобы не падать на синтаксисе FTS5).
pub fn sanitize_fts5_query(raw: &str) -> String {
    let tokens: Vec<String> = raw
        .split_whitespace()
        .filter_map(|part| {
            let cleaned: String = part
                .chars()
                .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-')
                .collect();
            if cleaned.is_empty() {
                None
            } else {
                Some(format!("\"{cleaned}\"*"))
            }
        })
        .collect();
    tokens.join(" AND ")
}

fn map_bot_profile_row(row: &Row<'_>) -> rusqlite::Result<Result<BotProfile, DbError>> {
    let id: String = row.get(0)?;
    let name: String = row.get(1)?;
    let mode_raw: String = row.get(2)?;
    let display_name: String = row.get(3)?;
    let instructions: String = row.get(4)?;
    let style_raw: String = row.get(5)?;
    let voice_enabled: i64 = row.get(6)?;
    let barge_in_enabled: i64 = row.get(7)?;
    let sandbox_json: String = row.get(8)?;
    let llm_endpoint: Option<String> = row.get(9)?;
    let tts_voice: Option<String> = row.get(10)?;
    let voice_config_json: Option<String> = row.get(11)?;
    let profile_revision: i64 = row.get(12)?;
    let virtual_camera_avatar: Option<i64> = row.get(13)?;

    Ok((|| {
        let mode: BotMode = snake_to_enum(&mode_raw)?;
        let response_style: ResponseStyle = snake_to_enum(&style_raw)?;
        let sandbox: SandboxPolicy = serde_json::from_str(&sandbox_json)?;
        let voice_config: VoiceModeConfig = match voice_config_json.as_deref() {
            Some(raw) if !raw.trim().is_empty() => serde_json::from_str(raw)?,
            _ => {
                let mut cfg = VoiceModeConfig::quiet_secretary();
                cfg.output_enabled = voice_enabled != 0;
                cfg.barge_in.enabled = barge_in_enabled != 0;
                cfg
            }
        };
        Ok(BotProfile {
            id,
            name,
            mode,
            display_name,
            instructions,
            response_style,
            voice_enabled: voice_enabled != 0,
            barge_in_enabled: barge_in_enabled != 0,
            virtual_camera_avatar: virtual_camera_avatar.unwrap_or(1) != 0,
            voice_config,
            profile_revision: profile_revision.max(1) as u64,
            sandbox,
            llm_endpoint,
            tts_voice,
        })
    })())
}

fn map_meeting_row(row: &Row<'_>) -> rusqlite::Result<Result<MeetingSession, DbError>> {
    let id: String = row.get(0)?;
    let url: String = row.get(1)?;
    let platform_raw: String = row.get(2)?;
    let bot_profile_id: String = row.get(3)?;
    let status_raw: String = row.get(4)?;
    let title: Option<String> = row.get(5)?;
    let participants_json: String = row.get(6)?;
    let utterance_count: i64 = row.get(7)?;
    let screen_count: i64 = row.get(8)?;
    let started_at_raw: String = row.get(9)?;
    let ended_at_raw: Option<String> = row.get(10)?;
    let worker_pid: Option<i64> = row.get(11)?;
    let attr_json: Option<String> = row.get(12)?;
    let artifacts_dir: String = row.get(13)?;
    let leave_reason: Option<String> = row.get(14)?;
    let stt_backend: Option<String> = row.get(15)?;
    let tts_backend: Option<String> = row.get(16)?;
    let owner_binding_id: Option<String> = row.get(17)?;
    let effective_voice_json: Option<String> = row.get(18)?;

    Ok((|| {
        let platform: PlatformId = snake_to_enum(&platform_raw)?;
        let status: MeetingStatus = snake_to_enum(&status_raw)?;
        let participants: Vec<Participant> = serde_json::from_str(&participants_json)?;
        let agent_attribution: Option<AgentAttribution> = attr_json
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?;
        let voice: Option<EffectiveVoice> = effective_voice_json
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?;
        Ok(MeetingSession {
            id,
            url,
            platform,
            bot_profile_id,
            status,
            title,
            participants,
            utterance_count: utterance_count.max(0) as u64,
            screen_count: screen_count.max(0) as u64,
            started_at: parse_ts(&started_at_raw),
            ended_at: ended_at_raw.as_deref().map(parse_ts),
            worker_pid: worker_pid.map(|p| p as u32),
            agent_attribution,
            artifacts_dir,
            leave_reason,
            stt_backend,
            tts_backend,
            owner_binding_id,
            voice,
        })
    })())
}

fn map_utterance_row(row: &Row<'_>) -> rusqlite::Result<Result<Utterance, DbError>> {
    let id: i64 = row.get(0)?;
    let meeting_id: String = row.get(1)?;
    let seq: i64 = row.get(2)?;
    let speaker: String = row.get(3)?;
    let text: String = row.get(4)?;
    let start_ms: i64 = row.get(5)?;
    let end_ms: i64 = row.get(6)?;
    let is_bot: i64 = row.get(7)?;
    let source_raw: String = row.get(8)?;
    let stt_backend: Option<String> = row.get(9)?;
    let confidence: Option<f64> = row.get(10)?;
    let agent_session_id: Option<String> = row.get(11)?;
    let created_at_raw: String = row.get(12)?;
    let source_kind_raw: Option<String> = row.get(13)?;
    let platform_peer_id: Option<String> = row.get(14)?;
    let filter_reason_raw: Option<String> = row.get(15)?;
    let interrupted: i64 = row.get(16)?;
    let played_ms: Option<i64> = row.get(17)?;

    Ok((|| {
        let source: UtteranceSource = snake_to_enum(&source_raw)?;
        let source_kind: Option<SourceKind> = source_kind_raw
            .as_deref()
            .map(snake_to_enum)
            .transpose()?;
        let dialogue_filter_reason: Option<VoiceReason> = filter_reason_raw
            .as_deref()
            .map(snake_to_enum)
            .transpose()?;
        Ok(Utterance {
            id: id.max(0) as u64,
            seq: seq.max(0) as u64,
            meeting_id,
            speaker,
            text,
            start_ms: start_ms.max(0) as u64,
            end_ms: end_ms.max(0) as u64,
            is_bot: is_bot != 0,
            source,
            stt_backend,
            confidence,
            agent_session_id,
            created_at: parse_ts(&created_at_raw),
            source_kind,
            platform_peer_id,
            dialogue_filter_reason,
            interrupted: interrupted != 0,
            played_ms: played_ms.map(|v| v.max(0) as u64),
        })
    })())
}

fn map_hermes_binding_row(row: &Row<'_>) -> rusqlite::Result<Result<HermesBindingRow, DbError>> {
    let id: String = row.get(0)?;
    let callega_profile_id: String = row.get(1)?;
    let install_id: String = row.get(2)?;
    let hermes_profile_id: String = row.get(3)?;
    let target_label: String = row.get(4)?;
    let server_name: String = row.get(5)?;
    let scopes_json: String = row.get(6)?;
    let status_raw: String = row.get(7)?;
    let reason: Option<String> = row.get(8)?;
    let token_id: String = row.get(9)?;
    let expected_config_digest: Option<String> = row.get(10)?;
    let operation_id: Option<String> = row.get(11)?;
    let last_checked_at_raw: Option<String> = row.get(12)?;
    let last_seen_at_raw: Option<String> = row.get(13)?;
    let created_at_raw: String = row.get(14)?;
    let updated_at_raw: String = row.get(15)?;

    Ok((|| {
        let scopes: Vec<String> = serde_json::from_str(&scopes_json)?;
        let status: HermesBindingStatus = snake_to_enum(&status_raw)?;
        Ok(HermesBindingRow {
            binding: HermesBinding {
                id,
                callega_profile_id,
                target: HermesTarget {
                    install_id,
                    hermes_profile_id,
                    label: target_label,
                },
                server_name,
                scopes,
                status,
                reason,
                last_checked_at: last_checked_at_raw.as_deref().map(parse_ts),
                last_seen_at: last_seen_at_raw.as_deref().map(parse_ts),
                created_at: parse_ts(&created_at_raw),
                updated_at: parse_ts(&updated_at_raw),
            },
            token_id,
            expected_config_digest,
            operation_id: operation_id.unwrap_or_default(),
        })
    })())
}

fn map_screen_frame_row(row: &Row<'_>) -> rusqlite::Result<Result<ScreenFrame, DbError>> {
    let frame_id: String = row.get(0)?;
    let dhash: String = row.get(1)?;
    let presenter: String = row.get(2)?;
    let file_path: String = row.get(3)?;
    let width: i64 = row.get(4)?;
    let height: i64 = row.get(5)?;
    let size_bytes: i64 = row.get(6)?;
    let digest_text: String = row.get(7)?;
    let is_revisit: i64 = row.get(8)?;
    let revisit_of_frame: Option<String> = row.get(9)?;
    let captured_at_raw: String = row.get(10)?;

    Ok(Ok(ScreenFrame {
        frame_id,
        dhash,
        presenter,
        file_path,
        width: width.max(0) as u32,
        height: height.max(0) as u32,
        size_bytes: size_bytes.max(0) as u64,
        digest_text,
        is_revisit: is_revisit != 0,
        revisit_of_frame,
        captured_at: parse_ts(&captured_at_raw),
    }))
}

fn map_summary_row(row: &Row<'_>) -> rusqlite::Result<Result<MeetingSummary, DbError>> {
    let meeting_id: String = row.get(0)?;
    let executive_summary: String = row.get(1)?;
    let decisions_json: String = row.get(2)?;
    let action_plan_json: String = row.get(3)?;
    let open_questions_json: String = row.get(4)?;
    let generated_at_raw: String = row.get(5)?;
    let key_topics_json: String = row.get(6)?;
    let completed_work_json: String = row.get(7)?;
    let source = row.get(8)?;
    let model = row.get(9)?;
    let chapters_json: Option<String> = row.get(10)?;
    let decisions_detailed_json: Option<String> = row.get(11)?;
    let notable_quotes_json: Option<String> = row.get(12)?;

    Ok((|| {
        let key_decisions: Vec<String> = serde_json::from_str(&decisions_json)?;
        let action_plan: Vec<ActionItem> = serde_json::from_str(&action_plan_json)?;
        let open_questions: Vec<String> = serde_json::from_str(&open_questions_json)?;
        let chapters: Vec<SummaryChapter> =
            serde_json::from_str(chapters_json.as_deref().unwrap_or("[]"))?;
        let decisions_detailed: Vec<DecisionItem> =
            serde_json::from_str(decisions_detailed_json.as_deref().unwrap_or("[]"))?;
        let notable_quotes: Vec<SummaryQuote> =
            serde_json::from_str(notable_quotes_json.as_deref().unwrap_or("[]"))?;
        Ok(MeetingSummary {
            key_decisions,
            action_plan,
            open_questions,
            chapters,
            decisions_detailed,
            notable_quotes,
            generated_at: parse_ts(&generated_at_raw),
            meeting_id,
            executive_summary,
            key_topics: serde_json::from_str(&key_topics_json)?,
            completed_work: serde_json::from_str(&completed_work_json)?,
            source,
            model,
        })
    })())
}

fn map_audit_row(row: &Row<'_>) -> rusqlite::Result<Result<AgentAuditEntry, DbError>> {
    let id: i64 = row.get(0)?;
    let agent_session_id: String = row.get(1)?;
    let meeting_id: Option<String> = row.get(2)?;
    let event_type_raw: String = row.get(3)?;
    let action_name: String = row.get(4)?;
    let args_summary_json: String = row.get(5)?;
    let result_status_raw: String = row.get(6)?;
    let error_message: Option<String> = row.get(7)?;
    let latency_ms: Option<i64> = row.get(8)?;
    let created_at_raw: String = row.get(9)?;

    Ok((|| {
        let event_type: AgentAuditEventType = snake_to_enum(&event_type_raw)?;
        let result_status: AuditResultStatus = snake_to_enum(&result_status_raw)?;
        Ok(AgentAuditEntry {
            id: id.max(0) as u64,
            agent_session_id,
            meeting_id,
            event_type,
            action_name,
            args_summary_json,
            result_status,
            error_message,
            latency_ms: latency_ms.map(|v| v.max(0) as u64),
            created_at: parse_ts(&created_at_raw),
        })
    })())
}

fn map_token_row(row: &Row<'_>) -> rusqlite::Result<Result<ApiTokenRecord, DbError>> {
    let id: String = row.get(0)?;
    let label: String = row.get(1)?;
    let token_hash: String = row.get(2)?;
    let scopes_json: String = row.get(3)?;
    let created_at_raw: String = row.get(4)?;
    let last_used_at_raw: Option<String> = row.get(5)?;
    let revoked_at_raw: Option<String> = row.get(6)?;

    Ok((|| {
        let scopes: Vec<String> = serde_json::from_str(&scopes_json)?;
        Ok(ApiTokenRecord {
            id,
            label,
            token_hash,
            scopes,
            created_at: parse_ts(&created_at_raw),
            last_used_at: last_used_at_raw.as_deref().map(parse_ts),
            revoked_at: revoked_at_raw.as_deref().map(parse_ts),
        })
    })())
}

#[cfg(test)]
mod tests {
    use super::*;
    use callega_protocol::{Priority, SttMode};

    #[test]
    fn migrates_v1_summary_and_replaces_all_briefing_fields() {
        let db = Database::open_in_memory().unwrap();
        let conn = db.conn.into_inner().unwrap();
        conn.execute_batch(
            "PRAGMA user_version = 1;
             DROP TABLE summaries;
             CREATE TABLE summaries (
                meeting_id TEXT PRIMARY KEY, executive_summary TEXT NOT NULL,
                key_decisions_json TEXT NOT NULL, action_plan_json TEXT NOT NULL,
                open_questions_json TEXT NOT NULL, generated_at TEXT NOT NULL,
                revision INTEGER NOT NULL DEFAULT 1
             );
             INSERT INTO summaries VALUES ('gm_1', 'Обзор', '[\"Решили выпустить\"]',
                '[]', '[]', '2026-12-11T18:00:00Z', 1);",
        )
        .unwrap();
        let db = Database::init_connection(conn).unwrap();
        let mut row = db.get_summary("gm_1").unwrap().unwrap();
        assert_eq!(row.key_decisions, ["Решили выпустить"]);
        assert!(row.key_topics.is_empty() && row.completed_work.is_empty());
        assert_eq!((&row.source, &row.model), (&None, &None));

        row.key_topics.push("Релиз".into());
        row.completed_work.push("Shipped the update".into());
        row.source = Some("llm".into());
        row.model = Some("test-model".into());
        db.upsert_summary(&row).unwrap();
        assert_eq!(db.get_summary("gm_1").unwrap().as_ref(), Some(&row));

        row.source = Some("offline".into());
        row.model = None;
        row.completed_work.clear();
        db.upsert_summary(&row).unwrap();
        assert_eq!(db.get_summary("gm_1").unwrap(), Some(row));
    }

    #[test]
    fn file_db_enables_wal_and_seeds_profiles() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let db = Database::open(tmp.path().join("callega.db")).expect("open db");
        assert_eq!(db.journal_mode().expect("mode").to_lowercase(), "wal");
        let profiles = db.list_bot_profiles().expect("profiles");
        assert_eq!(profiles.len(), 2);
        assert!(profiles.iter().all(|p| p.sandbox.is_strict()));
    }

    #[test]
    fn crud_and_fts5_search_russian_and_english() {
        let db = Database::open_in_memory().expect("in-memory db");
        let session = MeetingSession::new(
            "https://meet.google.com/abc-defg-hij",
            PlatformId::GoogleMeet,
            "bot_hermes_default",
            "meetings/gm_1",
        );
        db.insert_meeting(&session, "https://meet.google.com/abc-defg-hij")
            .expect("insert meeting");

        let u1 = Utterance {
            id: 0,
            seq: 1,
            meeting_id: session.id.clone(),
            speaker: "Никита".to_string(),
            text: "Решили использовать Rust daemon с SQLite FTS5 для поиска.".to_string(),
            start_ms: 1000,
            end_ms: 4200,
            is_bot: false,
            source: UtteranceSource::WebrtcStt,
            stt_backend: Some("gigaam-v4".to_string()),
            confidence: Some(0.95),
            agent_session_id: None,
            created_at: Utc::now(),
            source_kind: Some(SourceKind::Human),
            platform_peer_id: None,
            dialogue_filter_reason: None,
            interrupted: false,
            played_ms: None,
        };
        let u2 = Utterance {
            id: 0,
            seq: 2,
            meeting_id: session.id.clone(),
            speaker: "Мария".to_string(),
            text: "Я подготовлю архитектуру шлюза до пятницы.".to_string(),
            start_ms: 5000,
            end_ms: 8100,
            is_bot: false,
            source: UtteranceSource::WebrtcStt,
            stt_backend: Some("gigaam-v4".to_string()),
            confidence: Some(0.92),
            agent_session_id: None,
            created_at: Utc::now(),
            source_kind: Some(SourceKind::Human),
            platform_peer_id: None,
            dialogue_filter_reason: None,
            interrupted: false,
            played_ms: None,
        };
        db.insert_utterance(&u1).expect("u1");
        db.insert_utterance(&u2).expect("u2");

        // Поиск по русскому слову и английскому термину.
        let ru_hits = db.search_utterances("архитектуру шлюза", None, 10).expect("ru fts");
        assert_eq!(ru_hits.len(), 1);
        assert_eq!(ru_hits[0].utterance.speaker, "Мария");

        let en_hits = db.search_utterances("Rust SQLite", Some(&session.id), 10).expect("en fts");
        assert_eq!(en_hits.len(), 1);
        assert_eq!(en_hits[0].utterance.speaker, "Никита");

        // Спецсимволы не ломают FTS5.
        let safe_hits = db.search_utterances(r#"SQLite ("OR" NEAR/5)"#, None, 10).expect("safe fts");
        assert_eq!(safe_hits.len(), 0);

        // Слайды + Summary + ServiceConfig + Audit.
        let frame = ScreenFrame {
            frame_id: "f_0001".to_string(),
            dhash: "0123456789abcdef".to_string(),
            presenter: "Никита".to_string(),
            file_path: "screens/f_0001.webp".to_string(),
            width: 1920,
            height: 1080,
            size_bytes: 99_000,
            digest_text: "Схема БД".to_string(),
            is_revisit: false,
            revisit_of_frame: None,
            captured_at: Utc::now(),
        };
        db.insert_screen_frame(&session.id, &frame).expect("frame");
        assert_eq!(db.list_screen_frames(&session.id, 10).expect("list").len(), 1);

        let mut summary = MeetingSummary::new(&session.id, "Обсудили архитектуру daemon.");
        summary.source = Some("llm".into());
        summary.model = Some("test-model".into());
        summary.completed_work.push("Добавили поиск".into());
        summary.key_topics.push("FTS5".into());
        summary.action_plan.push(ActionItem {
            owner: "Мария".to_string(),
            task: "Подготовить архитектуру шлюза".to_string(),
            priority: Priority::High,
            due_hint: Some("до пятницы".to_string()),
            source_utterance_id: Some(2),
        });
        db.upsert_summary(&summary).expect("summary");
        let loaded_summary = db.get_summary(&session.id).expect("get summary").expect("some");
        assert_eq!(loaded_summary, summary);

        let mut cfg = ServiceConfig::default();
        cfg.stt.mode = SttMode::Manual;
        cfg.stt.endpoint = Some("http://127.0.0.1:8765".to_string());
        db.save_service_config(&cfg).expect("save cfg");
        assert_eq!(db.get_service_config().expect("load cfg"), cfg);

        let audit = db
            .insert_audit(&AgentAuditEntry {
                id: 0,
                agent_session_id: "ags_test".to_string(),
                meeting_id: Some(session.id.clone()),
                event_type: AgentAuditEventType::ToolCall,
                action_name: "callega_join".to_string(),
                args_summary_json: "{}".to_string(),
                result_status: AuditResultStatus::Ok,
                error_message: None,
                latency_ms: Some(15),
                created_at: Utc::now(),
            })
            .expect("audit");
        assert!(audit.id > 0);
        assert_eq!(db.list_audit(&AuditListFilter::default()).expect("list audit").len(), 1);
    }

    #[test]
    fn migrates_v2_db_and_persists_virtual_camera_avatar_and_rich_summary_sections() {
        let db = Database::open_in_memory().unwrap();
        let conn = db.conn.into_inner().unwrap();
        conn.execute_batch(
            "PRAGMA user_version = 2;
             DROP TABLE bot_profiles;
             CREATE TABLE bot_profiles (
                id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, mode TEXT NOT NULL,
                display_name TEXT NOT NULL, instructions TEXT NOT NULL DEFAULT '',
                response_style TEXT NOT NULL DEFAULT 'concise_dialogue',
                voice_enabled INTEGER NOT NULL DEFAULT 1, barge_in_enabled INTEGER NOT NULL DEFAULT 1,
                sandbox_json TEXT NOT NULL, llm_endpoint TEXT, tts_voice TEXT,
                voice_config_json TEXT, profile_revision INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL
             );
             INSERT INTO bot_profiles VALUES (
                'bot_legacy', 'legacy', 'hermes_connected', 'Legacy Bot', '',
                'concise_dialogue', 1, 1, '{}', NULL, NULL, NULL, 1,
                '2026-12-11T18:00:00Z', '2026-12-11T18:00:00Z'
             );
             DROP TABLE summaries;
             CREATE TABLE summaries (
                meeting_id TEXT PRIMARY KEY, executive_summary TEXT NOT NULL,
                key_topics_json TEXT NOT NULL DEFAULT '[]',
                completed_work_json TEXT NOT NULL DEFAULT '[]',
                source TEXT, model TEXT,
                key_decisions_json TEXT NOT NULL DEFAULT '[]',
                action_plan_json TEXT NOT NULL DEFAULT '[]',
                open_questions_json TEXT NOT NULL DEFAULT '[]',
                generated_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1
             );
             INSERT INTO summaries VALUES (
                'gm_v2', 'Legacy v2 summary', '[]', '[]', 'offline', NULL,
                '[\"Keep v2\"]', '[]', '[]', '2026-12-11T18:00:00Z', 1
             );",
        )
        .unwrap();

        let db = Database::init_connection(conn).unwrap();
        let mut legacy_bot = db.get_bot_profile("bot_legacy").unwrap().expect("legacy bot");
        assert!(legacy_bot.virtual_camera_avatar);
        legacy_bot.virtual_camera_avatar = false;
        db.upsert_bot_profile(&legacy_bot).unwrap();
        assert!(!db.get_bot_profile("bot_legacy").unwrap().unwrap().virtual_camera_avatar);

        let mut legacy_sum = db.get_summary("gm_v2").unwrap().expect("legacy summary");
        assert!(legacy_sum.chapters.is_empty());
        assert!(legacy_sum.decisions_detailed.is_empty());
        assert!(legacy_sum.notable_quotes.is_empty());
        let legacy_json = serde_json::to_value(&legacy_sum).unwrap();
        assert!(legacy_json.get("chapters").is_none());
        assert!(legacy_json.get("decisions_detailed").is_none());
        assert!(legacy_json.get("notable_quotes").is_none());

        legacy_sum.chapters.push(SummaryChapter {
            title: "Глава 1".into(),
            summary: "Описание главы".into(),
            start_ms: 14_000,
            source_utterance_id: Some(7),
        });
        legacy_sum.decisions_detailed.push(DecisionItem {
            text: "Keep v2".into(),
            owner: Some("Никита".into()),
            source_utterance_id: Some(8),
        });
        legacy_sum.notable_quotes.push(SummaryQuote {
            speaker: "Никита".into(),
            text: "Обратная совместимость обязательна.".into(),
            start_ms: 21_500,
            source_utterance_id: Some(9),
        });
        db.upsert_summary(&legacy_sum).unwrap();
        assert_eq!(db.get_summary("gm_v2").unwrap(), Some(legacy_sum));
    }
}
