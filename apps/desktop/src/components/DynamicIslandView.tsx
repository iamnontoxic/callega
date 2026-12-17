import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  Mic,
  Square,
  X,
} from 'lucide-react';
import { CallegaEventStream, callegaClient } from '../api/client';
import type {
  BotFarmStatus,
  BotProfileItem,
  ConnectionMode,
  DaemonEvent,
  DictationPhase,
  DictationStateEvent,
  IslandMode,
  IslandState,
  Utterance,
} from '../api/types';
import {
  copyTextUniversal,
  dictationCancel,
  dictationGet,
  dictationStart,
  dictationStop,
  islandFocusMain,
  islandGetState,
  islandSetExcludeCapture,
  islandSetMode,
  listenDictationState,
  listenIslandState,
} from '../api/tauriBridge';
import { platformDisplayName } from '../utils/urlValidation';
import type { BotAvatarPhase } from '../utils/botAvatar';
import { BotAvatar } from './BotAvatar';

function formatDuration(startedAtIso?: string | null, nowMs: number = Date.now()): string {
  if (!startedAtIso) return '00:00';
  const start = Date.parse(startedAtIso);
  if (Number.isNaN(start)) return '00:00';
  const totalSec = Math.max(0, Math.floor((nowMs - start) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatElapsedMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatBotCountLabel(count: number): string {
  if (count === 0) return 'Callega';
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} бот`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} бота`;
  return `${count} ботов`;
}

function botStatusToPhase(status: BotFarmStatus['status'], audioLevel = 0): BotAvatarPhase {
  switch (status) {
    case 'in_call':
      return audioLevel > 0.14 ? 'speaking' : 'listening';
    case 'joining':
    case 'lobby':
      return 'thinking';
    case 'error':
      return 'error';
    default:
      return 'idle';
  }
}

const FFT_WEIGHTS = [0.46, 0.8, 1.0, 0.64, 0.92, 0.56, 0.74];

interface AudioLevelEntry {
  level: number;
  updatedAt: number;
}

export function DynamicIslandView() {
  const [islandState, setIslandState] = useState<IslandState>({
    visible: true,
    mode: 'collapsed',
    exclude_from_capture: false,
    capture_exclusion_supported: true,
  });
  const [localMode, setLocalMode] = useState<IslandMode>('collapsed');
  const [bots, setBots] = useState<BotFarmStatus[]>([]);
  const [profiles, setProfiles] = useState<BotProfileItem[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [latestUtteranceByMeeting, setLatestUtteranceByMeeting] = useState<
    Record<string, Utterance>
  >({});
  const [audioLevelByMeeting, setAudioLevelByMeeting] = useState<Record<string, AudioLevelEntry>>(
    {},
  );
  const [wsState, setWsState] = useState<ConnectionMode>('connecting');

  const [dictationPhase, setDictationPhase] = useState<DictationPhase>('idle');
  const [dictationElapsedMs, setDictationElapsedMs] = useState<number>(0);
  const [dictationLevel, setDictationLevel] = useState<number>(0.4);
  const [dictationSessionId, setDictationSessionId] = useState<string | null>(null);
  const [dictationAutoPaste, setDictationAutoPaste] = useState<boolean>(false);

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [copied, setCopied] = useState(false);
  const [busyLeave, setBusyLeave] = useState(false);
  const [confirmLeaveBotId, setConfirmLeaveBotId] = useState<string | null>(null);

  const selectedBotIdRef = useRef<string | null>(null);
  const dictationSeqRef = useRef<number>(0);
  const dictationSessionRef = useRef<string | null>(null);
  const isDictatingRef = useRef<boolean>(false);
  const wasDictatingRef = useRef<boolean>(false);
  const localModeRef = useRef<IslandMode>('collapsed');
  const preDictationModeRef = useRef<IslandMode>('collapsed');
  const streamRef = useRef<CallegaEventStream | null>(null);

  const hoverExpandTimerRef = useRef<number | null>(null);
  const hoverCollapseTimerRef = useRef<number | null>(null);
  const confirmLeaveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    selectedBotIdRef.current = selectedBotId;
  }, [selectedBotId]);

  useEffect(() => {
    localModeRef.current = localMode;
  }, [localMode]);

  // Sync theme changes from main window
  useEffect(() => {
    const syncTheme = () => {
      let saved: string | null = null;
      try {
        saved = localStorage.getItem('callega_theme');
      } catch {
        saved = null;
      }
      document.documentElement.setAttribute('data-theme', saved === 'light' ? 'light' : 'dark');
    };
    syncTheme();
    window.addEventListener('storage', syncTheme);
    return () => window.removeEventListener('storage', syncTheme);
  }, []);

  // Live 1s clock for call timers + decay stale audio levels
  useEffect(() => {
    const id = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      setAudioLevelByMeeting((prev) => {
        let changed = false;
        const next: Record<string, AudioLevelEntry> = {};
        for (const [mid, entry] of Object.entries(prev)) {
          if (now - entry.updatedAt > 1400) {
            if (entry.level > 0) changed = true;
          } else {
            next[mid] = entry;
          }
        }
        return changed ? next : prev;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  const clearConfirmLeave = useCallback(() => {
    if (confirmLeaveTimerRef.current !== null) {
      window.clearTimeout(confirmLeaveTimerRef.current);
      confirmLeaveTimerRef.current = null;
    }
    setConfirmLeaveBotId(null);
  }, []);

  useEffect(() => clearConfirmLeave, [clearConfirmLeave]);

  const applyDictationEvent = useCallback((ev: DictationStateEvent) => {
    if (ev.sessionId && dictationSessionRef.current && ev.sessionId !== dictationSessionRef.current) {
      if (ev.seq <= dictationSeqRef.current && ev.state !== 'starting' && ev.state !== 'recording') {
        return;
      }
    } else if (ev.seq < dictationSeqRef.current) {
      return;
    }
    dictationSeqRef.current = ev.seq;
    if (ev.sessionId !== undefined) {
      dictationSessionRef.current = ev.sessionId ?? null;
    }
    setDictationPhase(ev.state);
    setDictationElapsedMs(ev.elapsedMs ?? 0);
    setDictationSessionId(ev.sessionId ?? null);
    if (typeof ev.level === 'number') {
      setDictationLevel(Math.max(0.08, Math.min(1, ev.level)));
    }
    if (ev.state === 'starting') {
      void dictationGet().then((snap) => {
        if (snap) {
          setDictationAutoPaste(Boolean(snap.autoPaste));
        }
      });
    }
  }, []);

  // Initial Tauri island state + dictation listener
  useEffect(() => {
    let active = true;
    let unlistenIsland: (() => void) | null = null;
    let unlistenDictation: (() => void) | null = null;

    void islandGetState().then((st) => {
      if (!active) return;
      setIslandState(st);
      if (!isDictatingRef.current) {
        setLocalMode(st.mode);
      }
    });

    void listenIslandState((st) => {
      if (!active) return;
      setIslandState(st);
      if (!isDictatingRef.current) {
        setLocalMode(st.mode);
      }
    }).then((fn) => {
      if (active) unlistenIsland = fn;
      else fn();
    });

    void dictationGet().then((snap) => {
      if (!active || !snap) return;
      dictationSeqRef.current = snap.seq;
      dictationSessionRef.current = snap.sessionId ?? null;
      setDictationPhase(snap.state);
      setDictationElapsedMs(snap.elapsedMs ?? 0);
      setDictationSessionId(snap.sessionId ?? null);
      setDictationAutoPaste(Boolean(snap.autoPaste));
      if (typeof snap.level === 'number') {
        setDictationLevel(Math.max(0.08, Math.min(1, snap.level)));
      }
    });

    void listenDictationState((ev) => {
      if (!active) return;
      applyDictationEvent(ev);
    }).then((fn) => {
      if (active) unlistenDictation = fn;
      else fn();
    });

    return () => {
      active = false;
      unlistenIsland?.();
      unlistenDictation?.();
    };
  }, [applyDictationEvent]);

  const fetchLatestUtterance = useCallback(async (meetingId: string) => {
    const tr = await callegaClient.getTranscript(meetingId, { limit: 1 }).catch(() => null);
    if (tr && tr.utterances.length > 0) {
      const last = tr.utterances[tr.utterances.length - 1];
      setLatestUtteranceByMeeting((prev) => ({ ...prev, [meetingId]: last }));
    }
  }, []);

  // Poll daemon for active bots + selected bot's latest transcript
  const refreshFarm = useCallback(async () => {
    try {
      const [farmRes, botsRes, healthRes] = await Promise.all([
        callegaClient.getFarmStatus(),
        callegaClient.listBots().catch(() => null),
        callegaClient.getHealth().catch(() => null),
      ]);
      if (healthRes?.daemon_epoch) {
        streamRef.current?.noteDaemonEpoch(healthRes.daemon_epoch);
      }
      const activeBots = farmRes.bots.filter(
        (b) => b.status === 'in_call' || b.status === 'joining' || b.status === 'lobby',
      );
      setBots(activeBots);
      if (botsRes) setProfiles(botsRes.bots);
      if (activeBots.length > 0) {
        const currentSel = selectedBotIdRef.current;
        const resolvedId =
          currentSel && activeBots.some((b) => b.id === currentSel)
            ? currentSel
            : activeBots[0].id;
        selectedBotIdRef.current = resolvedId;
        setSelectedBotId(resolvedId);
        await fetchLatestUtterance(resolvedId);
      } else {
        selectedBotIdRef.current = null;
        setSelectedBotId(null);
      }
    } catch {
      // Daemon offline: stay calm and keep current state
    }
  }, [fetchLatestUtterance]);

  // Subscribe to WS events with onResyncNeeded + audio_levels
  useEffect(() => {
    void refreshFarm();

    const stream = new CallegaEventStream(callegaClient.baseUrl, {
      onStateChange: (nextState) => {
        setWsState(nextState);
        if (nextState === 'connected') {
          void refreshFarm();
        }
      },
      onResyncNeeded: () => {
        void refreshFarm();
      },
      onEvent: (ev: DaemonEvent) => {
        if (ev.payload.type === 'transcript_utterance' && ev.meeting_id) {
          const u = ev.payload.utterance;
          const mid = ev.meeting_id;
          setLatestUtteranceByMeeting((prev) => ({ ...prev, [mid]: u }));
        } else if (ev.payload.type === 'meeting_status') {
          void refreshFarm();
        } else if (ev.payload.type === 'audio_levels' && ev.meeting_id) {
          const mid = ev.meeting_id;
          let peak = 0;
          for (const lvl of ev.payload.levels) {
            const v = lvl.speaking ? Math.max(lvl.rms, 0.25) : lvl.rms;
            if (v > peak) peak = v;
          }
          const clamped = Math.max(0, Math.min(1, peak));
          setAudioLevelByMeeting((prev) => ({
            ...prev,
            [mid]: { level: clamped, updatedAt: Date.now() },
          }));
        }
      },
    });
    streamRef.current = stream;
    stream.start();

    return () => {
      stream.stop();
      streamRef.current = null;
    };
  }, [refreshFarm]);

  // Fallback REST polling: 15s when WS is connected, 5s when offline/connecting
  useEffect(() => {
    const intervalMs = wsState === 'connected' ? 15_000 : 5_000;
    const timer = window.setInterval(() => void refreshFarm(), intervalMs);
    return () => window.clearInterval(timer);
  }, [wsState, refreshFarm]);

  const isDictating =
    dictationPhase === 'starting' ||
    dictationPhase === 'recording' ||
    dictationPhase === 'transcribing' ||
    dictationPhase === 'copying';

  useEffect(() => {
    isDictatingRef.current = isDictating;
  }, [isDictating]);

  const clearHoverTimers = useCallback(() => {
    if (hoverExpandTimerRef.current !== null) {
      window.clearTimeout(hoverExpandTimerRef.current);
      hoverExpandTimerRef.current = null;
    }
    if (hoverCollapseTimerRef.current !== null) {
      window.clearTimeout(hoverCollapseTimerRef.current);
      hoverCollapseTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearHoverTimers, [clearHoverTimers]);

  // Sync Tauri window size when entering/leaving dictating mode (FE-015)
  useEffect(() => {
    const wasDictating = wasDictatingRef.current;
    wasDictatingRef.current = isDictating;
    if (isDictating === wasDictating) return;

    if (isDictating) {
      clearHoverTimers();
      const prevMode = localModeRef.current;
      preDictationModeRef.current = prevMode === 'dictating' ? 'collapsed' : prevMode;
      void islandSetMode('dictating').then((st) => {
        if (st) setIslandState(st);
      });
    } else {
      const restoreMode: IslandMode =
        preDictationModeRef.current === 'expanded' ? 'expanded' : 'collapsed';
      setLocalMode(restoreMode);
      void islandSetMode(restoreMode).then((st) => {
        if (st) {
          setIslandState(st);
          setLocalMode(st.mode);
        }
      });
    }
  }, [isDictating, clearHoverTimers]);

  const effectiveMode: IslandMode = isDictating ? 'dictating' : localMode;

  const setMode = useCallback((mode: IslandMode) => {
    setLocalMode(mode);
    void islandSetMode(mode).then((st) => {
      if (st) {
        setIslandState(st);
        if (!isDictatingRef.current) {
          setLocalMode(st.mode);
        }
      }
    });
  }, []);

  const handleMouseEnter = () => {
    if (isDictating) return;
    if (hoverCollapseTimerRef.current !== null) {
      window.clearTimeout(hoverCollapseTimerRef.current);
      hoverCollapseTimerRef.current = null;
    }
    if (effectiveMode === 'collapsed') {
      hoverExpandTimerRef.current = window.setTimeout(() => {
        setMode('expanded');
      }, 180);
    }
  };

  const handleMouseLeave = () => {
    if (isDictating) return;
    if (hoverExpandTimerRef.current !== null) {
      window.clearTimeout(hoverExpandTimerRef.current);
      hoverExpandTimerRef.current = null;
    }
    if (effectiveMode === 'expanded') {
      hoverCollapseTimerRef.current = window.setTimeout(() => {
        clearConfirmLeave();
        setMode('collapsed');
      }, 360);
    }
  };

  const profileNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of profiles) {
      map.set(item.profile.id, item.profile.display_name || item.profile.name);
    }
    return map;
  }, [profiles]);

  const selectedBot = useMemo(
    () => bots.find((b) => b.id === selectedBotId) ?? bots[0] ?? null,
    [bots, selectedBotId],
  );

  const latestUtterance = selectedBot ? (latestUtteranceByMeeting[selectedBot.id] ?? null) : null;

  const handleSelectBotChip = (botId: string) => {
    selectedBotIdRef.current = botId;
    setSelectedBotId(botId);
    clearConfirmLeave();
    void fetchLatestUtterance(botId);
  };

  const handleToggleDictate = async () => {
    try {
      if (isDictating) {
        await dictationStop(dictationSessionId);
      } else {
        await dictationStart();
      }
    } catch {
      // ignore if dictation backend unavailable
    }
  };

  const handleCancelDictate = async () => {
    try {
      await dictationCancel(dictationSessionId);
    } catch {
      // ignore if dictation backend unavailable
    }
  };

  const handleCopyLatest = async () => {
    const text = latestUtterance
      ? `${latestUtterance.speaker}: ${latestUtterance.text}`
      : selectedBot?.url || '';
    if (!text) return;
    const ok = await copyTextUniversal(text);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    }
  };

  const handleToggleCaptureHide = async () => {
    const next = !islandState.exclude_from_capture;
    setIslandState((prev) => ({ ...prev, exclude_from_capture: next }));
    const updated = await islandSetExcludeCapture(next);
    if (updated) setIslandState(updated);
  };

  const handleRequestLeave = () => {
    if (!selectedBot || busyLeave) return;
    clearConfirmLeave();
    setConfirmLeaveBotId(selectedBot.id);
    confirmLeaveTimerRef.current = window.setTimeout(() => {
      setConfirmLeaveBotId(null);
      confirmLeaveTimerRef.current = null;
    }, 3000);
  };

  const handleConfirmLeaveCall = async () => {
    if (!selectedBot || busyLeave) return;
    clearConfirmLeave();
    setBusyLeave(true);
    try {
      await callegaClient.leaveMeeting(selectedBot.id, 'island_stop');
      await refreshFarm();
    } catch {
      // ignore
    } finally {
      setBusyLeave(false);
    }
  };

  const primaryStart = selectedBot?.started_at ?? bots[0]?.started_at ?? null;
  const hasLiveBot = bots.some((b) => b.status === 'in_call');
  const hasPendingBot = !hasLiveBot && bots.length > 0;
  const extraBotsCount = Math.max(0, bots.length - 3);
  const isConfirmingLeave = Boolean(selectedBot && confirmLeaveBotId === selectedBot.id);

  const dictationLabel =
    dictationPhase === 'transcribing'
      ? 'Распознаю…'
      : dictationPhase === 'copying'
        ? dictationAutoPaste
          ? 'Вставляю…'
          : 'Копирую…'
        : 'Диктовка';

  const canStopDictation = dictationPhase === 'recording' || dictationPhase === 'starting';

  return (
    <div
      className="island-root"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      {effectiveMode === 'dictating' ? (
        <div
          className="island-pill island-dictating gap-2 px-2.5"
          role="status"
          aria-live="polite"
          aria-label="Быстрая диктовка"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="island-dot island-dot-danger island-dot-pulse" aria-hidden="true" />
            <span
              className="truncate text-[11.5px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {dictationLabel}
            </span>
          </div>

          <div className="island-fft shrink-0" aria-hidden="true">
            {FFT_WEIGHTS.map((weight, idx) => {
              const level = dictationPhase === 'recording' ? Math.max(0.25, dictationLevel) : 0.35;
              const h = Math.round(4 + weight * level * 12);
              return (
                <span
                  key={idx}
                  style={{
                    height: `${h}px`,
                    animationDelay: `${idx * 70}ms`,
                  }}
                />
              );
            })}
          </div>

          <span
            className="font-mono-tabular shrink-0 text-[10.5px]"
            style={{ color: 'var(--text-secondary)' }}
          >
            {formatElapsedMs(dictationElapsedMs)}
          </span>

          <div className="flex shrink-0 items-center gap-1">
            {canStopDictation && (
              <button
                type="button"
                onClick={() => void handleToggleDictate()}
                className="island-ic-btn primary h-6 w-6 rounded-full"
                title="Завершить и распознать"
                aria-label="Остановить диктовку"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleCancelDictate()}
              className="island-ic-btn h-6 w-6 rounded-full"
              title="Отменить диктовку"
              aria-label="Отменить диктовку"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </div>
      ) : effectiveMode === 'expanded' ? (
        <div className="island-expanded" role="region" aria-label="Callega Dynamic Island">
          <div className="island-exp-head">
            <div className="island-exp-bots">
              {bots.length === 0 ? (
                <div className="island-bot-chip">
                  <BotAvatar botId="callega-idle" name="Callega" size={16} phase="idle" />
                  <span>Нет активных встреч</span>
                </div>
              ) : (
                <>
                  {bots.slice(0, 3).map((bot) => {
                    const active = selectedBot?.id === bot.id;
                    const platformLabel = platformDisplayName(bot.platform);
                    const botName = profileNameById.get(bot.bot_profile_id)?.trim() || '';
                    const chipLabel = botName || platformLabel;
                    const chipTitle =
                      botName && botName !== platformLabel
                        ? `${botName} · ${platformLabel}`
                        : platformLabel;
                    const level = audioLevelByMeeting[bot.id]?.level ?? 0;
                    return (
                      <button
                        key={bot.id}
                        type="button"
                        onClick={() => handleSelectBotChip(bot.id)}
                        className="island-bot-chip"
                        data-active={active ? 'true' : 'false'}
                        aria-pressed={active}
                        title={chipTitle}
                        aria-label={chipTitle}
                      >
                        <BotAvatar
                          botId={bot.bot_profile_id}
                          name={chipLabel}
                          size={16}
                          phase={botStatusToPhase(bot.status, level)}
                          audioLevel={level}
                        />
                        <span className="max-w-[92px] truncate">{chipLabel}</span>
                      </button>
                    );
                  })}
                  {extraBotsCount > 0 && (
                    <span
                      className="font-mono-tabular shrink-0 rounded-full px-1.5 py-0.5 text-[10.5px] font-medium"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        color: 'var(--text-secondary)',
                        boxShadow: 'var(--ring-subtle)',
                      }}
                      title={`Ещё ${extraBotsCount} активных встреч`}
                    >
                      +{extraBotsCount}
                    </span>
                  )}
                </>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {primaryStart && (
                <span
                  className="font-mono-tabular text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {formatDuration(primaryStart, nowMs)}
                </span>
              )}
              <button
                type="button"
                onClick={() => {
                  clearConfirmLeave();
                  setMode('collapsed');
                }}
                className="island-ic-btn h-8 w-8"
                title="Свернуть"
                aria-label="Свернуть остров"
              >
                <ChevronUp className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="island-exp-quote">
            {latestUtterance ? (
              <>
                <strong style={{ color: 'var(--text-primary)' }}>
                  {latestUtterance.speaker}:
                </strong>{' '}
                <span>{latestUtterance.text}</span>
              </>
            ) : selectedBot ? (
              <span>Ожидаем реплики в {platformDisplayName(selectedBot.platform)}…</span>
            ) : (
              <span>Готов к диктовке и подключению к созвону</span>
            )}
          </div>

          <div className="island-exp-actions">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleToggleDictate()}
                className="island-ic-btn primary h-8 w-8"
                title="Быстрая диктовка"
                aria-label="Быстрая диктовка"
              >
                <Mic className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void handleCopyLatest()}
                disabled={!latestUtterance && !selectedBot}
                className="island-ic-btn h-8 w-8"
                title="Копировать последнюю реплику"
                aria-label="Копировать последнюю реплику"
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5" style={{ color: 'var(--status-live-dot)' }} />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </button>
              <button
                type="button"
                onClick={() => void islandFocusMain()}
                className="island-ic-btn h-8 w-8"
                title="Открыть окно Callega"
                aria-label="Открыть окно Callega"
              >
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void handleToggleCaptureHide()}
                className="island-ic-btn h-8 w-8"
                data-active={islandState.exclude_from_capture ? 'true' : 'false'}
                title={
                  islandState.exclude_from_capture
                    ? 'Скрыт от шаринга экрана (нажмите, чтобы показать)'
                    : 'Скрыть от шаринга экрана'
                }
                aria-label="Скрыть от шаринга экрана"
                aria-pressed={islandState.exclude_from_capture}
              >
                {islandState.exclude_from_capture ? (
                  <EyeOff className="h-3.5 w-3.5" />
                ) : (
                  <Eye className="h-3.5 w-3.5" />
                )}
              </button>
            </div>

            {selectedBot &&
              (isConfirmingLeave ? (
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void handleConfirmLeaveCall()}
                    disabled={busyLeave}
                    className="btn-danger h-8 px-2.5 text-[11px]"
                  >
                    {busyLeave ? 'Выход…' : 'Выйти?'}
                  </button>
                  <button
                    type="button"
                    onClick={clearConfirmLeave}
                    disabled={busyLeave}
                    className="btn-ghost h-8 px-2 text-[11px]"
                  >
                    Отмена
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={handleRequestLeave}
                  disabled={busyLeave}
                  className="island-ic-btn danger h-8 w-8"
                  title="Вывести бота из встречи"
                  aria-label="Вывести бота из встречи"
                >
                  <Square className="h-3 w-3 fill-current" />
                </button>
              ))}
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setMode('expanded')}
          className="island-pill island-collapsed"
          aria-label="Раскрыть Callega Dynamic Island"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="island-mini-stack shrink-0">
              {bots.length > 0 ? (
                bots.slice(0, 3).map((bot) => {
                  const level = audioLevelByMeeting[bot.id]?.level ?? 0;
                  return (
                    <span key={bot.id} className="island-mini-av">
                      <BotAvatar
                        botId={bot.bot_profile_id}
                        name={profileNameById.get(bot.bot_profile_id) || bot.bot_profile_id}
                        size={14}
                        phase={botStatusToPhase(bot.status, level)}
                        audioLevel={level}
                      />
                    </span>
                  );
                })
              ) : (
                <span className="island-mini-av">
                  <BotAvatar botId="callega-default" name="Callega" size={14} phase="idle" />
                </span>
              )}
            </div>
            <span
              className="min-w-0 max-w-[110px] truncate text-[12px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {bots.length === 1
                ? profileNameById.get(bots[0].bot_profile_id) ||
                  platformDisplayName(bots[0].platform)
                : formatBotCountLabel(bots.length)}
            </span>
          </div>
          <div
            className="font-mono-tabular flex shrink-0 items-center gap-1.5 text-[11.5px]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span
              className={`island-dot ${
                hasLiveBot
                  ? 'island-dot-live'
                  : hasPendingBot
                    ? 'island-dot-warn'
                    : 'island-dot-muted'
              }`}
            />
            <span>{primaryStart ? formatDuration(primaryStart, nowMs) : 'Готов'}</span>
          </div>
        </button>
      )}
    </div>
  );
}
