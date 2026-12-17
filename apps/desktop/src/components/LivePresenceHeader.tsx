import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ArrowLeft,
  Columns2,
  FileText,
  MessageSquareText,
  Monitor,
  OctagonX,
  PhoneOff,
  Search,
  Settings,
} from 'lucide-react';
import type {
  BotFarmStatus,
  DialogueState,
  MeetingStatus,
  MeetingVoiceSnapshot,
  SpeakerLevel,
  Utterance,
} from '../api/types';
import type { BotAvatarPhase } from '../utils/botAvatar';
import { platformDisplayName } from '../utils/urlValidation';
import { BotAvatar } from './BotAvatar';

export type DetailWorkspaceLayout = 'split' | 'notes' | 'transcript' | 'screens';

export interface LivePresenceHeaderProps {
  meeting: BotFarmStatus;
  meetingTitle: string;
  botName: string;
  phase: BotAvatarPhase;
  dialogue: DialogueState;
  voiceSnapshot: MeetingVoiceSnapshot | null;
  speakerLevels: SpeakerLevel[];
  utterances: Utterance[];
  screensCount?: number;
  hasSummary?: boolean;
  workspaceLayout: DetailWorkspaceLayout;
  onChangeWorkspaceLayout: (layout: DetailWorkspaceLayout) => void;
  onBackHome: () => void;
  onInterruptSpeech: () => Promise<void>;
  onOpenCommandPalette: () => void;
  onOpenBotSettings?: () => void;
  onRequestLeave: () => Promise<void> | void;
  exportSlot?: ReactNode;
  isDesktop?: boolean;
}

function isActiveStatus(status: MeetingStatus): boolean {
  return status === 'in_call' || status === 'joining' || status === 'lobby' || status === 'leaving';
}

function formatElapsed(startedAt: string, endedAt: string | null | undefined, nowMs: number): string {
  const startMs = Date.parse(startedAt);
  if (Number.isNaN(startMs)) return '00:00';
  const endMs = endedAt ? Date.parse(endedAt) : nowMs;
  const sec = Math.max(0, Math.floor(((Number.isNaN(endMs) ? nowMs : endMs) - startMs) / 1000));
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const secs = sec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
}

interface StatusPresentation {
  label: string;
  dotColor: string;
  pulse?: boolean;
  tone: 'live' | 'warn' | 'danger' | 'neutral';
}

function resolveStatusPresentation(
  meeting: BotFarmStatus,
  dialogue: DialogueState,
  voiceSnapshot: MeetingVoiceSnapshot | null,
  recentBargeIn: boolean,
): StatusPresentation {
  if (meeting.status === 'error') {
    return { label: 'Ошибка подключения', dotColor: 'var(--status-danger-dot)', tone: 'danger' };
  }
  if (meeting.status === 'ended') {
    return { label: 'Запись завершена', dotColor: 'var(--text-muted)', tone: 'neutral' };
  }
  if (meeting.status === 'joining') {
    return { label: 'Подключается к встрече…', dotColor: 'var(--status-warn-dot)', pulse: true, tone: 'warn' };
  }
  if (meeting.status === 'lobby') {
    return { label: 'Ждёт допуска в лобби', dotColor: 'var(--status-warn-dot)', pulse: true, tone: 'warn' };
  }
  if (meeting.status === 'leaving') {
    return { label: 'Завершает участие…', dotColor: 'var(--text-muted)', tone: 'neutral' };
  }

  const stage = voiceSnapshot?.stage;
  const cfg = voiceSnapshot?.effective_voice.config;
  const emergencyMuted = voiceSnapshot?.emergency_muted ?? false;

  if (recentBargeIn || dialogue === 'barge_in' || stage === 'interrupted') {
    return { label: 'Уступил слово участнику', dotColor: 'var(--status-warn-dot)', tone: 'warn' };
  }
  if (dialogue === 'speaking' || stage === 'speaking') {
    return { label: 'Говорит в звонок', dotColor: 'var(--status-live-dot)', pulse: true, tone: 'live' };
  }
  if (dialogue === 'thinking' || stage === 'generating' || stage === 'waiting_floor' || stage === 'collecting') {
    return { label: 'Формулирует ответ…', dotColor: 'var(--status-warn-dot)', pulse: true, tone: 'warn' };
  }

  const liveVoiceOn = Boolean(cfg && cfg.output_enabled && cfg.activation !== 'off' && !emergencyMuted);
  if (liveVoiceOn) {
    if (cfg?.activation === 'wake_phrase') {
      const wake = cfg.wake_phrases?.[0]?.trim();
      return {
        label: wake ? `Слушает эфир · отклик «${wake}»` : 'Слушает эфир · отклик по имени',
        dotColor: 'var(--status-live-dot)',
        pulse: true,
        tone: 'live',
      };
    }
    return {
      label: 'Слушает эфир · свободный диалог',
      dotColor: 'var(--status-live-dot)',
      pulse: true,
      tone: 'live',
    };
  }

  return {
    label: 'Запись идёт',
    dotColor: 'var(--status-live-dot)',
    pulse: true,
    tone: 'neutral',
  };
}

