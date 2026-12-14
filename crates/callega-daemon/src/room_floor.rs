//! Координатор комнаты (`RoomCoordinator`): реестр ботов комнаты (`RoomRoster`)
//! и арбитраж права речи (`FloorControl` с арендой/lease, TTL, fencing и cooldown).
//!
//! Инварианты (см. `VOICE_AND_HERMES_DESIGN.md` §3 и `VOICE_MODE_BENCHMARK.md` §7):
//! * Ключ комнаты `(PlatformId, canonical_room_id)` объединяет алиасы доменов
//!   (`telemost.yandex.ru` и `telemost.360.yandex.ru`) и отбрасывает query/fragment.
//! * В одной комнате не может быть двух `open` ботов или двух ботов с пересекающимися wake-фразами.
//! * Одновременно правом речи (floor lease) владеет не более ОДНОГО бота на комнату.
//! * На одну человеческую реплику выдаётся не более одной резервации (ранг: `wake` > `follow_up` > `open`).
//! * Неизвестный/смешанный или активный человеческий источник блокирует ручной `say` и автоответ.
//! * При истечении daemon TTL (1500 мс), `revoke`, `stop` или EOF право речи немедленно освобождается.

use std::collections::{HashMap, HashSet};

use callega_protocol::{
    wake_phrases_conflict, ActiveVoiceSource, FloorIntentKind, FloorLease, FloorState,
    PlatformId, RoomBotEntry, RoomPolicy, RoomRole, SourceKind, SpeechPhase, VoiceActivationMode,
    VoiceModeConfig,
};

/// TTL аренды права речи на стороне daemon (мс).
pub const FLOOR_LEASE_TTL_MS: u32 = 1_500;
/// TTL резервации до получения первого аудио-чанка (мс).
pub const FLOOR_RESERVATION_TTL_MS: u64 = 4_000;
/// Окно арбитража/дедупликации заявок на один ход одного спикера (мс).
pub const FLOOR_DEDUP_WINDOW_MS: u64 = 120;
/// Пауза после завершения речи (cooldown) перед следующим автоответом (мс).
pub const FLOOR_COOLDOWN_MS: u64 = 400;
/// Время хранения терминальных решений `floor_intent` для идемпотентности (мс).
pub const FLOOR_DECISION_TTL_MS: u64 = 5_000;
/// TTL снимка ростера комнаты (мс).
pub const ROOM_ROSTER_TTL_MS: u32 = 2_000;
/// TTL свежести снимка `voice_activity` (мс).
pub const VOICE_ACTIVITY_TTL_MS: u64 = 300;
/// TTL эхо-подсказки соседнего бота (`room_echo_hint`, мс).
pub const ROOM_ECHO_HINT_TTL_MS: u32 = 800;

/// Канонический ключ комнаты `(PlatformId, canonical_room_id)`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RoomKey {
    pub platform: PlatformId,
    pub canonical_room_id: String,
}

impl RoomKey {
    /// Вычисляет канонический ключ комнаты из нормализованного URL (без query/fragment).
    /// Варианты доменов Телемоста (`telemost.yandex.ru` / `telemost.360.yandex.ru`) дают один ключ.
    pub fn from_normalized_url(platform: PlatformId, normalized_url: &str) -> Self {
        let without_scheme = normalized_url
            .split_once("://")
            .map(|(_, rest)| rest)
            .unwrap_or(normalized_url);
        let path_part = without_scheme
            .split_once('/')
            .map(|(_, p)| p)
            .unwrap_or_default();
        let clean_path = path_part
            .split(['?', '#'])
            .next()
            .unwrap_or_default()
            .trim_matches('/')
            .to_ascii_lowercase();
        Self {
            platform,
            canonical_room_id: clean_path,
        }
    }
}

/// Ошибки координации комнаты и floor control.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum FloorError {
    #[error("another open_dialogue bot is already active in this room")]
    RoomOpenConflict,
    #[error("wake phrases conflict with another active bot in this room: {0}")]
    WakePhraseConflict(String),
    #[error("room floor is currently busy: {0}")]
    FloorBusy(String),
    #[error("floor reservation expired or unknown")]
    ReservationInvalid,
    #[error("floor lease expired, revoked, or fence mismatch")]
    LeaseInvalid,
    #[error("floor intent denied: {0}")]
    FloorDenied(String),
}

impl FloorError {
    pub fn code(&self) -> &'static str {
        match self {
            FloorError::RoomOpenConflict => "room_open_conflict",
            FloorError::WakePhraseConflict(_) => "wake_phrase_conflict",
            FloorError::FloorBusy(_) => "floor_busy",
            FloorError::ReservationInvalid => "floor_lost",
            FloorError::LeaseInvalid => "floor_lost",
            FloorError::FloorDenied(_) => "floor_denied",
        }
    }
}

/// Участник-бот, зарегистрированный в комнате.
#[derive(Debug, Clone)]
pub struct RoomMember {
    pub session_id: String,
    pub bot_profile_id: String,
    pub display_name: String,
    pub aliases: Vec<String>,
    pub platform_peer_id: Option<String>,
    pub wake_phrases: Vec<String>,
    pub activation: VoiceActivationMode,
    pub output_enabled: bool,
    pub role: RoomRole,
}

