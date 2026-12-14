//! MCP-ресурсы `meeting://<id>/transcript|screens|summary`.
//!
//! `resources/list` динамически перечисляет ресурсы активных встреч Bot Farm
//! (через `callega_farm_list` в daemon); `resources/read` читает конкретный
//! ресурс через соответствующий инструмент daemon. Мультиmime — `application/json`.

use serde_json::{json, Value};

/// Тип ресурса встречи.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MeetingResourceKind {
    Transcript,
    Screens,
    Summary,
}

impl MeetingResourceKind {
    pub const ALL: [MeetingResourceKind; 3] = [
        MeetingResourceKind::Transcript,
        MeetingResourceKind::Screens,
        MeetingResourceKind::Summary,
    ];

    pub fn kind_str(self) -> &'static str {
        match self {
            MeetingResourceKind::Transcript => "transcript",
            MeetingResourceKind::Screens => "screens",
            MeetingResourceKind::Summary => "summary",
        }
    }

    /// Инструмент daemon, читающий этот ресурс.
    pub fn tool_name(self) -> &'static str {
        match self {
            MeetingResourceKind::Transcript => "callega_transcript",
            MeetingResourceKind::Screens => "callega_screens",
            MeetingResourceKind::Summary => "callega_summary",
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            MeetingResourceKind::Transcript => "Transcript utterances of the meeting",
            MeetingResourceKind::Screens => "Captured screen-share keyframes (Tier-1 digests)",
            MeetingResourceKind::Summary => "Proactive Summary and Action Plan of the meeting",
        }
    }

    fn from_kind_str(kind: &str) -> Option<Self> {
        match kind {
            "transcript" => Some(MeetingResourceKind::Transcript),
            "screens" => Some(MeetingResourceKind::Screens),
            "summary" => Some(MeetingResourceKind::Summary),
            _ => None,
        }
    }
}

/// `meeting://<meeting_id>/<kind>`.
pub fn meeting_uri(meeting_id: &str, kind: MeetingResourceKind) -> String {
    format!("meeting://{}/{}", encode(meeting_id), kind.kind_str())
}

/// Парсит `meeting://<id>/<transcript|screens|summary>`.
pub fn parse_meeting_uri(uri: &str) -> Option<(String, MeetingResourceKind)> {
    let rest = uri.strip_prefix("meeting://")?;
    let (id, kind) = rest.rsplit_once('/')?;
    let id = decode(id);
    if id.is_empty() {
        return None;
    }
    Some((id, MeetingResourceKind::from_kind_str(kind)?))
}

/// Ресурсы одной встречи (транскрипт, скрины, саммари).
pub fn resources_for_meeting(meeting_id: &str) -> Vec<Value> {
    MeetingResourceKind::ALL
        .iter()
        .map(|&kind| {
            json!({
                "uri": meeting_uri(meeting_id, kind),
                "name": format!("{} [{}]", kind.kind_str(), meeting_id),
                "description": kind.description(),
                "mimeType": "application/json",
            })
        })
        .collect()
}

/// Шаблоны ресурсов для `resources/templates/list`.
pub fn templates_list() -> Value {
    let templates: Vec<Value> = MeetingResourceKind::ALL
        .iter()
        .map(|&kind| {
            json!({
                "uriTemplate": format!("meeting://{{meetingId}}/{}", kind.kind_str()),
                "name": kind.kind_str(),
                "description": kind.description(),
                "mimeType": "application/json",
            })
        })
        .collect();
    json!({ "resourceTemplates": templates })
}

/// Извлекает id активных встреч из результата `callega_farm_list`
/// (поддерживает и `structuredContent.bots`, и корневой `bots`).
pub fn meeting_ids_from_farm_result(farm_result: &Value) -> Vec<String> {
    let bots = farm_result
        .pointer("/structuredContent/bots")
        .and_then(Value::as_array)
        .or_else(|| farm_result.get("bots").and_then(Value::as_array));
    bots
        .map(|bots| {
            bots.iter()
                .filter_map(|bot| {
                    bot.get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|id| !id.is_empty())
                        .map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn encode(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn decode(segment: &str) -> String {
    let bytes = segment.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() + 1 && i + 2 < bytes.len() + 1 {
            let hex = bytes
                .get(i + 1..i + 3)
                .and_then(|pair| {
                    std::str::from_utf8(pair)
                        .ok()
                        .and_then(|s| u8::from_str_radix(s, 16).ok())
                });
            if let Some(byte) = hex {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uri_roundtrip() {
        for kind in MeetingResourceKind::ALL {
            let uri = meeting_uri("mtg_abc", kind);
            assert_eq!(uri, format!("meeting://mtg_abc/{}", kind.kind_str()));
            let (id, parsed_kind) = parse_meeting_uri(&uri).unwrap();
            assert_eq!(id, "mtg_abc");
            assert_eq!(parsed_kind, kind);
        }
    }

    #[test]
    fn parse_rejects_invalid_uris() {
        assert!(parse_meeting_uri("meeting://").is_none());
        assert!(parse_meeting_uri("meeting://mtg_1").is_none());
        assert!(parse_meeting_uri("meeting://mtg_1/chat").is_none());
        assert!(parse_meeting_uri("meeting:///transcript").is_none());
        assert!(parse_meeting_uri("https://example.com/x").is_none());
    }

    #[test]
    fn uri_encodes_and_decodes_unsafe_ids() {
        let uri = meeting_uri("id with space/1", MeetingResourceKind::Summary);
        assert_eq!(uri, "meeting://id%20with%20space%2F1/summary");
        let (id, kind) = parse_meeting_uri(&uri).unwrap();
        assert_eq!(id, "id with space/1");
        assert_eq!(kind, MeetingResourceKind::Summary);
    }

    #[test]
    fn resources_for_meeting_returns_three() {
        let resources = resources_for_meeting("mtg_x");
        assert_eq!(resources.len(), 3);
        let uris: Vec<&str> = resources
            .iter()
            .filter_map(|r| r.get("uri").and_then(Value::as_str))
            .collect();
        assert!(uris.contains(&"meeting://mtg_x/transcript"));
        assert!(uris.contains(&"meeting://mtg_x/screens"));
        assert!(uris.contains(&"meeting://mtg_x/summary"));
    }

    #[test]
    fn meeting_ids_from_farm_result_supports_both_shapes() {
        let structured = json!({
            "structuredContent": { "bots": [ { "id": "mtg_1" }, { "id": "mtg_2" } ] }
        });
        assert_eq!(
            meeting_ids_from_farm_result(&structured),
            vec!["mtg_1".to_string(), "mtg_2".to_string()]
        );
        let plain = json!({ "bots": [ { "id": "mtg_3" }, { "id": "" } ] });
        assert_eq!(meeting_ids_from_farm_result(&plain), vec!["mtg_3".to_string()]);
        assert!(meeting_ids_from_farm_result(&json!({})).is_empty());
    }
}
