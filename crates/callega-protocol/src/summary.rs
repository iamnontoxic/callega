//! Proactive Summary & Action Plan: автосводка встречи (executive summary,
//! ключевые решения, план действий с владельцами и открытые вопросы).
//! Используется MCP-промптом `meeting_minutes`, ресурсом `meeting://{id}/summary`
//! и тулом бота `summary_create`.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Приоритет пункта плана действий.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Priority {
    Low,
    #[default]
    Medium,
    High,
    Critical,
}

/// Пункт плана действий, извлечённый из транскрипта встречи.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionItem {
    /// Ответственный (имя спикера; пусто, если не определён).
    #[serde(default)]
    pub owner: String,
    /// Что нужно сделать.
    pub task: String,
    #[serde(default)]
    pub priority: Priority,
    /// Подсказка срока («до пятницы», «до конца спринта», ISO-дата).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_hint: Option<String>,
    /// Реплика-источник (id реплики, из которой извлечён пункт).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_utterance_id: Option<u64>,
}

fn deserialize_null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    let opt = Option::<T>::deserialize(deserializer)?;
    Ok(opt.unwrap_or_default())
}

/// Хронологическая глава обсуждения с таймкодом и ссылкой на опорную реплику.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SummaryChapter {
    pub title: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub summary: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub start_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_utterance_id: Option<u64>,
}

/// Детализированное решение с опциональным владельцем и репликой-источником.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DecisionItem {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_utterance_id: Option<u64>,
}

/// Дословная содержательная цитата участника встречи.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SummaryQuote {
    pub speaker: String,
    pub text: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub start_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_utterance_id: Option<u64>,
}

/// Автосводка встречи (Proactive Summary & Action Plan).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MeetingSummary {
    pub meeting_id: String,
    /// Executive summary: 3–5 предложений о сути встречи.
    pub executive_summary: String,
    /// Основные темы обсуждения.
    #[serde(default)]
    pub key_topics: Vec<String>,
    /// Выполненные работы и достигнутые результаты.
    #[serde(default)]
    pub completed_work: Vec<String>,
    /// Принятые ключевые решения.
    #[serde(default)]
    pub key_decisions: Vec<String>,
    /// План действий (задачи с владельцами).
    #[serde(default)]
    pub action_plan: Vec<ActionItem>,
    /// Открытые вопросы без ответа.
    #[serde(default)]
    pub open_questions: Vec<String>,
    /// Хронологические главы обсуждения с таймкодами.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub chapters: Vec<SummaryChapter>,
    /// Детализированные решения с авторами и источниками.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub decisions_detailed: Vec<DecisionItem>,
    /// Выделенные содержательные цитаты участников.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notable_quotes: Vec<SummaryQuote>,
    /// Способ генерации («llm» или «offline»); неизвестен для старых сводок.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Модель, использованная при генерации через LLM.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub generated_at: DateTime<Utc>,
}

