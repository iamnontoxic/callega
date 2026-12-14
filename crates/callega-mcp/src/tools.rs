//! 9 MCP-инструментов Callega: схемы для `tools/list`, локальная жёсткая проверка
//! явного `meeting_id` и MCP-envelope результатов (`content` / `structuredContent` /
//! `isError`), идентичные формату `callega-daemon`.

use serde_json::{json, Value};

/// Все 9 инструментов Bot Farm (совпадают с `callega-daemon` `mcp_tools_schema`).
pub const ALL_TOOLS: [&str; 9] = [
    "callega_join",
    "callega_farm_list",
    "callega_status",
    "callega_transcript",
    "callega_screens",
    "callega_say",
    "callega_dialogue",
    "callega_summary",
    "callega_leave",
];

/// Инструменты, требующие явный непустой `meeting_id` (без автоподстановки!).
pub const MEETING_ID_TOOLS: [&str; 7] = [
    "callega_status",
    "callega_transcript",
    "callega_screens",
    "callega_say",
    "callega_dialogue",
    "callega_summary",
    "callega_leave",
];

pub fn is_known_tool(name: &str) -> bool {
    ALL_TOOLS.contains(&name)
}

pub fn requires_meeting_id(name: &str) -> bool {
    MEETING_ID_TOOLS.contains(&name)
}

/// Локальная жёсткая валидация: per-meeting тула обязаны получить явный
/// непустой `meeting_id`. Сообщение совпадает с daemon-версией, чтобы клиент
/// получал одинаковую диагностику при локальном отказе и отказе daemon.
pub fn validate_arguments(name: &str, args: &Value) -> Result<(), String> {
    if requires_meeting_id(name) {
        let raw = args
            .get("meeting_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default();
        if raw.is_empty() {
            return Err(
                "explicit non-empty 'meeting_id' argument is required (Callega never guesses \
                 the latest meeting); call callega_farm_list first"
                    .to_string(),
            );
        }
    }
    Ok(())
}

/// MCP-envelope успешного результата тулa (формат `callega-daemon`).
pub fn tool_ok_envelope(payload: Value) -> Value {
    let text = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_string());
    json!({
        "content": [{ "type": "text", "text": text }],
        "structuredContent": payload,
        "isError": false,
    })
}

/// MCP-envelope ошибки тулa (isError: true — ошибка видна LLM-клиенту).
pub fn tool_error_envelope(message: impl Into<String>) -> Value {
    json!({
        "content": [{ "type": "text", "text": message.into() }],
        "isError": true,
    })
}

