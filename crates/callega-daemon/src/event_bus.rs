//! Типизированная шина событий (`EventBus`) с `tokio::sync::broadcast` и
//! кольцевым буфером replay для переподключения WebSocket/UI клиентов.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::RwLock;

use callega_protocol::{DaemonEvent, DaemonEventPayload};
use tokio::sync::broadcast;
use uuid::Uuid;

/// Ёмкость канала broadcast по умолчанию.
pub const DEFAULT_CHANNEL_CAPACITY: usize = 1024;
/// Ёмкость глобального ring-buffer replay по умолчанию.
pub const DEFAULT_GLOBAL_REPLAY_CAPACITY: usize = 512;
/// Ёмкость per-meeting ring-buffer replay по умолчанию.
pub const DEFAULT_MEETING_REPLAY_CAPACITY: usize = 200;

struct ReplayBuffers {
    global: VecDeque<DaemonEvent>,
    per_meeting: HashMap<String, VecDeque<DaemonEvent>>,
    global_cap: usize,
    meeting_cap: usize,
}

impl ReplayBuffers {
    fn new(global_cap: usize, meeting_cap: usize) -> Self {
        Self {
            global: VecDeque::with_capacity(global_cap),
            per_meeting: HashMap::new(),
            global_cap,
            meeting_cap,
        }
    }

    fn push(&mut self, event: DaemonEvent) {
        if self.global_cap > 0 {
            if self.global.len() >= self.global_cap {
                self.global.pop_front();
            }
            self.global.push_back(event.clone());
        }
        if let Some(meeting_id) = event.meeting_id.as_ref() {
            if self.meeting_cap > 0 {
                let ring = self
                    .per_meeting
                    .entry(meeting_id.clone())
                    .or_insert_with(|| VecDeque::with_capacity(self.meeting_cap));
                if ring.len() >= self.meeting_cap {
                    ring.pop_front();
                }
                ring.push_back(event);
            }
        }
    }
}

/// In-process pub/sub шина событий Callega с монотонным `seq`, `daemon_epoch` и replay.
pub struct EventBus {
    daemon_epoch: String,
    tx: broadcast::Sender<DaemonEvent>,
    next_seq: AtomicU64,
    replay: RwLock<ReplayBuffers>,
}

impl EventBus {
    /// Создаёт новую шину с настраиваемыми размерами буферов и уникальным `daemon_epoch`.
    pub fn new(channel_capacity: usize, global_replay_cap: usize, meeting_replay_cap: usize) -> Self {
        let (tx, _rx) = broadcast::channel(channel_capacity.max(16));
        Self {
            daemon_epoch: Uuid::new_v4().to_string(),
            tx,
            next_seq: AtomicU64::new(1),
            replay: RwLock::new(ReplayBuffers::new(global_replay_cap, meeting_replay_cap)),
        }
    }

    /// Уникальный идентификатор текущего запуска демона (для сброса `since_seq` при рестарте).
    pub fn daemon_epoch(&self) -> &str {
        &self.daemon_epoch
    }

    /// Создаёт шину с дефолтными лимитами.
    pub fn with_defaults() -> Self {
        Self::new(
            DEFAULT_CHANNEL_CAPACITY,
            DEFAULT_GLOBAL_REPLAY_CAPACITY,
            DEFAULT_MEETING_REPLAY_CAPACITY,
        )
    }

    /// Публикует событие в ring-buffer (кроме высокочастотного `AudioLevels`) и рассылает подписчикам.
    pub fn publish(&self, meeting_id: Option<String>, payload: DaemonEventPayload) -> DaemonEvent {
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let is_ephemeral = matches!(payload, DaemonEventPayload::AudioLevels { .. });
        let event = DaemonEvent::new(seq, meeting_id, payload);

        if !is_ephemeral {
            if let Ok(mut guard) = self.replay.write() {
                guard.push(event.clone());
            }
        }

        let _ = self.tx.send(event.clone());
        event
    }

    /// Подписка на живой поток событий.
    pub fn subscribe(&self) -> broadcast::Receiver<DaemonEvent> {
        self.tx.subscribe()
    }