impl MeetingSummary {
    /// Пустая сводка с текущим временем генерации.
    pub fn new(meeting_id: impl Into<String>, executive_summary: impl Into<String>) -> Self {
        Self {
            meeting_id: meeting_id.into(),
            executive_summary: executive_summary.into(),
            key_topics: Vec::new(),
            completed_work: Vec::new(),
            source: None,
            model: None,
            key_decisions: Vec::new(),
            action_plan: Vec::new(),
            open_questions: Vec::new(),
            chapters: Vec::new(),
            decisions_detailed: Vec::new(),
            notable_quotes: Vec::new(),
            generated_at: Utc::now(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixed_ts() -> DateTime<Utc> {
        "2026-12-11T17:25:14.312Z".parse().expect("valid timestamp")
    }

    fn round_trip<T: Serialize + serde::de::DeserializeOwned>(value: &T) -> T {
        let json = serde_json::to_string(value).expect("serialize");
        serde_json::from_str(&json).expect("deserialize")
    }

    #[test]
    fn meeting_summary_round_trip() {
        let summary = MeetingSummary {
            meeting_id: "gm_abc-defg-hij_20261211_1720".to_string(),
            executive_summary:
                "Обсудили архитектуру шлюза Callega: Rust-демон + Python WebRTC-воркер.".to_string(),
            key_topics: vec!["Архитектура шлюза".to_string()],
            completed_work: vec!["Запустили WebRTC-воркер".to_string()],
            source: Some("llm".to_string()),
            model: Some("test-model".to_string()),
            key_decisions: vec![
                "Утверждён Rust-гибрид (Tauri v2) вместо Electron.".to_string(),
                "IPC между демоном и воркером — строгий JSONL.".to_string(),
            ],
            action_plan: vec![
                ActionItem {
                    owner: "Никита".to_string(),
                    task: "Схема SQLite для agent_events".to_string(),
                    priority: Priority::High,
                    due_hint: Some("до пятницы".to_string()),
                    source_utterance_id: Some(1042),
                },
                ActionItem {
                    owner: String::new(),
                    task: "Выбрать голос TTS для дефолтного профиля".to_string(),
                    priority: Priority::Medium,
                    due_hint: None,
                    source_utterance_id: None,
                },
            ],
            open_questions: vec!["Нужен ли MCP subscriptions в Phase 2?".to_string()],
            chapters: vec![SummaryChapter {
                title: "Архитектура шлюза".to_string(),
                summary: "Никита представил схему Rust-демона и Python-воркера.".to_string(),
                start_ms: 12_000,
                source_utterance_id: Some(1001),
            }],
            decisions_detailed: vec![DecisionItem {
                text: "Утверждён Rust-гибрид (Tauri v2) вместо Electron.".to_string(),
                owner: Some("Никита".to_string()),
                source_utterance_id: Some(1020),
            }],
            notable_quotes: vec![SummaryQuote {
                speaker: "Никита".to_string(),
                text: "IPC между демоном и воркером остаётся строго JSONL без лишних абстракций.".to_string(),
                start_ms: 29_500,
                source_utterance_id: Some(1021),
            }],
            generated_at: fixed_ts(),
        };
        assert_eq!(round_trip(&summary), summary);
        // snake_case имена полей.
        let json = serde_json::to_string(&summary).expect("serialize");
        assert!(json.contains("\"executive_summary\""));
        assert!(json.contains("\"key_decisions\""));
        assert!(json.contains("\"action_plan\""));
        assert!(json.contains("\"open_questions\""));
        assert!(json.contains("\"due_hint\""));
        assert!(json.contains("\"source_utterance_id\""));
    }

    #[test]
    fn meeting_summary_minimal_json_defaults_to_empty_sections() {
        let summary: MeetingSummary = serde_json::from_value(serde_json::json!({
            "meeting_id": "yt_1",
            "executive_summary": "Короткая встреча.",
            "generated_at": "2026-12-11T18:00:00Z"
        }))
        .expect("deserialize");
        assert!(summary.key_decisions.is_empty());
        assert!(summary.action_plan.is_empty());
        assert!(summary.open_questions.is_empty());
    }

    #[test]
    fn legacy_summary_preserves_sections_without_claiming_provenance() {
        let old: MeetingSummary = serde_json::from_value(serde_json::json!({
            "meeting_id": "gm_1",
            "executive_summary": "Release review",
            "key_decisions": ["Keep the rollout paused"],
            "action_plan": [{"task": "Review logs"}],
            "open_questions": ["What caused the outage?"],
            "generated_at": fixed_ts()
        }))
        .unwrap();
        assert_eq!(old.action_plan[0].task, "Review logs");
        assert_eq!(old.key_decisions, ["Keep the rollout paused"]);
        assert_eq!(old.open_questions, ["What caused the outage?"]);
        for summary in [old, MeetingSummary::new("gm_2", "Review")] {
            let json = serde_json::to_value(summary).unwrap();
            assert_eq!(json["key_topics"], serde_json::json!([]));
            assert_eq!(json["completed_work"], serde_json::json!([]));
            assert!(json.get("source").is_none());
            assert!(json.get("model").is_none());
            assert!(json.get("chapters").is_none());
            assert!(json.get("decisions_detailed").is_none());
            assert!(json.get("notable_quotes").is_none());
        }
    }

    #[test]
    fn rich_summary_sections_skip_when_empty_and_round_trip_when_populated() {
        let empty = MeetingSummary::new("gm_empty", "Short sync");
        let empty_json = serde_json::to_value(&empty).expect("serialize empty");
        assert!(empty_json.get("chapters").is_none());
        assert!(empty_json.get("decisions_detailed").is_none());
        assert!(empty_json.get("notable_quotes").is_none());
        assert_eq!(round_trip(&empty), empty);

        // Проверка десериализации с null/опущенными опциональными полями от LLM.
        let partial: MeetingSummary = serde_json::from_value(serde_json::json!({
            "meeting_id": "gm_partial",
            "executive_summary": "Итоги спринта.",
            "chapters": [{"title": "Статус релиза", "summary": null, "start_ms": null}],
            "decisions_detailed": [{"text": "Выкатываем во вторник", "owner": null, "source_utterance_id": 77}],
            "notable_quotes": [{"speaker": "Мария", "text": "Все миграции прошли чисто.", "start_ms": null}],
            "generated_at": fixed_ts()
        }))
        .expect("deserialize partial rich summary");
        assert_eq!(partial.chapters.len(), 1);
        assert_eq!(partial.chapters[0].summary, "");
        assert_eq!(partial.chapters[0].start_ms, 0);
        assert_eq!(partial.chapters[0].source_utterance_id, None);
        assert_eq!(partial.decisions_detailed[0].owner, None);
        assert_eq!(partial.decisions_detailed[0].source_utterance_id, Some(77));
        assert_eq!(partial.notable_quotes[0].start_ms, 0);
        assert_eq!(round_trip(&partial), partial);
    }

    #[test]
    fn action_item_defaults_owner_and_priority() {
        let item: ActionItem = serde_json::from_value(serde_json::json!({
            "task": "Отправить протокол"
        }))
        .expect("deserialize");
        assert_eq!(item.owner, "");
        assert_eq!(item.priority, Priority::Medium);
        assert!(item.due_hint.is_none());
        assert!(item.source_utterance_id.is_none());
        assert_eq!(round_trip(&item), item);
    }

    #[test]
    fn priority_serialization_is_snake_case() {
        for (priority, tag) in [
            (Priority::Low, "low"),
            (Priority::Medium, "medium"),
            (Priority::High, "high"),
            (Priority::Critical, "critical"),
        ] {
            let json = serde_json::to_value(priority).expect("serialize");
            assert_eq!(json, serde_json::json!(tag));
            let back: Priority = serde_json::from_value(json).expect("deserialize");
            assert_eq!(back, priority);
        }
        assert_eq!(Priority::default(), Priority::Medium);
    }
}
