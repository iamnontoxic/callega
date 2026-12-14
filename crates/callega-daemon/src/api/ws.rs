//! WebSocket-потоки живых событий: `/ws/v1/events` и `/ws/v1/meetings/{id}/live`
//! с поддержкой replay по `since_seq` и клиентских команд (`subscribe`, `ping`).

use std::collections::HashSet;
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::response::Response;
use callega_protocol::{DaemonEventPayload, Transport};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::sync::broadcast::error::RecvError;

use crate::api::ApiError;
use crate::AppState;

#[derive(Debug, Deserialize, Default)]
pub struct WsQuery {
    #[serde(default)]
    pub since_seq: u64,
    #[serde(default = "default_true")]
    pub include_audio_levels: bool,
    #[serde(default)]
    pub daemon_epoch: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum ClientWsCommand {
    Ping,
    Subscribe {
        #[serde(default, alias = "meetingIds")]
        meeting_ids: Vec<String>,
        #[serde(default = "default_true", alias = "includeAudioLevels")]
        include_audio_levels: bool,
    },
}

/// `GET /ws/v1/events`
pub async fn ws_global_events(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    let is_owner = caller.is_owner();
    Ok(ws.on_upgrade(move |socket| {
        handle_socket(
            socket,
            state,
            None,
            is_owner,
            q.since_seq,
            q.include_audio_levels,
            q.daemon_epoch,
        )
    }))
}

/// `GET /ws/v1/meetings/{id}/live`
pub async fn ws_meeting_live(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(meeting_id): Path<String>,
    Query(q): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let caller = state.security.authenticate_request(&headers, Transport::RestUi)?;
    if !caller.has_scope("read") {
        return Err(ApiError::forbidden("missing scope: read"));
    }
    if let Some(binding) = caller.bound_binding() {
        let session = state.supervisor.get_meeting(&meeting_id).await?;
        if session.owner_binding_id.as_deref() != Some(binding.id.as_str())
            || session.bot_profile_id != binding.callega_profile_id
        {
            return Err(ApiError::not_found(format!("meeting {meeting_id:?} not found")));
        }
    }
    let is_owner = caller.is_owner();
    Ok(ws.on_upgrade(move |socket| {
        handle_socket(
            socket,
            state,
            Some(meeting_id),
            is_owner,
            q.since_seq,
            q.include_audio_levels,
            q.daemon_epoch,
        )
    }))
}

fn build_ws_hello(
    current_epoch: &str,
    latest_seq: u64,
    since_seq: u64,
    client_daemon_epoch: Option<&str>,
) -> (u64, serde_json::Value) {
    let epoch_mismatch = client_daemon_epoch
        .map(|ep| !ep.trim().is_empty() && ep.trim() != current_epoch)
        .unwrap_or(false);
    let effective_since_seq = if epoch_mismatch || since_seq > latest_seq {
        0
    } else {
        since_seq
    };
    let replay_reset = effective_since_seq != since_seq;
    let hello = serde_json::json!({
        "type": "hello",
        "daemon_epoch": current_epoch,
        "latest_seq": latest_seq,
        "since_seq": effective_since_seq,
        "replay_reset": replay_reset,
    });
    (effective_since_seq, hello)
}

async fn handle_socket(
    socket: WebSocket,
    state: Arc<AppState>,
    fixed_meeting_id: Option<String>,
    is_owner: bool,
    since_seq: u64,
    mut include_audio_levels: bool,
    client_daemon_epoch: Option<String>,
) {
    let (mut sender, mut receiver) = socket.split();
    let mut rx = state.event_bus.subscribe();

    let current_epoch = state.event_bus.daemon_epoch().to_string();
    let latest_seq = state.event_bus.latest_seq();
    let (effective_since_seq, hello) = build_ws_hello(
        &current_epoch,
        latest_seq,
        since_seq,
        client_daemon_epoch.as_deref(),
    );
    if sender.send(Message::Text(hello.to_string().into())).await.is_err() {
        return;
    }

    let mut filter_meetings: Option<HashSet<String>> = fixed_meeting_id
        .as_ref()
        .map(|id| HashSet::from([id.clone()]));

    // Отправляем replay событий после effective_since_seq.
    let replayed = state
        .event_bus
        .replay_since(effective_since_seq, fixed_meeting_id.as_deref());
    let mut last_sent_seq = effective_since_seq;
    for ev in replayed {
        if !is_owner && matches!(ev.payload, DaemonEventPayload::HermesBindingStatus { .. }) {
            continue;
        }
        if let Ok(text) = serde_json::to_string(&ev) {
            last_sent_seq = last_sent_seq.max(ev.seq);
            if sender.send(Message::Text(text.into())).await.is_err() {
                return;
            }
        }
    }

    loop {
        tokio::select! {
            recv_res = rx.recv() => {
                match recv_res {
                    Ok(ev) => {
                        if ev.seq <= last_sent_seq {
                            continue;
                        }
                        if !is_owner && matches!(ev.payload, DaemonEventPayload::HermesBindingStatus { .. }) {
                            continue;
                        }
                        if !include_audio_levels && matches!(ev.payload, DaemonEventPayload::AudioLevels { .. }) {
                            continue;
                        }
                        if let Some(ref allowed) = filter_meetings {
                            match ev.meeting_id.as_deref() {
                                Some(mid) if allowed.contains(mid) => {}
                                _ => continue,
                            }
                        }
                        last_sent_seq = ev.seq;
                        if let Ok(text) = serde_json::to_string(&ev) {
                            if sender.send(Message::Text(text.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(RecvError::Lagged(skipped)) => {
                        let notice = serde_json::json!({
                            "type": "lagged",
                            "daemon_epoch": current_epoch,
                            "skipped": skipped,
                            "latest_seq": state.event_bus.latest_seq(),
                        });
                        if sender.send(Message::Text(notice.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    Err(RecvError::Closed) => break,
                }
            }
            incoming = receiver.next() => {
                match incoming {
                    Some(Ok(Message::Text(raw))) => {
                        if let Ok(cmd) = serde_json::from_str::<ClientWsCommand>(&raw) {
                            match cmd {
                                ClientWsCommand::Ping => {
                                    let pong = serde_json::json!({ "type": "pong" });
                                    if sender.send(Message::Text(pong.to_string().into())).await.is_err() {
                                        break;
                                    }
                                }
                                ClientWsCommand::Subscribe { meeting_ids, include_audio_levels: inc } => {
                                    include_audio_levels = inc;
                                    if fixed_meeting_id.is_none() {
                                        if meeting_ids.is_empty() || meeting_ids.iter().any(|m| m == "*") {
                                            filter_meetings = None;
                                        } else {
                                            filter_meetings = Some(meeting_ids.into_iter().collect());
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(Message::Ping(payload))) => {
                        let _ = sender.send(Message::Pong(payload)).await;
                    }
                    _ => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ws_hello_resets_since_seq_on_epoch_mismatch_or_seq_ahead() {
        let (eff, hello) = build_ws_hello("epoch-2", 10, 7, Some("epoch-1"));
        assert_eq!(eff, 0);
        assert_eq!(hello["type"], "hello");
        assert_eq!(hello["daemon_epoch"], "epoch-2");
        assert_eq!(hello["since_seq"], 0);
        assert_eq!(hello["replay_reset"], true);

        let (eff_same, hello_same) = build_ws_hello("epoch-2", 10, 7, Some("epoch-2"));
        assert_eq!(eff_same, 7);
        assert_eq!(hello_same["replay_reset"], false);

        let (eff_ahead, hello_ahead) = build_ws_hello("epoch-2", 5, 42, None);
        assert_eq!(eff_ahead, 0);
        assert_eq!(hello_ahead["replay_reset"], true);
    }
}