impl RoomMember {
    pub fn to_roster_entry(&self) -> RoomBotEntry {
        RoomBotEntry {
            session_id: self.session_id.clone(),
            bot_profile_id: self.bot_profile_id.clone(),
            display_name: self.display_name.clone(),
            aliases: self.aliases.clone(),
            platform_peer_id: self.platform_peer_id.clone(),
            wake_phrases: self.wake_phrases.clone(),
        }
    }
}

/// Результат регистрации `floor_intent`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FloorIntentDecision {
    pub reservation_id: Option<String>,
    pub error_code: Option<String>,
}

/// Изменение состояния floor (для публикации `FloorChanged`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FloorTransition {
    pub room_key: RoomKey,
    pub owner_meeting_id: Option<String>,
    pub state: FloorState,
    pub reason: Option<String>,
}

/// Снимок эхо-подсказки для рассылки соседям по комнате.
#[derive(Debug, Clone)]
pub struct EchoBroadcast {
    pub peer_session_ids: Vec<String>,
    pub daemon_epoch: String,
    pub fence: u64,
    pub chunk_index: u32,
    pub phase: SpeechPhase,
    pub played_ms: u64,
    pub signatures: Vec<String>,
    pub ttl_ms: u32,
}

#[derive(Debug, Clone)]
struct SessionActivity {
    capture_ready: bool,
    active_sources: Vec<ActiveVoiceSource>,
    updated_at_ms: u64,
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
struct FloorReservation {
    reservation_id: String,
    session_id: String,
    turn_id: String,
    speaker_key: Option<String>,
    kind: Option<FloorIntentKind>,
    addressed_bot_id: Option<String>,
    created_at_ms: u64,
    expires_at_ms: u64,
    is_manual_say: bool,
}

#[derive(Debug, Clone)]
struct ActiveLease {
    session_id: String,
    lease: FloorLease,
    expires_at_ms: u64,
    speaking: bool,
}

#[derive(Debug, Clone)]
struct CachedIntentDecision {
    decision: FloorIntentDecision,
    expires_at_ms: u64,
}

#[derive(Debug, Clone)]
struct SpeakerClaim {
    winner_session_id: String,
    winner_rank: u8,
    addressed_bot_id: Option<String>,
    claimed_at_ms: u64,
    ambiguous_dual_wake: bool,
}

#[derive(Debug, Default)]
struct RoomState {
    roster_rev: u64,
    members: HashMap<String, RoomMember>,
    activities: HashMap<String, SessionActivity>,
    reservations: HashMap<String, FloorReservation>,
    active_lease: Option<ActiveLease>,
    cooldown_until_ms: u64,
    speaker_claims: HashMap<String, SpeakerClaim>,
    cached_decisions: HashMap<(String, String), CachedIntentDecision>,
}

/// Актор координации всех комнат (один экземпляр на `callega-daemon`).
#[derive(Debug)]
pub struct RoomCoordinator {
    daemon_epoch: String,
    next_fence: u64,
    next_seq: u64,
    rooms: HashMap<RoomKey, RoomState>,
    session_to_room: HashMap<String, RoomKey>,
}

impl RoomCoordinator {
    pub fn new(daemon_epoch: impl Into<String>) -> Self {
        Self {
            daemon_epoch: daemon_epoch.into(),
            next_fence: 0,
            next_seq: 0,
            rooms: HashMap::new(),
            session_to_room: HashMap::new(),
        }
    }

    pub fn daemon_epoch(&self) -> &str {
        &self.daemon_epoch
    }

    /// Проверяет совместимость нового бота с текущими участниками комнаты ДО спавна.
    pub fn check_join_policy(
        &self,
        room_key: &RoomKey,
        display_name: &str,
        voice_cfg: &VoiceModeConfig,
        exclude_session_id: Option<&str>,
    ) -> Result<RoomPolicy, FloorError> {
        let room = self.rooms.get(room_key);
        if let Some(room) = room {
            for member in room.members.values() {
                if Some(member.session_id.as_str()) == exclude_session_id {
                    continue;
                }
                if voice_cfg.activation == VoiceActivationMode::Open
                    && member.activation == VoiceActivationMode::Open
                {
                    return Err(FloorError::RoomOpenConflict);
                }
                if voice_cfg.activation == VoiceActivationMode::WakePhrase
                    && member.activation == VoiceActivationMode::WakePhrase
                    && wake_phrases_conflict(&voice_cfg.wake_phrases, &member.wake_phrases)
                {
                    return Err(FloorError::WakePhraseConflict(format!(
                        "bot '{}' shares wake phrases with '{}'",
                        display_name, member.display_name
                    )));
                }
            }
        }
        let role = match voice_cfg.activation {
            VoiceActivationMode::Open => RoomRole::OpenCandidate,
            VoiceActivationMode::WakePhrase => RoomRole::Addressed,
            VoiceActivationMode::Off => RoomRole::Passive,
        };
        Ok(RoomPolicy { role })
    }

    /// Регистрирует бота в комнате и возвращает `(roster_rev, entries, member_session_ids)`.
    pub fn register_member(
        &mut self,
        room_key: RoomKey,
        member: RoomMember,
    ) -> (u64, Vec<RoomBotEntry>, Vec<String>) {
        let session_id = member.session_id.clone();
        self.session_to_room.insert(session_id.clone(), room_key.clone());
        let room = self.rooms.entry(room_key).or_default();
        room.members.insert(session_id, member);
        room.roster_rev += 1;
        let entries: Vec<RoomBotEntry> = room.members.values().map(RoomMember::to_roster_entry).collect();
        let sessions: Vec<String> = room.members.keys().cloned().collect();
        (room.roster_rev, entries, sessions)
    }

