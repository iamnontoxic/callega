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
} from 'lucide-react';
import { CallegaEventStream, callegaClient } from '../api/client';
import type {
  BotFarmStatus,
  BotProfileItem,
  DaemonEvent,
  DictationPhase,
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

function botStatusToPhase(status: BotFarmStatus['status']): BotAvatarPhase {
  switch (status) {
    case 'in_call':
      return 'listening';
    case 'joining':
    case 'lobby':
      return 'thinking';
    case 'error':
      return 'error';
    default:
      return 'idle';
  }
}

const FFT_WEIGHTS = [0.42, 0.72, 0.96, 0.58, 1.0, 0.82, 0.5, 0.88, 0.64, 0.44];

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
  const [dictationPhase, setDictationPhase] = useState<DictationPhase>('idle');
  const [dictationElapsedMs, setDictationElapsedMs] = useState<number>(0);
  const [dictationLevel, setDictationLevel] = useState<number>(0.4);
  const [dictationSessionId, setDictationSessionId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [copied, setCopied] = useState(false);
  const [busyLeave, setBusyLeave] = useState(false);

  const hoverExpandTimerRef = useRef<number | null>(null);
  const hoverCollapseTimerRef = useRef<number | null>(null);

  // Sync theme changes from main window
  useEffect(() => {
    const syncTheme = () => {
      const saved = localStorage.getItem('callega_theme');
      document.documentElement.setAttribute('data-theme', saved === 'light' ? 'light' : 'dark');
    };
    syncTheme();
    window.addEventListener('storage', syncTheme);
    return () => window.removeEventListener('storage', syncTheme);
  }, []);

  // Live 1s clock for call timers
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  // Initial Tauri island state + listener
  useEffect(() => {
    let active = true;
    let unlistenIsland: (() => void) | null = null;
    let unlistenDictation: (() => void) | null = null;

    void islandGetState().then((st) => {
      if (!active) return;
      setIslandState(st);
      setLocalMode(st.mode);
    });

    void listenIslandState((st) => {
      if (!active) return;
      setIslandState(st);
      setLocalMode(st.mode);
    }).then((fn) => {
      if (active) unlistenIsland = fn;
      else fn();
    });

    void dictationGet().then((snap) => {
      if (!active || !snap) return;
      setDictationPhase(snap.state);
      setDictationElapsedMs(snap.elapsedMs ?? 0);
      setDictationSessionId(snap.sessionId ?? null);
      if (typeof snap.level === 'number') setDictationLevel(snap.level);
    });

    void listenDictationState((ev) => {
      if (!active) return;
      setDictationPhase(ev.state);
      setDictationElapsedMs(ev.elapsedMs ?? 0);
      setDictationSessionId(ev.sessionId ?? null);
      if (typeof ev.level === 'number') {
        setDictationLevel(Math.max(0.08, Math.min(1, ev.level)));
      }
    }).then((fn) => {
      if (active) unlistenDictation = fn;
      else fn();
    });

    return () => {
      active = false;
      unlistenIsland?.();
      unlistenDictation?.();
    };
  }, []);

  // Poll daemon for active bots + latest transcript & subscribe to WS events
  const refreshFarm = useCallback(async () => {
    try {
      const [farmRes, botsRes] = await Promise.all([
        callegaClient.getFarmStatus(),
        callegaClient.listBots().catch(() => null),
      ]);
      const activeBots = farmRes.bots.filter(
        (b) => b.status === 'in_call' || b.status === 'joining' || b.status === 'lobby',
      );
      setBots(activeBots);
      if (botsRes) setProfiles(botsRes.bots);
      if (activeBots.length > 0) {
        setSelectedBotId((prev) =>
          prev && activeBots.some((b) => b.id === prev) ? prev : activeBots[0].id,
        );
        const target = activeBots[0];
        const tr = await callegaClient.getTranscript(target.id, { limit: 1 }).catch(() => null);
        if (tr && tr.utterances.length > 0) {
          const last = tr.utterances[tr.utterances.length - 1];
          setLatestUtteranceByMeeting((prev) => ({ ...prev, [target.id]: last }));
        }
      }
    } catch {
      // Daemon offline: stay calm and keep current state
    }
  }, []);

  useEffect(() => {
    void refreshFarm();
    const timer = window.setInterval(() => void refreshFarm(), 4000);

    const stream = new CallegaEventStream(callegaClient.baseUrl, {
      onStateChange: () => {},
      onEvent: (ev: DaemonEvent) => {
        if (ev.payload.type === 'transcript_utterance' && ev.meeting_id) {
          const u = ev.payload.utterance;
          const mid = ev.meeting_id;
          setLatestUtteranceByMeeting((prev) => ({ ...prev, [mid]: u }));
        } else if (ev.payload.type === 'meeting_status') {
          void refreshFarm();
        }
      },
    });
    stream.start();

    return () => {
      window.clearInterval(timer);
      stream.stop();
    };
  }, [refreshFarm]);

  const isDictating =
    dictationPhase === 'starting' ||
    dictationPhase === 'recording' ||
    dictationPhase === 'transcribing' ||
    dictationPhase === 'copying';

  const effectiveMode: IslandMode = isDictating ? 'dictating' : localMode;

  const setMode = useCallback((mode: IslandMode) => {
    setLocalMode(mode);
    void islandSetMode(mode).then((st) => {
      if (st) {
        setIslandState(st);
        setLocalMode(st.mode);
      }
    });
  }, []);

  const clearHoverTimers = () => {
    if (hoverExpandTimerRef.current !== null) {
      window.clearTimeout(hoverExpandTimerRef.current);
      hoverExpandTimerRef.current = null;
    }
    if (hoverCollapseTimerRef.current !== null) {
      window.clearTimeout(hoverCollapseTimerRef.current);
      hoverCollapseTimerRef.current = null;
    }
  };

  useEffect(() => clearHoverTimers, []);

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

  const handleLeaveCall = async () => {
    if (!selectedBot || busyLeave) return;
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

  return (
    <div
      className="island-root"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      {effectiveMode === 'dictating' ? (
        <div
          className="island-pill island-dictating"
          role="status"
          aria-live="polite"
          onClick={() => void handleToggleDictate()}
          onContextMenu={(e) => {
            e.preventDefault();
            void dictationCancel(dictationSessionId);
          }}
          title="Клик — завершить диктовку, ПКМ — отмена"
        >
          <div className="flex items-center gap-2">
            <span className="island-dot island-dot-danger island-dot-pulse" />
            <span className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
              {dictationPhase === 'transcribing'
                ? 'Распознаю…'
                : dictationPhase === 'copying'
                  ? 'Вставляю…'
                  : 'Диктовка'}
            </span>
          </div>
          <div className="island-fft" aria-hidden="true">
            {FFT_WEIGHTS.map((weight, idx) => {
              const level = dictationPhase === 'recording' ? Math.max(0.25, dictationLevel) : 0.35;
              const h = Math.round(4 + weight * level * 14);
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
            className="font-mono-tabular text-[11px]"
            style={{ color: 'var(--text-secondary)' }}
          >
            {formatElapsedMs(dictationElapsedMs)}
          </span>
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
                bots.slice(0, 3).map((bot) => {
                  const active = selectedBot?.id === bot.id;
                  const label =
                    profileNameById.get(bot.bot_profile_id) || platformDisplayName(bot.platform);
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      onClick={() => setSelectedBotId(bot.id)}
                      className="island-bot-chip"
                      data-active={active ? 'true' : 'false'}
                      title={`${label} · ${platformDisplayName(bot.platform)}`}
                    >
                      <BotAvatar
                        botId={bot.bot_profile_id}
                        name={label}
                        size={16}
                        phase={botStatusToPhase(bot.status)}
                      />
                      <span className="max-w-[104px] truncate">
                        {platformDisplayName(bot.platform)}
                      </span>
                    </button>
                  );
                })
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
                onClick={() => setMode('collapsed')}
                className="island-ic-btn h-6 w-6"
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
                className="island-ic-btn primary"
                title="Быстрая диктовка"
                aria-label="Быстрая диктовка"
              >
                <Mic className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void handleCopyLatest()}
                disabled={!latestUtterance && !selectedBot}
                className="island-ic-btn"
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
                className="island-ic-btn"
                title="Открыть окно Callega"
                aria-label="Открыть окно Callega"
              >
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void handleToggleCaptureHide()}
                className="island-ic-btn"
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

            {selectedBot && (
              <button
                type="button"
                onClick={() => void handleLeaveCall()}
                disabled={busyLeave}
                className="island-ic-btn danger"
                title="Вывести бота из встречи"
                aria-label="Вывести бота из встречи"
              >
                <Square className="h-3 w-3 fill-current" />
              </button>
            )}
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setMode('expanded')}
          className="island-pill island-collapsed"
          aria-label="Раскрыть Callega Dynamic Island"
        >
          <div className="flex items-center gap-2">
            <div className="island-mini-stack">
              {bots.length > 0 ? (
                bots.slice(0, 3).map((bot) => (
                  <span key={bot.id} className="island-mini-av">
                    <BotAvatar
                      botId={bot.bot_profile_id}
                      name={profileNameById.get(bot.bot_profile_id) || bot.bot_profile_id}
                      size={14}
                      phase={botStatusToPhase(bot.status)}
                    />
                  </span>
                ))
              ) : (
                <span className="island-mini-av">
                  <BotAvatar botId="callega-default" name="Callega" size={14} phase="idle" />
                </span>
              )}
            </div>
            <span className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
              {bots.length === 1
                ? profileNameById.get(bots[0].bot_profile_id) ||
                  platformDisplayName(bots[0].platform)
                : formatBotCountLabel(bots.length)}
            </span>
          </div>
          <div
            className="font-mono-tabular flex items-center gap-1.5 text-[11.5px]"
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
