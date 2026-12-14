//! MCP-промпты Callega: `meeting_minutes`, `meeting_qa`, `voice_assistant_brief`.
//!
//! Промпты — статические тексты-инструкции для LLM-клиента (данных daemon не
//! требуют): они направляют агента к нужным инструментам с явным `meeting_id`.

use serde_json::{json, Value};

/// Список промптов для `prompts/list`.
pub fn list() -> Value {
    json!({
        "prompts": [
            {
                "name": "meeting_minutes",
                "description": "Составить протокол встречи Callega: участники, решения, action items с владельцами и дедлайнами.",
                "arguments": [
                    {
                        "name": "meeting_id",
                        "description": "Явный идентификатор встречи (из callega_farm_list)",
                        "required": true
                    }
                ]
            },
            {
                "name": "meeting_qa",
                "description": "Ответить на вопрос по расшифровке встречи, опираясь только на факты транскрипта.",
                "arguments": [
                    {
                        "name": "meeting_id",
                        "description": "Явный идентификатор встречи (из callega_farm_list)",
                        "required": true
                    },
                    {
                        "name": "question",
                        "description": "Вопрос по встрече (опционально — тогда выделить главные темы)",
                        "required": false
                    }
                ]
            },
            {
                "name": "voice_assistant_brief",
                "description": "Проактивный голосовой коллега: краткий голосовой формат + Summary + Action Plan по встрече.",
                "arguments": [
                    {
                        "name": "meeting_id",
                        "description": "Явный идентификатор встречи (из callega_farm_list)",
                        "required": true
                    }
                ]
            }
        ]
    })
}

/// `prompts/get`: возвращает `{description, messages}` или ошибку валидации.
pub fn get(params: &Value) -> Result<Value, String> {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing prompt 'name'".to_string())?;
    let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let arg = |key: &str| -> Option<String> {
        args.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let meeting_id = arg("meeting_id")
        .ok_or_else(|| format!("prompt '{name}' requires an explicit non-empty 'meeting_id' argument"))?;

    let (description, text) = match name {
        "meeting_minutes" => (
            "Протокол встречи Callega: участники, ключевые решения, действие-пункты.",
            format!(
                "Составь протокол встречи Callega `{meeting_id}`.\n\
                 1. Вызови инструмент callega_transcript с аргументами meeting_id=\"{meeting_id}\" \
                 (и при необходимости since_seq/limit) — получи полные реплики участников.\n\
                 2. Вызови callega_summary с meeting_id=\"{meeting_id}\" — Summary и Action Plan \
                 (если summary ещё нет, daemon сгенерирует его).\n\
                 3. Оформи протокол: участники, ключевые решения, действие-пункты \
                 (владелец + срок + приоритет), открытые вопросы.\n\
                 Отвечай на языке, на котором шла встреча. Не выдумывай факты, \
                 которых нет в транскрипте и summary."
            ),
        ),
        "meeting_qa" => {
            let question = arg("question").unwrap_or_else(|| {
                "сформулируй и ответь на 3 самых важных вопроса по этой встрече".to_string()
            });
            (
                "Ответ на вопрос по расшифровке встречи Callega.",
                format!(
                    "Ты отвечаешь на вопрос по расшифровке встречи Callega `{meeting_id}`.\n\
                     Вопрос: {question}\n\
                     1. Вызови callega_transcript с meeting_id=\"{meeting_id}\" — полные реплики.\n\
                     2. При необходимости дополни callega_summary (meeting_id=\"{meeting_id}\").\n\
                     Отвечай строго на основе фактов из транскрипта, цитируй спикеров \
                     («Alice: ...»). Если данных недостаточно — так и скажи."
                ),
            )
        }
        "voice_assistant_brief" => (
            "Голосовой бриф проактивного коллеги: кратко вслух + Summary + Action Plan.",
            format!(
                "Ты — проактивный голосовой коллега на встрече Callega `{meeting_id}`. \
                 Клиент слушает, а не читает: весь ответ должен быть готов к озвучиванию.\n\
                 1. Вызови callega_summary с meeting_id=\"{meeting_id}\" — Summary и Action Plan.\n\
                 2. Выдай ровно три блока:\n\
                    — «Голосовой бриф»: 3–5 коротких разговорных предложений, только суть, \
                     без списков и markdown — этот блок будет произнесён ботом.\n\
                    — «Summary»: краткое резюме встречи по пунктам.\n\
                    — «Action Plan»: каждый пункт с владельцем и сроком.\n\
                 Если встреча ещё не дала данных — скажи это одним предложением \
                 и предложи переспросить позже."
            ),
        ),
        other => return Err(format!("Unknown prompt: {other}")),
    };
    Ok(json!({
        "description": description,
        "messages": [
            {
                "role": "user",
                "content": { "type": "text", "text": text }
            }
        ]
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_has_three_prompts() {
        let prompts = list()["prompts"].as_array().unwrap().clone();
        assert_eq!(prompts.len(), 3);
        let names: Vec<&str> = prompts
            .iter()
            .filter_map(|p| p.get("name").and_then(Value::as_str))
            .collect();
        for expected in ["meeting_minutes", "meeting_qa", "voice_assistant_brief"] {
            assert!(names.contains(&expected));
        }
        // У каждого промпта есть описание и аргумент meeting_id (required).
        for prompt in &prompts {
            assert!(!prompt["description"].as_str().unwrap().is_empty());
            let args = prompt["arguments"].as_array().unwrap();
            let mid = args
                .iter()
                .find(|a| a["name"] == json!("meeting_id"))
                .expect("meeting_id argument");
            assert_eq!(mid["required"], json!(true));
        }
    }

    #[test]
    fn get_requires_name_and_meeting_id() {
        assert!(get(&json!({})).is_err());
        assert!(get(&json!({ "name": "meeting_minutes" })).is_err());
        assert!(get(&json!({ "name": "meeting_minutes", "arguments": { "meeting_id": "  " } })).is_err());
        assert_eq!(
            get(&json!({ "name": "no_such_prompt", "arguments": { "meeting_id": "m1" } }))
                .unwrap_err(),
            "Unknown prompt: no_such_prompt"
        );
    }

    #[test]
    fn voice_assistant_brief_contains_summary_and_action_plan() {
        let result = get(&json!({
            "name": "voice_assistant_brief",
            "arguments": { "meeting_id": "mtg_42" }
        }))
        .unwrap();
        let text = result.pointer("/messages/0/content/text").and_then(Value::as_str).unwrap();
        assert!(text.contains("mtg_42"));
        assert!(text.contains("Summary"));
        assert!(text.contains("Action Plan"));
        assert!(text.contains("голос"));
        assert_eq!(result["messages"].as_array().unwrap().len(), 1);
        assert_eq!(
            result.pointer("/messages/0/role").and_then(Value::as_str),
            Some("user")
        );
    }

    #[test]
    fn meeting_qa_inlines_question() {
        let result = get(&json!({
            "name": "meeting_qa",
            "arguments": { "meeting_id": "mtg_9", "question": "Кто отвечает за релиз?" }
        }))
        .unwrap();
        let text = result.pointer("/messages/0/content/text").and_then(Value::as_str).unwrap();
        assert!(text.contains("Кто отвечает за релиз?"));
        assert!(text.contains("mtg_9"));
    }
}