    /// Обновляет голосовую конфигурацию участника в комнате (после `configure_voice`).
    pub fn update_member_voice(
        &mut self,
        session_id: &str,
        voice_cfg: &VoiceModeConfig,
    ) -> Result<(u64, Vec<RoomBotEntry>, Vec<String>), FloorError> {
        let Some(room_key) = self.session_to_room.get(session_id).cloned() else {
            return Ok((0, Vec::new(), Vec::new()));
        };
        let display_name = self
            .rooms
            .get(&room_key)
            .and_then(|r| r.members.get(session_id))
            .map(|m| m.display_name.clone())
            .unwrap_or_default();
        let policy = self.check_join_policy(&room_key, &display_name, voice_cfg, Some(session_id))?;
        let room = self.rooms.get_mut(&room_key).unwrap();
        if let Some(m) = room.members.get_mut(session_id) {
            m.activation = voice_cfg.activation;
            m.output_enabled = voice_cfg.output_enabled;
            m.wake_phrases = voice_cfg.wake_phrases.clone();
            m.role = policy.role;
            room.roster_rev += 1;
        }
        let entries: Vec<RoomBotEntry> = room.members.values().map(RoomMember::to_roster_entry).collect();
        let sessions: Vec<String> = room.members.keys().cloned().collect();
        Ok((room.roster_rev, entries, sessions))
    }

    /// Обновляет `platform_peer_id` бота по данным из `source_snapshot`.
    pub fn update_member_peer_id(
        &mut self,
        session_id: &str,
        self_peer_id: Option<String>,
    ) -> Option<(u64, Vec<RoomBotEntry>, Vec<String>)> {
        let room_key = self.session_to_room.get(session_id)?.clone();
        let room = self.rooms.get_mut(&room_key)?;
        let member = room.members.get_mut(session_id)?;
        if member.platform_peer_id == self_peer_id {
            return None;
        }
        member.platform_peer_id = self_peer_id;
        room.roster_rev += 1;
        let entries: Vec<RoomBotEntry> = room.members.values().map(RoomMember::to_roster_entry).collect();
        let sessions: Vec<String> = room.members.keys().cloned().collect();
        Some((room.roster_rev, entries, sessions))
    }

    /// Удаляет бота из комнаты, освобождает его lease/reservations и возвращает обновлённый roster.
    pub fn unregister_member(
        &mut self,
        session_id: &str,
    ) -> (Option<(u64, Vec<RoomBotEntry>, Vec<String>)>, Option<FloorTransition>) {
        let Some(room_key) = self.session_to_room.remove(session_id) else {
            return (None, None);
        };
        let Some(room) = self.rooms.get_mut(&room_key) else {
            return (None, None);
        };
        room.members.remove(session_id);
        room.activities.remove(session_id);
        room.reservations.retain(|_, r| r.session_id != session_id);
        let mut transition = None;
        if room
            .active_lease
            .as_ref()
            .map(|l| l.session_id == session_id)
            .unwrap_or(false)
        {
            room.active_lease = None;
            transition = Some(FloorTransition {
                room_key: room_key.clone(),
                owner_meeting_id: None,
                state: FloorState::Free,
                reason: Some("owner_left".to_string()),
            });
        }
        if room.members.is_empty() {
            self.rooms.remove(&room_key);
            return (None, transition);
        }
        room.roster_rev += 1;
        let entries: Vec<RoomBotEntry> = room.members.values().map(RoomMember::to_roster_entry).collect();
        let sessions: Vec<String> = room.members.keys().cloned().collect();
        (Some((room.roster_rev, entries, sessions)), transition)
    }

    /// Возвращает все текущие снимки ростеров комнат (для периодического heartbeat 500 мс).
    pub fn all_room_rosters(&self) -> Vec<(u64, Vec<RoomBotEntry>, Vec<String>)> {
        self.rooms
            .values()
            .filter(|r| !r.members.is_empty())
            .map(|r| {
                let entries = r.members.values().map(RoomMember::to_roster_entry).collect();
                let sessions = r.members.keys().cloned().collect();
                (r.roster_rev, entries, sessions)
            })
            .collect()
    }

    /// Проверяет, занят ли floor в комнате указанной сессии (для `GET /meetings/{id}/voice`).
    pub fn is_room_busy_for(&self, session_id: &str, now_ms: u64) -> bool {
        let Some(room_key) = self.session_to_room.get(session_id) else {
            return false;
        };
        let Some(room) = self.rooms.get(room_key) else {
            return false;
        };
        if let Some(ref active) = room.active_lease {
            if active.expires_at_ms > now_ms && active.session_id != session_id {
                return true;
            }
        }
        false
    }

    /// Обновляет снимок голосовой активности от воркера (`voice_activity`).
    pub fn update_voice_activity(
        &mut self,
        session_id: &str,
        capture_ready: bool,
        active_sources: Vec<ActiveVoiceSource>,
        now_ms: u64,
    ) {
        let Some(room_key) = self.session_to_room.get(session_id).cloned() else {
            return;
        };
        if let Some(room) = self.rooms.get_mut(&room_key) {
            room.activities.insert(
                session_id.to_string(),
                SessionActivity {
                    capture_ready,
                    active_sources,
                    updated_at_ms: now_ms,
                },
            );
        }
    }