/// Схемы 9 MCP-инструментов для `tools/list` (копия контракта `callega-daemon`).
pub fn schema() -> Vec<Value> {
    vec![
        json!({
            "name": "callega_join",
            "description": "Join a Google Meet or Yandex Telemost meeting by explicit allowlisted HTTPS URL.",
            "inputSchema": {
                "type": "object",
                "required": ["url"],
                "properties": {
                    "url": { "type": "string", "description": "Meeting URL (meet.google.com, telemost.yandex.ru, telemost.360.yandex.ru)" },
                    "bot_profile_id": { "type": "string" },
                    "guest_name": { "type": "string" },
                    "language": { "type": "string", "default": "ru" },
                    "force": { "type": "boolean", "default": false },
                    "auto_reply": { "type": "boolean", "default": false }
                }
            }
        }),
        json!({
            "name": "callega_farm_list",
            "description": "List all currently active bots across the Callega Bot Farm.",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "callega_status",
            "description": "Get detailed status for a specific meeting by explicit meeting_id.",
            "inputSchema": {
                "type": "object",
                "required": ["meeting_id"],
                "properties": {
                    "meeting_id": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "callega_transcript",
            "description": "Read transcript utterances for a specific meeting by explicit meeting_id.",
            "inputSchema": {
                "type": "object",
                "required": ["meeting_id"],
                "properties": {
                    "meeting_id": { "type": "string" },
                    "since_seq": { "type": "integer" },
                    "speaker": { "type": "string" },
                    "limit": { "type": "integer", "default": 200 }
                }
            }
        }),
        json!({
            "name": "callega_screens",
            "description": "List captured screen-share keyframes (Tier-1 digests) for a specific meeting.",
            "inputSchema": {
                "type": "object",
                "required": ["meeting_id"],
                "properties": {
                    "meeting_id": { "type": "string" },
                    "limit": { "type": "integer", "default": 50 }
                }
            }
        }),
        json!({
            "name": "callega_say",
            "description": "Speak text aloud via WebAudio micBus in a specific active meeting (explicit meeting_id required).",
            "inputSchema": {
                "type": "object",
                "required": ["meeting_id", "text"],
                "properties": {
                    "meeting_id": { "type": "string" },
                    "text": { "type": "string" },
                    "voice": { "type": "string" },
                    "wait_finish": { "type": "boolean", "default": false }
                }
            }
        }),
        json!({
            "name": "callega_dialogue",
            "description": "Enable, disable, or reconfigure live voice dialogue mode for a specific meeting.",
            "inputSchema": {
                "type": "object",
                "required": ["meeting_id", "enabled"],
                "properties": {
                    "meeting_id": { "type": "string" },
                    "enabled": { "type": "boolean" },
                    "system_prompt": { "type": "string" },
                    "voice": { "type": "string" },
                    "model": { "type": "string" },
                    "standby": { "type": "boolean" }
                }
            }
        }),
        json!({
            "name": "callega_summary",
            "description": "Get or generate the Proactive Summary and Action Plan for a specific meeting.",
            "inputSchema": {
                "type": "object",
                "required": ["meeting_id"],
                "properties": {
                    "meeting_id": { "type": "string" },
                    "regenerate": { "type": "boolean", "default": false }
                }
            }
        }),
        json!({
            "name": "callega_leave",
            "description": "Gracefully leave a specific meeting, finalize artifacts, and trigger summary generation.",
            "inputSchema": {
                "type": "object",
                "required": ["meeting_id"],
                "properties": {
                    "meeting_id": { "type": "string" },
                    "reason": { "type": "string" }
                }
            }
        }),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_contains_exactly_nine_known_tools() {
        let tools = schema();
        assert_eq!(tools.len(), 9);
        let names: Vec<&str> = tools
            .iter()
            .filter_map(|t| t.get("name").and_then(Value::as_str))
            .collect();
        for name in ALL_TOOLS {
            assert!(names.contains(&name), "missing tool {name} in schema");
        }
        for name in &names {
            assert!(ALL_TOOLS.contains(name), "unexpected tool {name}");
        }
        // У каждого тулa есть описание и inputSchema-объект.
        for tool in &tools {
            assert!(tool.get("description").and_then(Value::as_str).unwrap().len() > 10);
            assert_eq!(
                tool.pointer("/inputSchema/type").and_then(Value::as_str),
                Some("object")
            );
        }
    }

    #[test]
    fn per_meeting_tools_require_meeting_id_in_schema() {
        for tool in schema() {
            let name = tool.get("name").and_then(Value::as_str).unwrap();
            let required = tool
                .pointer("/inputSchema/required")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .any(|r| r == "meeting_id")
                })
                .unwrap_or(false);
            assert_eq!(
                required,
                requires_meeting_id(name),
                "schema/MEETING_ID_TOOLS mismatch for {name}"
            );
        }
    }

    #[test]
    fn validate_arguments_enforces_explicit_meeting_id() {
        // Отсутствует / пустой / из пробелов / не-строка → ошибка.
        for bad in [
            json!({}),
            json!({ "meeting_id": "" }),
            json!({ "meeting_id": "   " }),
            json!({ "meeting_id": 42 }),
        ] {
            let err = validate_arguments("callega_status", &bad).unwrap_err();
            assert!(err.contains("meeting_id"), "unexpected message: {err}");
        }
        // Явный id → ок.
        assert!(validate_arguments("callega_status", &json!({ "meeting_id": "mtg_1" })).is_ok());
        // Не-per-meeting тула не требуют meeting_id.
        assert!(validate_arguments("callega_join", &json!({ "url": "https://meet.google.com/x" })).is_ok());
        assert!(validate_arguments("callega_farm_list", &json!({})).is_ok());
    }

    #[test]
    fn envelope_shapes() {
        let ok = tool_ok_envelope(json!({ "a": 1 }));
        assert_eq!(ok.get("isError"), Some(&json!(false)));
        assert_eq!(ok.pointer("/structuredContent/a"), Some(&json!(1)));
        assert_eq!(ok.pointer("/content/0/type"), Some(&json!("text")));

        let err = tool_error_envelope("boom");
        assert_eq!(err.get("isError"), Some(&json!(true)));
        assert_eq!(err.pointer("/content/0/text"), Some(&json!("boom")));
        assert!(err.get("structuredContent").is_none());
    }
}
