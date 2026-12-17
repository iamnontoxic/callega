PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS bot_profiles (
    id                TEXT PRIMARY KEY,
    name              TEXT NOT NULL UNIQUE,
    mode              TEXT NOT NULL,
    display_name      TEXT NOT NULL,
    instructions      TEXT NOT NULL DEFAULT '',
    response_style    TEXT NOT NULL DEFAULT 'concise_dialogue',
    voice_enabled         INTEGER NOT NULL DEFAULT 1,
    barge_in_enabled      INTEGER NOT NULL DEFAULT 1,
    virtual_camera_avatar INTEGER NOT NULL DEFAULT 1,
    sandbox_json          TEXT NOT NULL,
    llm_endpoint      TEXT,
    tts_voice         TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meetings (
    id                     TEXT PRIMARY KEY,
    url                    TEXT NOT NULL,
    normalized_url         TEXT NOT NULL,
    platform               TEXT NOT NULL,
    bot_profile_id         TEXT NOT NULL,
    status                 TEXT NOT NULL,
    title                  TEXT,
    participants_json      TEXT NOT NULL DEFAULT '[]',
    utterance_count        INTEGER NOT NULL DEFAULT 0,
    screen_count           INTEGER NOT NULL DEFAULT 0,
    started_at             TEXT NOT NULL,
    ended_at               TEXT,
    worker_pid             INTEGER,
    agent_attribution_json TEXT,
    artifacts_dir          TEXT NOT NULL,
    leave_reason           TEXT,
    stt_backend            TEXT,
    tts_backend            TEXT
);
CREATE INDEX IF NOT EXISTS idx_meetings_status_started ON meetings(status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_meetings_normalized_url ON meetings(normalized_url, status);

CREATE TABLE IF NOT EXISTS utterances (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    meeting_id       TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    seq              INTEGER NOT NULL,
    speaker          TEXT NOT NULL,
    text             TEXT NOT NULL,
    start_ms         INTEGER NOT NULL,
    end_ms           INTEGER NOT NULL,
    is_bot           INTEGER NOT NULL DEFAULT 0,
    source           TEXT NOT NULL DEFAULT 'webrtc_stt',
    stt_backend      TEXT,
    confidence       REAL,
    agent_session_id TEXT,
    created_at       TEXT NOT NULL,
    UNIQUE(meeting_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_utterances_meeting_seq ON utterances(meeting_id, seq);

CREATE VIRTUAL TABLE IF NOT EXISTS utterances_fts USING fts5(
    text,
    speaker,
    meeting_id UNINDEXED,
    content='utterances',
    content_rowid='id',
    tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS utterances_ai AFTER INSERT ON utterances BEGIN
    INSERT INTO utterances_fts(rowid, text, speaker, meeting_id)
    VALUES (new.id, new.text, new.speaker, new.meeting_id);
END;

CREATE TRIGGER IF NOT EXISTS utterances_ad AFTER DELETE ON utterances BEGIN
    INSERT INTO utterances_fts(utterances_fts, rowid, text, speaker, meeting_id)
    VALUES ('delete', old.id, old.text, old.speaker, old.meeting_id);
END;

CREATE TRIGGER IF NOT EXISTS utterances_au AFTER UPDATE ON utterances BEGIN
    INSERT INTO utterances_fts(utterances_fts, rowid, text, speaker, meeting_id)
    VALUES ('delete', old.id, old.text, old.speaker, old.meeting_id);
    INSERT INTO utterances_fts(rowid, text, speaker, meeting_id)
    VALUES (new.id, new.text, new.speaker, new.meeting_id);
END;

CREATE TABLE IF NOT EXISTS screen_frames (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    meeting_id       TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    frame_id         TEXT NOT NULL,
    dhash            TEXT NOT NULL,
    presenter        TEXT NOT NULL DEFAULT 'Screen Share',
    file_path        TEXT NOT NULL,
    width            INTEGER NOT NULL,
    height           INTEGER NOT NULL,
    size_bytes       INTEGER NOT NULL,
    digest_text      TEXT NOT NULL DEFAULT '',
    is_revisit       INTEGER NOT NULL DEFAULT 0,
    revisit_of_frame TEXT,
    captured_at      TEXT NOT NULL,
    UNIQUE(meeting_id, frame_id, captured_at)
);
CREATE INDEX IF NOT EXISTS idx_screen_frames_meeting_ts ON screen_frames(meeting_id, captured_at);

CREATE TABLE IF NOT EXISTS summaries (
    meeting_id          TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
    executive_summary   TEXT NOT NULL,
    key_topics_json     TEXT NOT NULL DEFAULT '[]',
    completed_work_json TEXT NOT NULL DEFAULT '[]',
    source              TEXT,
    model               TEXT,
    key_decisions_json      TEXT NOT NULL DEFAULT '[]',
    action_plan_json        TEXT NOT NULL DEFAULT '[]',
    open_questions_json     TEXT NOT NULL DEFAULT '[]',
    chapters_json           TEXT NOT NULL DEFAULT '[]',
    decisions_detailed_json TEXT NOT NULL DEFAULT '[]',
    notable_quotes_json     TEXT NOT NULL DEFAULT '[]',
    generated_at            TEXT NOT NULL,
    revision            INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS api_tokens (
    id           TEXT PRIMARY KEY,
    label        TEXT NOT NULL UNIQUE,
    token_hash   TEXT NOT NULL UNIQUE,
    scopes_json  TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at   TEXT
);

CREATE TABLE IF NOT EXISTS agent_audit (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_session_id  TEXT NOT NULL,
    meeting_id        TEXT,
    event_type        TEXT NOT NULL,
    action_name       TEXT NOT NULL,
    args_summary_json TEXT NOT NULL DEFAULT '{}',
    result_status     TEXT NOT NULL,
    error_message     TEXT,
    latency_ms        INTEGER,
    created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_audit_meeting ON agent_audit(meeting_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_audit_session ON agent_audit(agent_session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_audit_created ON agent_audit(created_at DESC);

CREATE TABLE IF NOT EXISTS service_configs (
    id          TEXT PRIMARY KEY,
    config_json TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hermes_bindings (
    id                     TEXT PRIMARY KEY,
    callega_profile_id     TEXT NOT NULL,
    install_id             TEXT NOT NULL,
    hermes_profile_id      TEXT NOT NULL,
    target_label           TEXT NOT NULL,
    server_name            TEXT NOT NULL UNIQUE,
    scopes_json            TEXT NOT NULL,
    status                 TEXT NOT NULL,
    reason                 TEXT,
    token_id               TEXT NOT NULL,
    expected_config_digest TEXT,
    operation_id           TEXT NOT NULL,
    last_checked_at        TEXT,
    last_seen_at           TEXT,
    created_at             TEXT NOT NULL,
    updated_at             TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hermes_bindings_profile ON hermes_bindings(callega_profile_id, status);
CREATE INDEX IF NOT EXISTS idx_hermes_bindings_token ON hermes_bindings(token_id);