    /// Возвращает true, если в комнате есть активный не-бот источник речи (`human`/`unknown`/`mixed`).
    pub fn has_blocking_human_or_unknown_speech(&self, room_key: &RoomKey, now_ms: u64) -> bool {
        let Some(room) = self.rooms.get(room_key) else {
            return false;
        };
        for act in room.activities.values() {
            if now_ms.saturating_sub(act.updated_at_ms) > VOICE_ACTIVITY_TTL_MS {
                continue;
            }
            if !act.capture_ready {
                continue;
            }
            for src in &act.active_sources {
                if matches!(
                    src.source_kind,
                    SourceKind::Human | SourceKind::Unknown | SourceKind::Mixed
                ) && src.voiced_ms > 0
                {
                    return true;
                }
            }
        }
        false
    }

    /// Регистрирует заявку воркера на генерацию ответа (`floor_intent`) ДО вызова LLM.
    pub fn register_intent(
        &mut self,
        session_id: &str,
        turn_id: &str,
        speaker_key: &str,
        kind: FloorIntentKind,
        addressed_bot_id: Option<String>,
        now_ms: u64,
    ) -> FloorIntentDecision {
        let Some(room_key) = self.session_to_room.get(session_id).cloned() else {
            return FloorIntentDecision {
                reservation_id: None,
                error_code: Some("room_not_found".to_string()),
            };
        };

        self.prune_room(&room_key, now_ms);
        self.next_seq += 1;
        let next_res_id = format!("res_{}", self.next_seq);
        let room = self.rooms.get_mut(&room_key).unwrap();

        // Идемпотентность по (session_id, turn_id) в течение 5 с.
        let cache_key = (session_id.to_string(), turn_id.to_string());
        if let Some(cached) = room.cached_decisions.get(&cache_key) {
            if cached.expires_at_ms > now_ms {
                return cached.decision.clone();
            }
        }

        // Если бот не может говорить — сразу отказ.
        let Some(member) = room.members.get(session_id) else {
            return FloorIntentDecision {
                reservation_id: None,
                error_code: Some("room_not_found".to_string()),
            };
        };
        if !member.output_enabled {
            let dec = FloorIntentDecision {
                reservation_id: None,
                error_code: Some("voice_disabled".to_string()),
            };
            room.cached_decisions.insert(
                cache_key,
                CachedIntentDecision {
                    decision: dec.clone(),
                    expires_at_ms: now_ms + FLOOR_DECISION_TTL_MS,
                },
            );
            return dec;
        }

        // Если уже активен чужой lease или cooldown — отказ.
        if let Some(ref active) = room.active_lease {
            if active.expires_at_ms > now_ms && active.session_id != session_id {
                let dec = FloorIntentDecision {
                    reservation_id: None,
                    error_code: Some("floor_busy".to_string()),
                };
                room.cached_decisions.insert(
                    cache_key,
                    CachedIntentDecision {
                        decision: dec.clone(),
                        expires_at_ms: now_ms + FLOOR_DECISION_TTL_MS,
                    },
                );
                return dec;
            }
        }
        if room.cooldown_until_ms > now_ms {
            let dec = FloorIntentDecision {
                reservation_id: None,
                error_code: Some("floor_busy".to_string()),
            };
            room.cached_decisions.insert(
                cache_key,
                CachedIntentDecision {
                    decision: dec.clone(),
                    expires_at_ms: now_ms + FLOOR_DECISION_TTL_MS,
                },
            );
            return dec;
        }

        let rank = kind.priority_rank();
        // Арбитраж по speaker_key в окне 120 мс (или пока жива резервация по этому спикеру).
        if let Some(claim) = room.speaker_claims.get_mut(speaker_key) {
            if now_ms.saturating_sub(claim.claimed_at_ms) <= FLOOR_DEDUP_WINDOW_MS {
                // Два разных явных адресата в одном ходе -> ни один бот не отвечает!
                if kind == FloorIntentKind::Wake
                    && claim.winner_rank == FloorIntentKind::Wake.priority_rank()
                    && claim.winner_session_id != session_id
                    && claim.addressed_bot_id != addressed_bot_id
                {
                    claim.ambiguous_dual_wake = true;
                    // Отзываем ранее выданную резервацию первого кандидата по этому спикеру.
                    let prev_winner = claim.winner_session_id.clone();
                    room.reservations.retain(|_, r| {
                        !(r.session_id == prev_winner
                            && r.speaker_key.as_deref() == Some(speaker_key))
                    });
                    let dec = FloorIntentDecision {
                        reservation_id: None,
                        error_code: Some("floor_denied".to_string()),
                    };
                    room.cached_decisions.insert(
                        cache_key,
                        CachedIntentDecision {
                            decision: dec.clone(),
                            expires_at_ms: now_ms + FLOOR_DECISION_TTL_MS,
                        },
                    );
                    return dec;
                }
                // Если уже есть победитель с равным или более высоким приоритетом — проигрываем.
                if claim.ambiguous_dual_wake || rank >= claim.winner_rank {
                    let dec = FloorIntentDecision {
                        reservation_id: None,
                        error_code: Some("floor_denied".to_string()),
                    };
                    room.cached_decisions.insert(
                        cache_key,
                        CachedIntentDecision {
                            decision: dec.clone(),
                            expires_at_ms: now_ms + FLOOR_DECISION_TTL_MS,
                        },
                    );
                    return dec;
                }
                // Новый кандидат строго выше приоритетом (например, Wake > Open): перехватываем резервацию.
                let prev_winner = claim.winner_session_id.clone();
                room.reservations.retain(|_, r| {
                    !(r.session_id == prev_winner
                        && r.speaker_key.as_deref() == Some(speaker_key))
                });
            }
        }

        room.speaker_claims.insert(
            speaker_key.to_string(),
            SpeakerClaim {
                winner_session_id: session_id.to_string(),
                winner_rank: rank,
                addressed_bot_id: addressed_bot_id.clone(),
                claimed_at_ms: now_ms,
                ambiguous_dual_wake: false,
            },
        );
        room.reservations.insert(
            next_res_id.clone(),
            FloorReservation {
                reservation_id: next_res_id.clone(),
                session_id: session_id.to_string(),
                turn_id: turn_id.to_string(),
                speaker_key: Some(speaker_key.to_string()),
                kind: Some(kind),
                addressed_bot_id,
                created_at_ms: now_ms,
                expires_at_ms: now_ms + FLOOR_RESERVATION_TTL_MS,
                is_manual_say: false,
            },
        );
        let dec = FloorIntentDecision {
            reservation_id: Some(next_res_id),
            error_code: None,
        };
        room.cached_decisions.insert(
            cache_key,
            CachedIntentDecision {
                decision: dec.clone(),
                expires_at_ms: now_ms + FLOOR_DECISION_TTL_MS,
            },
        );
        dec
    }