    /// Число активных подписчиков (для `/health`).
    pub fn subscriber_count(&self) -> usize {
        self.tx.receiver_count()
    }

    /// Текущий последний опубликованный `seq` (0 если событий ещё не было).
    pub fn latest_seq(&self) -> u64 {
        self.next_seq.load(Ordering::Relaxed).saturating_sub(1)
    }

    /// Replay событий строго после `since_seq` (опционально отфильтрованных по `meeting_id`).
    pub fn replay_since(&self, since_seq: u64, meeting_id: Option<&str>) -> Vec<DaemonEvent> {
        let Ok(guard) = self.replay.read() else {
            return Vec::new();
        };
        match meeting_id {
            Some(mid) => guard
                .per_meeting
                .get(mid)
                .map(|ring| ring.iter().filter(|e| e.seq > since_seq).cloned().collect())
                .unwrap_or_default(),
            None => guard
                .global
                .iter()
                .filter(|e| e.seq > since_seq)
                .cloned()
                .collect(),
        }
    }

    /// Последние `limit` событий из replay-буфера.
    pub fn recent(&self, limit: usize, meeting_id: Option<&str>) -> Vec<DaemonEvent> {
        let Ok(guard) = self.replay.read() else {
            return Vec::new();
        };
        let source: Box<dyn DoubleEndedIterator<Item = &DaemonEvent> + '_> = match meeting_id {
            Some(mid) => match guard.per_meeting.get(mid) {
                Some(ring) => Box::new(ring.iter()),
                None => return Vec::new(),
            },
            None => Box::new(guard.global.iter()),
        };
        let mut items: Vec<DaemonEvent> = source.rev().take(limit).cloned().collect();
        items.reverse();
        items
    }
}

impl Default for EventBus {
    fn default() -> Self {
        Self::with_defaults()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use callega_protocol::{DialogueState, MeetingStatus};

    #[tokio::test]
    async fn publish_broadcasts_and_replays_with_ring_eviction() {
        let bus = EventBus::new(32, 3, 2);
        let mut rx = bus.subscribe();

        for idx in 0..5u64 {
            let mid = if idx % 2 == 0 { "gm_1" } else { "yt_2" };
            bus.publish(
                Some(mid.to_string()),
                DaemonEventPayload::MeetingStatus {
                    status: MeetingStatus::InCall,
                    in_call: true,
                    lobby_waiting: false,
                    participants: vec![],
                },
            );
        }

        // Подписчик получил все 5 событий с монотонным seq.
        for expected_seq in 1..=5u64 {
            let ev = rx.recv().await.expect("event");
            assert_eq!(ev.seq, expected_seq);
        }
        assert_eq!(bus.latest_seq(), 5);

        // Глобальный ring-buffer хранит последние 3 (seq 3, 4, 5).
        let global = bus.replay_since(0, None);
        assert_eq!(global.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![3, 4, 5]);

        // Replay после seq 3 отдаёт 4 и 5.
        let after_3 = bus.replay_since(3, None);
        assert_eq!(after_3.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![4, 5]);

        // Per-meeting ring для gm_1 (cap=2) хранит seq 3 и 5.
        let gm1 = bus.replay_since(0, Some("gm_1"));
        assert_eq!(gm1.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![3, 5]);
    }

    #[test]
    fn audio_levels_are_not_stored_in_replay_buffer() {
        let bus = EventBus::with_defaults();
        bus.publish(
            Some("gm_1".to_string()),
            DaemonEventPayload::AudioLevels { levels: vec![] },
        );
        bus.publish(
            Some("gm_1".to_string()),
            DaemonEventPayload::DialogueState {
                state: DialogueState::Listening,
                speech_end_to_first_audio_ms: None,
                barge_in_stop_latency_ms: None,
            },
        );
        let replayed = bus.replay_since(0, Some("gm_1"));
        assert_eq!(replayed.len(), 1);
        assert_eq!(replayed[0].seq, 2);
    }
}