export function LivePresenceHeader({
  meeting,
  meetingTitle,
  botName,
  phase,
  dialogue,
  voiceSnapshot,
  speakerLevels,
  utterances,
  screensCount = 0,
  hasSummary = false,
  workspaceLayout,
  onChangeWorkspaceLayout,
  onBackHome,
  onInterruptSpeech,
  onOpenCommandPalette,
  onOpenBotSettings,
  onRequestLeave,
  exportSlot,
  isDesktop = true,
}: LivePresenceHeaderProps) {
  const isActive = isActiveStatus(meeting.status);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [leaveBusy, setLeaveBusy] = useState(false);
  const [interruptBusy, setInterruptBusy] = useState(false);
  const [recentBargeIn, setRecentBargeIn] = useState(false);
  const confirmTimerRef = useRef<number | null>(null);
  const bargeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setConfirmLeave(false);
    setLeaveBusy(false);
  }, [meeting.id]);

  useEffect(() => {
    if (!isActive) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isActive]);

  useEffect(() => {
    if (dialogue === 'barge_in' || voiceSnapshot?.stage === 'interrupted') {
      setRecentBargeIn(true);
      if (bargeTimerRef.current !== null) window.clearTimeout(bargeTimerRef.current);
      bargeTimerRef.current = window.setTimeout(() => setRecentBargeIn(false), 2200);
    }
  }, [dialogue, voiceSnapshot?.stage]);

  useEffect(() => {
    if (!confirmLeave) return;
    if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
    confirmTimerRef.current = window.setTimeout(() => setConfirmLeave(false), 4000);
    return () => {
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
    };
  }, [confirmLeave]);

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
      if (bargeTimerRef.current !== null) window.clearTimeout(bargeTimerRef.current);
    };
  }, []);

  const isSpeakingNow =
    isActive && (dialogue === 'speaking' || voiceSnapshot?.stage === 'speaking');

  const botAudioLevel = useMemo(() => {
    if (!isActive) return 0;
    const maxRms = speakerLevels.reduce((acc, s) => Math.max(acc, s.rms || 0), 0);
    if (maxRms > 0) return Math.min(1, Math.max(0, maxRms));
    if (isSpeakingNow) return 0.72;
    return 0;
  }, [isActive, speakerLevels, isSpeakingNow]);

  const statusInfo = useMemo(
    () => resolveStatusPresentation(meeting, dialogue, voiceSnapshot, recentBargeIn),
    [meeting, dialogue, voiceSnapshot, recentBargeIn],
  );

  const timerText = useMemo(
    () => formatElapsed(meeting.started_at, meeting.ended_at, nowMs),
    [meeting.started_at, meeting.ended_at, nowMs],
  );

  // Speaker Activity Strip: prefer live RMS speakerLevels, fallback to recent utterance authors
  const activitySpeakers = useMemo(() => {
    const fromLevels = speakerLevels
      .filter((s) => s.speaker?.trim())
      .sort((a, b) => Number(b.speaking) - Number(a.speaking) || b.rms - a.rms)
      .slice(0, 4)
      .map((s) => ({
        speaker: s.speaker.trim(),
        speaking: s.speaking || s.rms > 0.12,
        rms: Math.min(1, Math.max(0, s.rms)),
      }));
    if (fromLevels.length > 0) return fromLevels;

    const recent = utterances.slice(-6).reverse();
    const seen = new Set<string>();
    const list: Array<{ speaker: string; speaking: boolean; rms: number }> = [];
    const latest = recent[0];
    const latestFresh =
      isActive &&
      latest?.created_at &&
      Date.now() - Date.parse(latest.created_at) <= 2500;

    for (const u of recent) {
      const name = u.speaker?.trim();
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      const active = Boolean(latestFresh && latest && u.speaker === latest.speaker);
      list.push({ speaker: name, speaking: active, rms: active ? 0.65 : 0.08 });
      if (list.length >= 3) break;
    }
    return list;
  }, [speakerLevels, utterances, isActive]);

  const handleInterrupt = async () => {
    if (interruptBusy) return;
    setInterruptBusy(true);
    try {
      await onInterruptSpeech();
    } finally {
      setInterruptBusy(false);
    }
  };

  const handleLeaveConfirm = async () => {
    if (leaveBusy) return;
    setLeaveBusy(true);
    setConfirmLeave(false);
    try {
      await onRequestLeave();
    } finally {
      setLeaveBusy(false);
    }
  };

  const layoutTabs: Array<{
    id: DetailWorkspaceLayout;
    label: string;
    shortLabel: string;
    count?: number | null;
    dot?: boolean;
    icon: typeof Columns2;
  }> = isDesktop
    ? [
        { id: 'split', label: 'Конспект + Эфир', shortLabel: 'Сплит', count: null, icon: Columns2 },
        { id: 'notes', label: 'Конспект', shortLabel: 'Конспект', count: null, dot: hasSummary, icon: FileText },
        {
          id: 'transcript',
          label: 'Расшифровка',
          shortLabel: 'Эфир',
          count: utterances.length,
          icon: MessageSquareText,
        },
        { id: 'screens', label: 'Слайды', shortLabel: 'Слайды', count: screensCount, icon: Monitor },
      ]
    : [
        { id: 'notes', label: 'Конспект', shortLabel: 'Конспект', count: null, dot: hasSummary, icon: FileText },
        {
          id: 'transcript',
          label: 'Расшифровка',
          shortLabel: 'Эфир',
          count: utterances.length,
          icon: MessageSquareText,
        },
        { id: 'screens', label: 'Слайды', shortLabel: 'Слайды', count: screensCount, icon: Monitor },
      ];

  const statusBadgeStyle =
    statusInfo.tone === 'live'
      ? {
          backgroundColor: 'var(--status-live-bg)',
          color: 'var(--status-live-text)',
          border: '1px solid var(--status-live-border)',
        }
      : statusInfo.tone === 'warn'
        ? {
            backgroundColor: 'var(--status-warn-bg)',
            color: 'var(--status-warn-text)',
            border: '1px solid var(--status-warn-border)',
          }
        : statusInfo.tone === 'danger'
          ? {
              backgroundColor: 'var(--status-danger-bg)',
              color: 'var(--status-danger-text)',
              border: '1px solid var(--status-danger-border)',
            }
          : {
              backgroundColor: 'var(--bg-surface)',
              color: 'var(--text-secondary)',
              border: '1px solid var(--border-subtle)',
            };

  return (
    <header
      className="sticky top-0 z-20 shrink-0"
      style={{ backgroundColor: 'var(--bg-panel)' }}
    >
      {/* Row 1: Identity, live presence orb, status, speaker activity & primary actions */}
      <div
        className="flex items-center justify-between gap-2 px-3 py-2.5 sm:px-6"
        style={{ boxShadow: '0 1px 0 var(--border-subtle)' }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <button
            type="button"
            onClick={onBackHome}
            className="btn-secondary inline-flex h-9 shrink-0 items-center gap-1.5 px-2.5 text-[12.5px]"
            aria-label="Вернуться на главную"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Главная</span>
          </button>

          <BotAvatar
            botId={meeting.bot_profile_id}
            name={botName}
            size={36}
            framed
            phase={phase}
            audioLevel={botAudioLevel}
            showStatusDot={isActive}
            title={`${botName} · ${statusInfo.label}`}
          />

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h1
                className="max-w-[260px] truncate text-[14px] font-semibold sm:max-w-[420px]"
                style={{ letterSpacing: '-0.015em', color: 'var(--text-primary)' }}
                title={meetingTitle}
              >
                {meetingTitle}
              </h1>
              <span
                className="inline-flex max-w-full items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium"
                style={statusBadgeStyle}
              >
                <span
                  className={`v2-dot shrink-0 ${statusInfo.pulse ? 'animate-pulse' : ''}`}
                  style={{ width: 6, height: 6, backgroundColor: statusInfo.dotColor }}
                  aria-hidden="true"
                />
                <span className="truncate">{statusInfo.label}</span>
                <span className="font-mono-tabular shrink-0 opacity-80">· {timerText}</span>
              </span>

              {isSpeakingNow && (
                <button
                  type="button"
                  disabled={interruptBusy}
                  onClick={() => void handleInterrupt()}
                  className="btn-danger inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium"
                >
                  <OctagonX className="h-3.5 w-3.5" />
                  {interruptBusy ? 'Останавливаем…' : 'Прервать'}
                </button>
              )}
            </div>

            <div
              className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px]"
              style={{ color: 'var(--text-muted)' }}
            >
              <span>{botName}</span>
              <span aria-hidden="true">·</span>
              <span>{platformDisplayName(meeting.platform)}</span>

              {/* Compact Speaker Activity Strip */}
              {activitySpeakers.length > 0 && (
                <>
                  <span className="hidden md:inline" aria-hidden="true">·</span>
                  <div
                    className="hidden items-center gap-1.5 md:inline-flex"
                    aria-label="Активные участники"
                  >
                    {activitySpeakers.map((sp) => {
                      const level = Math.max(0.15, sp.rms);
                      return (
                        <span
                          key={sp.speaker}
                          className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10.5px] transition-colors"
                          style={{
                            backgroundColor: sp.speaking
                              ? 'var(--bg-active)'
                              : 'var(--bg-surface)',
                            color: sp.speaking
                              ? 'var(--text-primary)'
                              : 'var(--text-secondary)',
                            border: `1px solid ${sp.speaking ? 'var(--border-accent)' : 'var(--border-subtle)'}`,
                          }}
                        >
                          <span className="font-semibold opacity-80">
                            {initialsOf(sp.speaker)}
                          </span>
                          <span className="max-w-[78px] truncate">{sp.speaker}</span>
                          {sp.speaking && (
                            <span
                              className="inline-flex h-2.5 items-end gap-[1.5px]"
                              aria-hidden="true"
                            >
                              {[0.45, 0.95, 0.7, 0.55].map((mult, idx) => (
                                <span
                                  key={idx}
                                  className="w-[2px] rounded-full transition-all duration-150"
                                  style={{
                                    height: `${Math.max(3, Math.round(level * mult * 10))}px`,
                                    backgroundColor: 'var(--status-live-dot)',
                                  }}
                                />
                              ))}
                            </span>
                          )}
                        </span>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Right utility controls */}
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onOpenCommandPalette}
            className="btn-secondary inline-flex h-9 items-center gap-1.5 px-2.5 text-[12px]"
            title="Поиск и команды (Ctrl+K)"
            aria-label="Поиск и команды (Ctrl+K)"
          >
            <Search className="h-3.5 w-3.5" />
            <span className="hidden md:inline">Поиск</span>
            <kbd
              className="hidden rounded px-1.5 py-0.5 font-mono text-[10px] md:inline"
              style={{
                backgroundColor: 'var(--bg-surface)',
                color: 'var(--text-secondary)',
                border: '1px solid var(--border-strong)',
              }}
            >
              Ctrl K
            </kbd>
          </button>

          {exportSlot}

          {onOpenBotSettings && (
            <button
              type="button"
              onClick={onOpenBotSettings}
              className="icon-btn h-9 w-9"
              title="Настроить бота"
              aria-label="Настроить бота"
            >
              <Settings className="h-[15px] w-[15px]" />
            </button>
          )}

          {isActive &&
            (confirmLeave ? (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  disabled={leaveBusy}
                  onClick={() => void handleLeaveConfirm()}
                  className="btn-danger h-9 px-2.5 text-[12px]"
                >
                  {leaveBusy ? 'Выходим…' : 'Выйти?'}
                </button>
                <button
                  type="button"
                  disabled={leaveBusy}
                  onClick={() => setConfirmLeave(false)}
                  className="btn-ghost h-9 px-2 text-[12px]"
                >
                  Отмена
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={leaveBusy}
                onClick={() => setConfirmLeave(true)}
                className="danger-icon h-9 w-9"
                title="Завершить участие бота"
                aria-label="Завершить участие бота"
              >
                <PhoneOff className="h-[15px] w-[15px]" />
              </button>
            ))}
        </div>
      </div>

      {/* Row 2: Clean Layout Switcher Tabs */}
      <div
        className="flex items-center justify-between gap-2 overflow-x-auto px-3 sm:px-6"
        style={{
          backgroundColor: 'var(--bg-mica)',
          boxShadow: '0 1px 0 var(--border-subtle)',
        }}
      >
        <div
          className="flex items-center gap-1 sm:gap-2"
          role="tablist"
          aria-label="Вид встречи"
        >
          {layoutTabs.map((tab) => {
            const active = workspaceLayout === tab.id;
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onChangeWorkspaceLayout(tab.id)}
                className="inline-flex min-h-[38px] shrink-0 cursor-pointer items-center gap-1.5 border-0 border-b-[2px] bg-transparent px-2.5 text-[12.5px] transition-colors"
                style={{
                  borderBottomColor: active ? 'var(--text-primary)' : 'transparent',
                  color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                  fontWeight: active ? 500 : 400,
                }}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">{tab.label}</span>
                <span className="sm:hidden">{tab.shortLabel}</span>
                {tab.count != null && (
                  <span
                    className="font-mono-tabular text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {tab.count}
                  </span>
                )}
                {tab.dot && (
                  <span
                    className="v2-dot"
                    style={{ width: 5, height: 5, backgroundColor: 'var(--status-live-dot)' }}
                    aria-hidden="true"
                  />
                )}
              </button>
            );
          })}
        </div>
      </div>
    </header>
  );
}