    /// Резервирует floor для явной команды `say` (проверяет отсутствие активного lease и активной человеческой речи).
    pub fn reserve_for_say(
        &mut self,
        session_id: &str,
        turn_id: &str,
        now_ms: u64,
    ) -> Result<String, FloorError> {
        let Some(room_key) = self.session_to_room.get(session_id).cloned() else {
            return Err(FloorError::FloorBusy("session is not registered in room".to_string()));
        };
        self.prune_room(&room_key, now_ms);
        if self.has_blocking_human_or_unknown_speech(&room_key, now_ms) {
            return Err(FloorError::FloorBusy("human or unknown speaker is currently talking".to_string()));
        }
        let room = self.rooms.get(&room_key).unwrap();
        if let Some(ref active) = room.active_lease {
            if active.expires_at_ms > now_ms {
                return Err(FloorError::FloorBusy(format!(
                    "floor held by session {}",
                    active.session_id
                )));
            }
        }
        // Также запрещаем, если другой бот уже держит активную резервацию на `say`.
        if room
            .reservations
            .values()
            .any(|r| r.expires_at_ms > now_ms && r.is_manual_say && r.session_id != session_id)
        {
            return Err(FloorError::FloorBusy("another manual say is pending in room".to_string()));
        }
        self.next_seq += 1;
        let res_id = format!("res_say_{}", self.next_seq);
        let room = self.rooms.get_mut(&room_key).unwrap();
        room.reservations.insert(
            res_id.clone(),
            FloorReservation {
                reservation_id: res_id.clone(),
                session_id: session_id.to_string(),
                turn_id: turn_id.to_string(),
                speaker_key: None,
                kind: None,
                addressed_bot_id: None,
                created_at_ms: now_ms,
                expires_at_ms: now_ms + FLOOR_RESERVATION_TTL_MS,
                is_manual_say: true,
            },
        );
        Ok(res_id)
    }

    /// Выдаёт `FloorLease` с новым возрастающим `fence` перед подачей первого аудио-чанка.
    pub fn request_lease(
        &mut self,
        session_id: &str,
        reservation_id: &str,
        turn_id: &str,
        now_ms: u64,
    ) -> Result<(FloorLease, FloorTransition), FloorError> {
        let Some(room_key) = self.session_to_room.get(session_id).cloned() else {
            return Err(FloorError::ReservationInvalid);
        };
        self.prune_room(&room_key, now_ms);
        if self.has_blocking_human_or_unknown_speech(&room_key, now_ms) {
            return Err(FloorError::FloorBusy("human or unknown speech active".to_string()));
        }

        let room = self.rooms.get_mut(&room_key).unwrap();
        let Some(res) = room.reservations.get(reservation_id) else {
            return Err(FloorError::ReservationInvalid);
        };
        if res.session_id != session_id || res.turn_id != turn_id || res.expires_at_ms <= now_ms {
            return Err(FloorError::ReservationInvalid);
        }
        let is_manual = res.is_manual_say;
        if let Some(ref active) = room.active_lease {
            if active.expires_at_ms > now_ms {
                return Err(FloorError::FloorBusy(format!(
                    "floor already held by {}",
                    active.session_id
                )));
            }
        }
        if !is_manual && room.cooldown_until_ms > now_ms {
            return Err(FloorError::FloorBusy("room floor in post-speech cooldown".to_string()));
        }

        room.reservations.remove(reservation_id);
        self.next_fence += 1;
        let fence = self.next_fence;
        let lease = FloorLease {
            lease_id: format!("lease_{fence}"),
            daemon_epoch: self.daemon_epoch.clone(),
            fence,
            ttl_ms: FLOOR_LEASE_TTL_MS,
        };
        room.active_lease = Some(ActiveLease {
            session_id: session_id.to_string(),
            lease: lease.clone(),
            expires_at_ms: now_ms + u64::from(FLOOR_LEASE_TTL_MS),
            speaking: false,
        });
        let transition = FloorTransition {
            room_key,
            owner_meeting_id: Some(session_id.to_string()),
            state: FloorState::Granted,
            reason: None,
        };
        Ok((lease, transition))
    }

    /// Продлевает действующий `FloorLease` (возвращает тот же `lease_id` и `fence`).
    pub fn renew_lease(
        &mut self,
        session_id: &str,
        lease_id: &str,
        fence: u64,
        now_ms: u64,
    ) -> Result<FloorLease, FloorError> {
        let Some(room_key) = self.session_to_room.get(session_id).cloned() else {
            return Err(FloorError::LeaseInvalid);
        };
        self.prune_room(&room_key, now_ms);
        let room = self.rooms.get_mut(&room_key).unwrap();
        let Some(ref mut active) = room.active_lease else {
            return Err(FloorError::LeaseInvalid);
        };
        if active.session_id != session_id
            || active.lease.lease_id != lease_id
            || active.lease.fence != fence
            || active.expires_at_ms <= now_ms
        {
            return Err(FloorError::LeaseInvalid);
        }
        active.expires_at_ms = now_ms + u64::from(FLOOR_LEASE_TTL_MS);
        Ok(active.lease.clone())
    }

    /// Освобождает аренду после закрытия browser gate; включает 400 мс cooldown при обычном завершении.
    pub fn release_lease(
        &mut self,
        session_id: &str,
        lease_id: &str,
        fence: u64,
        reason: &str,
        now_ms: u64,
    ) -> Option<FloorTransition> {
        let room_key = self.session_to_room.get(session_id)?.clone();
        let room = self.rooms.get_mut(&room_key)?;
        let matches = room
            .active_lease
            .as_ref()
            .map(|a| a.session_id == session_id && a.lease.lease_id == lease_id && a.lease.fence == fence)
            .unwrap_or(false);
        if !matches {
            return None;
        }
        room.active_lease = None;
        let completed = reason == "completed";
        let state = if completed {
            room.cooldown_until_ms = now_ms + FLOOR_COOLDOWN_MS;
            FloorState::Cooldown
        } else {
            room.cooldown_until_ms = 0;
            FloorState::Free
        };
        Some(FloorTransition {
            room_key,
            owner_meeting_id: None,
            state,
            reason: Some(reason.to_string()),
        })
    }

    /// Немедленно отзывает активный lease и все резервации указанной сессии.
    pub fn revoke_session(
        &mut self,
        session_id: &str,
        reason: &str,
    ) -> (Option<FloorLease>, Option<FloorTransition>) {
        let Some(room_key) = self.session_to_room.get(session_id).cloned() else {
            return (None, None);
        };
        let Some(room) = self.rooms.get_mut(&room_key) else {
            return (None, None);
        };
        room.reservations.retain(|_, r| r.session_id != session_id);
        if let Some(active) = room.active_lease.as_ref() {
            if active.session_id == session_id {
                let revoked = room.active_lease.take().unwrap().lease;
                room.cooldown_until_ms = 0;
                return (
                    Some(revoked),
                    Some(FloorTransition {
                        room_key,
                        owner_meeting_id: None,
                        state: FloorState::Free,
                        reason: Some(reason.to_string()),
                    }),
                );
            }
        }
        (None, None)
    }

    /// Проверяет и принимает `speech_progress` от текущего владельца lease, возвращая `room_echo_hint` для соседей.
    pub fn accept_speech_progress(
        &mut self,
        session_id: &str,
        fence: u64,
        chunk_index: u32,
        phase: SpeechPhase,
        played_ms: u64,
        echo_signatures: Vec<String>,
        now_ms: u64,
    ) -> Option<(Option<FloorTransition>, EchoBroadcast)> {
        let room_key = self.session_to_room.get(session_id)?.clone();
        let room = self.rooms.get_mut(&room_key)?;
        let active = room.active_lease.as_mut()?;
        if active.session_id != session_id || active.lease.fence != fence || active.expires_at_ms <= now_ms {
            return None;
        }
        let mut transition = None;
        if phase == SpeechPhase::Started && !active.speaking {
            active.speaking = true;
            transition = Some(FloorTransition {
                room_key: room_key.clone(),
                owner_meeting_id: Some(session_id.to_string()),
                state: FloorState::Speaking,
                reason: None,
            });
        }
        let peer_session_ids: Vec<String> = room
            .members
            .keys()
            .filter(|sid| sid.as_str() != session_id)
            .cloned()
            .collect();
        let signatures: Vec<String> = if phase == SpeechPhase::Started {
            echo_signatures.into_iter().take(16).collect()
        } else {
            Vec::new()
        };
        Some((
            transition,
            EchoBroadcast {
                peer_session_ids,
                daemon_epoch: self.daemon_epoch.clone(),
                fence,
                chunk_index,
                phase,
                played_ms,
                signatures,
                ttl_ms: ROOM_ECHO_HINT_TTL_MS,
            },
        ))
    }

    /// Автоматически освобождает просроченные leases по TTL во всех комнатах.
    pub fn expire_stale_leases(&mut self, now_ms: u64) -> Vec<(String, FloorLease, FloorTransition)> {
        let mut expired = Vec::new();
        let keys: Vec<RoomKey> = self.rooms.keys().cloned().collect();
        for key in keys {
            if let Some(room) = self.rooms.get_mut(&key) {
                room.reservations.retain(|_, r| r.expires_at_ms > now_ms);
                room.cached_decisions.retain(|_, c| c.expires_at_ms > now_ms);
                if let Some(ref active) = room.active_lease {
                    if active.expires_at_ms <= now_ms {
                        let stale = room.active_lease.take().unwrap();
                        expired.push((
                            stale.session_id,
                            stale.lease,
                            FloorTransition {
                                room_key: key.clone(),
                                owner_meeting_id: None,
                                state: FloorState::Free,
                                reason: Some("lease_ttl_expired".to_string()),
                            },
                        ));
                    }
                }
            }
        }
        expired
    }

    fn prune_room(&mut self, room_key: &RoomKey, now_ms: u64) {
        if let Some(room) = self.rooms.get_mut(room_key) {
            room.reservations.retain(|_, r| r.expires_at_ms > now_ms);
            room.cached_decisions.retain(|_, c| c.expires_at_ms > now_ms);
            if let Some(ref active) = room.active_lease {
                if active.expires_at_ms <= now_ms {
                    room.active_lease = None;
                }
            }
            if room.cooldown_until_ms <= now_ms {
                room.cooldown_until_ms = 0;
            }
        }
    }

    /// Все session_id в комнате указанной сессии.
    pub fn room_sessions(&self, session_id: &str) -> Vec<String> {
        let Some(room_key) = self.session_to_room.get(session_id) else {
            return Vec::new();
        };
        self.rooms
            .get(room_key)
            .map(|r| r.members.keys().cloned().collect())
            .unwrap_or_default()
    }

    /// Все уникальные ключи активных комнат.
    pub fn active_room_count(&self) -> usize {
        self.rooms.len()
    }

    /// Проверяет, принадлежит ли `other_session_id` той же комнате.
    pub fn same_room(&self, a: &str, b: &str) -> bool {
        match (self.session_to_room.get(a), self.session_to_room.get(b)) {
            (Some(ka), Some(kb)) => ka == kb,
            _ => false,
        }
    }

    /// Возвращает всех ботов комнаты, в которой находится `session_id`.
    pub fn room_bots_for(&self, session_id: &str) -> Vec<RoomBotEntry> {
        let Some(room_key) = self.session_to_room.get(session_id) else {
            return Vec::new();
        };
        self.rooms
            .get(room_key)
            .map(|r| r.members.values().map(RoomMember::to_roster_entry).collect())
            .unwrap_or_default()
    }

    /// Проверяет пересечение имён/алиасов внутри комнаты (для диагностики).
    pub fn peer_bot_names(&self, session_id: &str) -> HashSet<String> {
        let Some(room_key) = self.session_to_room.get(session_id) else {
            return HashSet::new();
        };
        self.rooms
            .get(room_key)
            .map(|r| {
                r.members
                    .values()
                    .filter(|m| m.session_id != session_id)
                    .map(|m| m.display_name.clone())
                    .collect()
            })
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_member(sid: &str, name: &str, cfg: &VoiceModeConfig) -> RoomMember {
        RoomMember {
            session_id: sid.to_string(),
            bot_profile_id: format!("prof_{sid}"),
            display_name: name.to_string(),
            aliases: vec![name.to_lowercase()],
            platform_peer_id: None,
            wake_phrases: cfg.wake_phrases.clone(),
            activation: cfg.activation,
            output_enabled: cfg.output_enabled,
            role: RoomRole::Addressed,
        }
    }

    #[test]
    fn telemost_domain_variants_share_same_canonical_room_key() {
        let k1 = RoomKey::from_normalized_url(
            PlatformId::YandexTelemost,
            "https://telemost.yandex.ru/j/123456?token=abc",
        );
        let k2 = RoomKey::from_normalized_url(
            PlatformId::YandexTelemost,
            "https://telemost.360.yandex.ru/j/123456/#frag",
        );
        assert_eq!(k1, k2);
        assert_eq!(k1.canonical_room_id, "j/123456");
    }

    #[test]
    fn room_join_policy_rejects_dual_open_and_wake_phrase_conflicts() {
        let mut coord = RoomCoordinator::new("ep_1");
        let rk = RoomKey::from_normalized_url(PlatformId::YandexTelemost, "https://telemost.yandex.ru/j/42");

        let open_cfg = VoiceModeConfig::open_dialogue();
        coord.register_member(rk.clone(), make_member("s1", "Bot A", &open_cfg));
        // Second open bot rejected.
        assert_eq!(
            coord.check_join_policy(&rk, "Bot B", &open_cfg, None),
            Err(FloorError::RoomOpenConflict)
        );
        // Safe quiet_secretary override allowed.
        let quiet = VoiceModeConfig::quiet_secretary();
        assert!(coord.check_join_policy(&rk, "Bot B", &quiet, None).is_ok());

        // Wake phrase conflict rejected, disjoint wake phrases allowed.
        let wake_a = VoiceModeConfig::on_call(vec!["Гермес".to_string()]);
        let wake_dup = VoiceModeConfig::on_call(vec!["гермис".to_string()]);
        let wake_b = VoiceModeConfig::on_call(vec!["Коллега Ассистент".to_string()]);
        let rk2 = RoomKey::from_normalized_url(PlatformId::GoogleMeet, "https://meet.google.com/abc-defg-hij");
        coord.register_member(rk2.clone(), make_member("s2", "Callega Hermes", &wake_a));
        assert!(matches!(
            coord.check_join_policy(&rk2, "Bot Dup", &wake_dup, None),
            Err(FloorError::WakePhraseConflict(_))
        ));
        assert!(coord.check_join_policy(&rk2, "Коллега Ассистент", &wake_b, None).is_ok());
    }

    #[test]
    fn floor_arbitration_grants_single_lease_enforces_ttl_renew_and_dual_wake_deny() {
        let mut coord = RoomCoordinator::new("ep_1");
        let rk = RoomKey::from_normalized_url(PlatformId::YandexTelemost, "https://telemost.yandex.ru/j/99");
        let cfg_a = VoiceModeConfig::on_call(vec!["Гермес".to_string()]);
        let cfg_b = VoiceModeConfig::on_call(vec!["Коллега Ассистент".to_string()]);
        coord.register_member(rk.clone(), make_member("bot_a", "Callega Hermes", &cfg_a));
        coord.register_member(rk.clone(), make_member("bot_b", "Коллега Ассистент", &cfg_b));

        // 1. Single speaker turn: Wake wins over Open/FollowUp.
        let d_open = coord.register_intent("bot_b", "t1", "peer_human_1", FloorIntentKind::Open, None, 1000);
        assert!(d_open.reservation_id.is_some());
        let d_wake = coord.register_intent(
            "bot_a",
            "t1",
            "peer_human_1",
            FloorIntentKind::Wake,
            Some("prof_bot_a".to_string()),
            1050,
        );
        assert!(d_wake.reservation_id.is_some());
        // Previous Open reservation was invalidated when Wake won!
        assert!(coord.request_lease("bot_b", d_open.reservation_id.as_deref().unwrap(), "t1", 1060).is_err());

        // 2. bot_a acquires lease -> bot_b cannot acquire lease or manual say.
        let (lease_a, tr) = coord
            .request_lease("bot_a", d_wake.reservation_id.as_deref().unwrap(), "t1", 1070)
            .expect("lease a");
        assert_eq!(lease_a.fence, 1);
        assert_eq!(tr.state, FloorState::Granted);
        assert!(coord.reserve_for_say("bot_b", "t_say", 1100).is_err());

        // 3. Renew extends lease TTL with same fence.
        let renewed = coord
            .renew_lease("bot_a", &lease_a.lease_id, lease_a.fence, 1500)
            .expect("renew");
        assert_eq!(renewed.fence, lease_a.fence);
        // Expired lease auto-releases after TTL (1500 + 1500 = 3000).
        let expired = coord.expire_stale_leases(3001);
        assert_eq!(expired.len(), 1);
        assert_eq!(expired[0].0, "bot_a");

        // 4. Two different explicit wakes in the same turn -> both denied (no cross-talk).
        let w1 = coord.register_intent(
            "bot_a",
            "t2",
            "peer_human_1",
            FloorIntentKind::Wake,
            Some("prof_bot_a".to_string()),
            4000,
        );
        assert!(w1.reservation_id.is_some());
        let w2 = coord.register_intent(
            "bot_b",
            "t2",
            "peer_human_1",
            FloorIntentKind::Wake,
            Some("prof_bot_b".to_string()),
            4050,
        );
        assert!(w2.reservation_id.is_none());
        assert_eq!(w2.error_code.as_deref(), Some("floor_denied"));
        // First winner's reservation was also revoked.
        assert!(coord.request_lease("bot_a", w1.reservation_id.as_deref().unwrap(), "t2", 4060).is_err());
    }

    #[test]
    fn human_or_unknown_voice_activity_blocks_manual_say_and_peer_bot_does_not() {
        let mut coord = RoomCoordinator::new("ep_1");
        let rk = RoomKey::from_normalized_url(PlatformId::GoogleMeet, "https://meet.google.com/aaa-bbbb-ccc");
        let cfg = VoiceModeConfig::quiet_secretary();
        coord.register_member(rk.clone(), make_member("bot_a", "Callega", &cfg));

        // Active human blocks say.
        coord.update_voice_activity(
            "bot_a",
            true,
            vec![ActiveVoiceSource {
                speaker_key: "peer_1".to_string(),
                source_kind: SourceKind::Human,
                frame_epoch: 1,
                voiced_ms: 400,
            }],
            1000,
        );
        assert!(matches!(coord.reserve_for_say("bot_a", "say1", 1100), Err(FloorError::FloorBusy(_))));

        // Unknown source also blocks say (fail-closed).
        coord.update_voice_activity(
            "bot_a",
            true,
            vec![ActiveVoiceSource {
                speaker_key: "unk".to_string(),
                source_kind: SourceKind::Unknown,
                frame_epoch: 1,
                voiced_ms: 250,
            }],
            1200,
        );
        assert!(matches!(coord.reserve_for_say("bot_a", "say2", 1300), Err(FloorError::FloorBusy(_))));

        // After 300ms TTL silence, say succeeds.
        assert!(coord.reserve_for_say("bot_a", "say3", 1600).is_ok());
    }
}
