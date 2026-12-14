import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  Camera,
  Check,
  Copy,
  MicOff,
  PhoneOff,
  Search,
  Send,
  Settings,
  Volume2,
  X,
} from 'lucide-react';
import { CallegaApiError } from '../api/client';
import type {
  BotFarmStatus,
  BotProfile,
  DialogueState,
  MeetingStatus,
  MeetingSummary,
  MeetingVoiceSnapshot,
  ScreenFrame,
  Utterance,
  VoiceModeConfig,
  VoicePresetDescriptor,
  VoicePresetId,
} from '../api/types';
import { fnv1a32, type BotAvatarPhase } from '../utils/botAvatar';
import { formatClock, sortUtterancesChronologically } from '../utils/exportShare';
import { platformDisplayName } from '../utils/urlValidation';
import {
  buildVoiceConfigFromPreset,
  detectVoicePresetId,
  formatConflictError,
  presetLabel,
  suggestWakePhrase,
} from '../utils/voicePresets';
import { AiBriefingView } from './AiBriefingView';
import { BotAvatar } from './BotAvatar';
import { ExportShareMenu } from './ExportShareMenu';
import type { SettingsTabId } from './SettingsDrawer';

export type DetailTab = 'transcript' | 'screens' | 'summary';

function formatStartTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function speakerToneIndex(speaker: string): number {
  const key = speaker.trim().toLowerCase() || 'speaker';
  return fnv1a32(key) % 6;
}

function speakerInitials(speaker: string): string {
  const parts = speaker
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
}

function isActiveStatus(status: MeetingStatus): boolean {
  return status === 'in_call' || status === 'joining' || status === 'lobby' || status === 'leaving';
}

function meetingToAvatarPhase(
  status: MeetingStatus,
  dialogue?: DialogueState,
  voiceStage?: MeetingVoiceSnapshot['stage'],
): BotAvatarPhase {
  if (status === 'error') return 'error';
  if (dialogue === 'speaking' || voiceStage === 'speaking') return 'speaking';
  if (
    dialogue === 'thinking' ||
    voiceStage === 'generating' ||
    status === 'joining' ||
    status === 'lobby'
  ) {
    return 'thinking';
  }
  if (status === 'in_call' || dialogue === 'listening' || voiceStage === 'listening') {
    return 'listening';
  }
  return 'idle';
}

function isMeetingLiveMode(
  voiceSnap?: MeetingVoiceSnapshot | null,
  dialogue?: DialogueState,
): boolean {
  if (voiceSnap) {
    const cfg = voiceSnap.effective_voice.config;
    return Boolean(cfg.output_enabled && cfg.activation !== 'off' && !voiceSnap.emergency_muted);
  }
  return Boolean(dialogue && dialogue !== 'idle');
}

function collectParticipantNames(
  participants: BotFarmStatus['participants'],
  utterances: Utterance[],
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const p of participants ?? []) {
    if (p.is_bot) continue;
    const name = p.display_name?.trim();
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      result.push(name);
    }
  }
  for (const u of utterances) {
    if (u.is_bot) continue;
    const name = u.speaker?.trim();
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      result.push(name);
    }
  }
  return result;
}

interface MeetingDetailViewProps {
  meeting: BotFarmStatus;
  meetingTitle: string;
  profile: BotProfile | null;
  utterances: Utterance[];
  screens: ScreenFrame[];
  summary: MeetingSummary | null;
  dialogue: DialogueState;
  voiceSnapshot: MeetingVoiceSnapshot | null;
  voicePresets: VoicePresetDescriptor[];
  detailTab: DetailTab;
  onSelectDetailTab: (tab: DetailTab) => void;
  generatingSummary: boolean;
  summaryError: string | null;
  copiedTranscript: boolean;
  toast: { kind: 'ok' | 'err'; text: string } | null;
  onBackHome: () => void;
  onOpenBotSettings: (botId: string) => void;
  onOpenSettings: (tab?: SettingsTabId) => void;
  onEnsureSummary: () => void;
  onGenerateSummary: () => void;
  onCopyTranscript: () => void;
  onLeaveMeeting: () => Promise<void>;
  onSay: (text: string) => Promise<void>;
  onUpdateMeetingVoice: (config: VoiceModeConfig, suspended?: boolean) => Promise<void>;
  onVoiceStop: () => Promise<void>;
  onVoiceResumeOutput: () => Promise<void>;
  onCaptureScreen: () => Promise<void>;
  onShowToast: (kind: 'ok' | 'err', text: string) => void;
}

export function MeetingDetailView({
  meeting,
  meetingTitle,
  profile,
  utterances,
  screens,
  summary,
  dialogue,
  voiceSnapshot,
  voicePresets,
  detailTab,
  onSelectDetailTab,
  generatingSummary,
  summaryError,
  copiedTranscript,
  toast,
  onBackHome,
  onOpenBotSettings,
  onOpenSettings,
  onEnsureSummary,
  onGenerateSummary,
  onCopyTranscript,
  onLeaveMeeting,
  onSay,
  onUpdateMeetingVoice,
  onVoiceStop,
  onVoiceResumeOutput,
  onCaptureScreen,
  onShowToast,
}: MeetingDetailViewProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [transcriptQuery, setTranscriptQuery] = useState('');
  const [sayText, setSayText] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [selectedFrame, setSelectedFrame] = useState<ScreenFrame | null>(null);
  const [userScrolledUp, setUserScrolledUp] = useState(false);

  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const transcriptBoxRef = useRef<HTMLDivElement | null>(null);

  const isActive = isActiveStatus(meeting.status);
  const botName = profile?.display_name || profile?.name || meeting.bot_profile_id;
  const liveMode = isMeetingLiveMode(voiceSnapshot, dialogue);
  const participants = useMemo(
    () => collectParticipantNames(meeting.participants, utterances),
    [meeting.participants, utterances],
  );

  const effectiveVoiceConfig: VoiceModeConfig | null =
    voiceSnapshot?.effective_voice.config ?? profile?.voice_config ?? null;
  const activePresetId: VoicePresetId = effectiveVoiceConfig
    ? detectVoicePresetId(effectiveVoiceConfig)
    : 'quiet_secretary';
  const emergencyMuted = voiceSnapshot?.emergency_muted ?? false;
  const effectiveOutputEnabled = effectiveVoiceConfig?.output_enabled ?? true;
  const voiceAllowedNow = isActive && effectiveOutputEnabled && !emergencyMuted;

  const sortedUtterances = useMemo(
    () => sortUtterancesChronologically(utterances),
    [utterances],
  );

  const filteredUtterances = useMemo(() => {
    const q = transcriptQuery.trim().toLowerCase();
    if (!q) return sortedUtterances;
    return sortedUtterances.filter(
      (u) => u.text.toLowerCase().includes(q) || u.speaker.toLowerCase().includes(q),
    );
  }, [sortedUtterances, transcriptQuery]);

  useEffect(() => {
    setConfirmLeave(false);
  }, [meeting.id]);

  useEffect(() => {
    if (!selectedFrame) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setSelectedFrame(null);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [selectedFrame]);

  useEffect(() => {
    if (detailTab === 'transcript' && !userScrolledUp) {
      transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [sortedUtterances.length, userScrolledUp, detailTab]);

  const handleTranscriptScroll = () => {
    const el = transcriptBoxRef.current;
    if (!el) return;
    setUserScrolledUp(el.scrollHeight - el.scrollTop - el.clientHeight > 48);
  };

  const handleSaySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = sayText.trim();
    if (!text) return;
    if (!voiceAllowedNow) {
      onShowToast(
        'err',
        emergencyMuted ? 'Голос выключен — нажмите кнопку включения.' : 'Озвучка недоступна.',
      );
      return;
    }
    setActionBusy(true);
    try {
      await onSay(text);
      setSayText('');
    } catch (err) {
      onShowToast(
        'err',
        err instanceof CallegaApiError
          ? formatConflictError(err.code, err.message)
          : err instanceof Error
            ? err.message
            : 'Ошибка озвучки',
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleSwitchLivePreset = async (presetId: Exclude<VoicePresetId, 'custom'>) => {
    if (!isActive) return;
    setActionBusy(true);
    try {
      const existingPhrases = effectiveVoiceConfig?.wake_phrases.length
        ? effectiveVoiceConfig.wake_phrases
        : (profile?.voice_config.wake_phrases ?? []);
      const displayName = profile?.display_name ?? '';
      const nextCfg = buildVoiceConfigFromPreset(
        presetId,
        existingPhrases,
        displayName,
        voicePresets,
      );
      if (presetId === 'on_call' && nextCfg.wake_phrases.length === 0) {
        nextCfg.wake_phrases = [suggestWakePhrase(displayName) ?? 'Протоколист'];
      }
      await onUpdateMeetingVoice(nextCfg, false);
      onShowToast('ok', `Режим: ${presetLabel(presetId)}`);
    } catch (err) {
      onShowToast(
        'err',
        err instanceof CallegaApiError
          ? formatConflictError(err.code, err.message)
          : err instanceof Error
            ? err.message
            : 'Не удалось сменить режим',
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleToggleMute = async () => {
    if (!isActive) return;
    setActionBusy(true);
    try {
      if (emergencyMuted) {
        await onVoiceResumeOutput();
        onShowToast('ok', 'Голос включён');
      } else {
        await onVoiceStop();
        onShowToast('ok', 'Голос остановлен');
      }
    } catch (err) {
      onShowToast('err', err instanceof Error ? err.message : 'Ошибка управления голосом');
    } finally {
      setActionBusy(false);
    }
  };

  const handleCapture = async () => {
    if (!isActive) return;
    setActionBusy(true);
    try {
      await onCaptureScreen();
      onShowToast('ok', 'Снимок экрана запрошен');
    } catch (err) {
      onShowToast('err', err instanceof Error ? err.message : 'Ошибка захвата экрана');
    } finally {
      setActionBusy(false);
    }
  };

  const handleLeave = async () => {
    setConfirmLeave(false);
    setActionBusy(true);
    try {
      await onLeaveMeeting();
      onShowToast('ok', 'Бот выведен из встречи');
    } catch (err) {
      onShowToast('err', err instanceof Error ? err.message : 'Ошибка выхода из встречи');
    } finally {
      setActionBusy(false);
    }
  };

  const participantLine =
    participants.length === 0
      ? null
      : participants.length <= 3
        ? participants.join(', ')
        : `${participants.slice(0, 3).join(', ')} +${participants.length - 3}`;

  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-mica)' }}
    >
      {/* Sticky Header + Search + Sub-tabs */}
      <div
        className="sticky top-0 z-20 shrink-0"
        style={{ backgroundColor: 'var(--bg-panel)' }}
      >
        <div
          className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-3 sm:px-6"
          style={{ boxShadow: '0 1px 0 var(--border-subtle)' }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={onBackHome}
              className="btn-secondary inline-flex h-8 shrink-0 items-center gap-1.5 px-2.5 text-[12px]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Главная
            </button>
            <BotAvatar
              botId={meeting.bot_profile_id}
              name={botName}
              size={28}
              framed
              phase={meetingToAvatarPhase(meeting.status, dialogue, voiceSnapshot?.stage)}
              showStatusDot={isActive}
            />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="truncate text-[14px] font-semibold"
                  style={{ letterSpacing: '-0.015em', color: 'var(--text-primary)' }}
                >
                  {meetingTitle}
                </span>
                {meeting.status === 'error' && (
                  <span
                    className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                    style={{
                      backgroundColor: 'var(--status-danger-bg)',
                      color: 'var(--status-danger-text)',
                      border: '1px solid var(--status-danger-border)',
                    }}
                  >
                    Ошибка
                  </span>
                )}
                {isActive &&
                  (liveMode ? (
                    <span
                      className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10.5px] font-semibold"
                      style={{
                        backgroundColor: 'var(--status-live-bg)',
                        color: 'var(--status-live-text)',
                        border: '1px solid var(--status-live-border)',
                      }}
                    >
                      <span
                        className="v2-dot"
                        style={{ width: 6, height: 6, backgroundColor: 'var(--status-live-dot)' }}
                      />
                      LIVE
                    </span>
                  ) : (
                    <span
                      className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        color: 'var(--text-secondary)',
                        boxShadow: 'var(--ring-subtle)',
                      }}
                    >
                      Транскрибация
                    </span>
                  ))}
              </div>
              <div
                className="flex flex-wrap items-center gap-1.5 text-[11.5px]"
                style={{ color: 'var(--text-muted)' }}
              >
                <span>Бот: {botName}</span>
                <span>·</span>
                <span>{platformDisplayName(meeting.platform)}</span>
                {participantLine && (
                  <>
                    <span>·</span>
                    <span className="truncate">{participantLine}</span>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={generatingSummary}
              onClick={() => {
                onSelectDetailTab('summary');
                if (!summary) {
                  onEnsureSummary();
                }
              }}
              className="btn-primary inline-flex h-8 items-center gap-1.5 px-3 text-[12px]"
            >
              {generatingSummary ? 'Собираем…' : '✨ AI-сводка'}
            </button>

            {detailTab === 'transcript' && (
              <button
                type="button"
                onClick={() => setSearchOpen((v) => !v)}
                className="icon-btn"
                title="Поиск по расшифровке"
                aria-label="Поиск по расшифровке"
                aria-pressed={searchOpen}
              >
                <Search className="h-[15px] w-[15px]" />
              </button>
            )}

            <button
              type="button"
              onClick={onCopyTranscript}
              disabled={utterances.length === 0}
              className="icon-btn"
              title="Копировать расшифровку"
              aria-label="Копировать расшифровку"
            >
              {copiedTranscript ? (
                <Check className="h-[15px] w-[15px]" style={{ color: 'var(--status-live-dot)' }} />
              ) : (
                <Copy className="h-[15px] w-[15px]" />
              )}
            </button>

            <ExportShareMenu
              title={`${meetingTitle} (${formatStartTime(meeting.started_at)})`}
              filename={`callega-${meeting.id}`}
              utterances={sortedUtterances}
              summary={summary}
              hideCopy
              onFeedback={(msg) => onShowToast('ok', msg)}
            />

            {profile && (
              <button
                type="button"
                onClick={() => onOpenBotSettings(profile.id)}
                className="icon-btn"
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
                    onClick={() => void handleLeave()}
                    disabled={actionBusy}
                    className="btn-danger h-8 px-2.5 text-[11.5px]"
                  >
                    {actionBusy ? 'Выходим…' : 'Выйти?'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmLeave(false)}
                    disabled={actionBusy}
                    className="btn-ghost h-8 px-2 text-[11.5px]"
                  >
                    Отмена
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmLeave(true)}
                  disabled={actionBusy}
                  className="danger-icon"
                  title="Вывести бота из встречи"
                  aria-label="Вывести бота из встречи"
                >
                  <PhoneOff className="h-[15px] w-[15px]" />
                </button>
              ))}
          </div>
        </div>

        {searchOpen && detailTab === 'transcript' && (
          <div
            className="flex items-center gap-2 px-4 py-2 sm:px-6"
            style={{
              backgroundColor: 'var(--bg-panel)',
              boxShadow: '0 1px 0 var(--border-subtle)',
            }}
          >
            <Search className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
            <input
              type="search"
              value={transcriptQuery}
              onChange={(e) => setTranscriptQuery(e.target.value)}
              placeholder="Поиск по репликам и спикерам…"
              autoFocus
              className="min-w-0 flex-1 border-0 bg-transparent text-xs outline-none"
              style={{ color: 'var(--text-primary)' }}
            />
            {transcriptQuery && (
              <button
                type="button"
                onClick={() => setTranscriptQuery('')}
                className="icon-btn h-6 w-6"
                aria-label="Очистить поиск"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        )}

        {/* Sub-tabs: Текст / Слайды / ✨ AI-брифинг */}
        <div
          className="flex items-center justify-between gap-4 px-4 sm:px-6"
          style={{ backgroundColor: 'var(--bg-mica)', boxShadow: '0 1px 0 var(--border-subtle)' }}
        >
        <div className="flex items-center gap-5" role="tablist">
          {(
            [
              { id: 'transcript' as DetailTab, label: 'Текст', count: utterances.length },
              { id: 'screens' as DetailTab, label: 'Слайды', count: screens.length },
              { id: 'summary' as DetailTab, label: '✨ AI-брифинг', count: null },
            ] as const
          ).map((t) => {
            const active = detailTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onSelectDetailTab(t.id)}
                className="flex cursor-pointer items-center gap-1.5 border-0 border-b-[1.5px] bg-transparent py-2.5 text-[12.5px] transition-colors"
                style={{
                  borderBottomColor: active ? 'var(--text-primary)' : 'transparent',
                  color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                  fontWeight: active ? 500 : 400,
                }}
              >
                <span>{t.label}</span>
                {t.count !== null && (
                  <span
                    className="font-mono-tabular text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {t.count}
                  </span>
                )}
                {t.id === 'summary' && summary && (
                  <span
                    className="v2-dot"
                    style={{ width: 5, height: 5, backgroundColor: 'var(--status-live-dot)' }}
                  />
                )}
              </button>
            );
          })}
        </div>
        {toast && (
          <span
            role="status"
            className="truncate text-[11.5px]"
            style={{
              color:
                toast.kind === 'ok'
                  ? 'var(--status-live-text)'
                  : 'var(--status-danger-text)',
            }}
          >
            {toast.text}
          </span>
        )}
        </div>
      </div>

      {detailTab === 'transcript' && (
        <div
          ref={transcriptBoxRef}
          onScroll={handleTranscriptScroll}
          className="relative min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-7"
        >
          {filteredUtterances.length === 0 ? (
            <div
              className="flex h-full min-h-[180px] flex-col items-center justify-center gap-2 text-center text-xs"
              style={{ color: 'var(--text-muted)' }}
            >
              <span>
                {transcriptQuery
                  ? 'Совпадений не найдено.'
                  : meeting.status === 'error'
                    ? 'Встреча завершилась с ошибкой — реплик не записано.'
                    : !isActive
                      ? 'В этой записи нет реплик.'
                      : 'Ожидаем первые реплики встречи…'}
              </span>
            </div>
          ) : (
            <div className="mx-auto flex max-w-[780px] flex-col gap-3">
              {filteredUtterances.map((u) => {
                if (u.is_bot) {
                  const displayBotName = u.speaker || botName;
                  return (
                    <article
                      key={`${u.id}_${u.seq}`}
                      className="flex justify-end"
                    >
                      <div className="chat-bubble-bot flex flex-col gap-1">
                        <div className="flex items-center justify-between gap-3">
                          <span
                            className="inline-flex min-w-0 items-center gap-1.5 text-[12px] font-semibold"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            <BotAvatar
                              botId={meeting.bot_profile_id}
                              name={displayBotName}
                              size={18}
                              phase="idle"
                            />
                            <span className="truncate">{displayBotName}</span>
                          </span>
                          <span
                            className="font-mono-tabular shrink-0 text-[11px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {formatClock(u.start_ms)}
                          </span>
                        </div>
                        <p
                          className="whitespace-pre-wrap break-words text-[13.5px] leading-[1.55]"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {u.text}
                        </p>
                      </div>
                    </article>
                  );
                }

                const toneIdx = speakerToneIndex(u.speaker);
                return (
                  <article
                    key={`${u.id}_${u.seq}`}
                    className="flex items-end justify-start gap-2"
                  >
                    <span
                      className={`chat-speaker-badge chat-speaker-tone-${toneIdx}`}
                      title={u.speaker}
                      aria-hidden="true"
                    >
                      {speakerInitials(u.speaker)}
                    </span>
                    <div className={`chat-bubble-human chat-speaker-tone-${toneIdx} flex flex-col gap-1`}>
                      <div className="flex items-baseline justify-between gap-3">
                        <span
                          className="truncate text-[12px] font-semibold"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {u.speaker}
                        </span>
                        <span
                          className="font-mono-tabular shrink-0 text-[11px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {formatClock(u.start_ms)}
                        </span>
                      </div>
                      <p
                        className="whitespace-pre-wrap break-words text-[13.5px] leading-[1.55]"
                        style={{ color: 'var(--text-body)' }}
                      >
                        {u.text}
                      </p>
                    </div>
                  </article>
                );
              })}
              <div ref={transcriptEndRef} />
            </div>
          )}

          {userScrolledUp && utterances.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setUserScrolledUp(false);
                transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
              }}
              className="btn-secondary sticky bottom-3 left-1/2 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs shadow-lg"
            >
              <ArrowDown className="h-3.5 w-3.5" />
              К новым репликам
            </button>
          )}
        </div>
      )}

      {detailTab === 'screens' && (
        <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-7">
          <div className="mx-auto flex max-w-[780px] flex-col gap-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                Захваченные кадры демонстрации экрана
              </span>
              {isActive && (
                <button
                  type="button"
                  onClick={() => void handleCapture()}
                  disabled={actionBusy}
                  className="btn-secondary inline-flex h-8 items-center gap-1.5 px-3 text-xs"
                >
                  <Camera className="h-3.5 w-3.5" />
                  Снять кадр
                </button>
              )}
            </div>
            {screens.length === 0 ? (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                Кадров демонстрации экрана пока нет.
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {screens.map((frame) => (
                  <button
                    key={frame.frame_id}
                    type="button"
                    onClick={() => setSelectedFrame(frame)}
                    className="v2-card flex flex-col gap-1.5 p-3 text-left transition-opacity hover:opacity-90"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs font-medium">
                      <span className="truncate">{frame.presenter || 'Экран'}</span>
                      <span
                        className="font-mono-tabular text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {formatStartTime(frame.captured_at)}
                      </span>
                    </div>
                    <p
                      className="line-clamp-3 text-xs leading-snug"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {frame.digest_text || frame.file_path}
                    </p>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {detailTab === 'summary' && (
        <AiBriefingView
          meetingId={meeting.id}
          meetingTitle={meetingTitle}
          summary={summary}
          utterances={sortedUtterances}
          generating={generatingSummary}
          error={summaryError}
          onGenerate={onGenerateSummary}
          onOpenAiKeySettings={() => onOpenSettings('system')}
          onFeedback={(msg) => onShowToast('ok', msg)}
        />
      )}

      {isActive && (
        <form
          onSubmit={handleSaySubmit}
          className="flex shrink-0 items-center gap-2 px-4 py-3 sm:px-6"
          style={{
            backgroundColor: 'var(--bg-panel)',
            boxShadow: '0 -1px 0 var(--border-subtle)',
          }}
        >
          <div
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[8px] px-2.5"
            style={{
              backgroundColor: 'var(--bg-input)',
              boxShadow: 'var(--ring-std)',
            }}
          >
            <span
              className="v2-dot"
              style={{
                backgroundColor: emergencyMuted
                  ? 'var(--status-danger-dot)'
                  : activePresetId === 'quiet_secretary'
                    ? 'var(--text-muted)'
                    : 'var(--status-live-dot)',
              }}
              aria-hidden="true"
            />
            <select
              aria-label="Режим голоса"
              disabled={actionBusy}
              value={activePresetId === 'custom' ? 'on_call' : activePresetId}
              onChange={(e) =>
                void handleSwitchLivePreset(e.target.value as Exclude<VoicePresetId, 'custom'>)
              }
              className="cursor-pointer border-0 bg-transparent text-[12.5px] outline-none"
              style={{ color: 'var(--text-primary)' }}
            >
              <option value="quiet_secretary">Транскрибация</option>
              <option value="on_call">LIVE · По вызову</option>
              <option value="open_dialogue">LIVE · Свободный</option>
            </select>
          </div>

          <input
            type="text"
            value={sayText}
            onChange={(e) => setSayText(e.target.value)}
            disabled={!voiceAllowedNow || actionBusy}
            placeholder={emergencyMuted ? 'Голос остановлен…' : 'Сказать в звонок...'}
            aria-label="Сказать в звонок"
            className="h-9 min-w-0 flex-1 rounded-[8px] border-0 px-3 text-[13px] outline-none placeholder:text-[var(--text-muted)] disabled:opacity-50"
            style={{
              backgroundColor: 'var(--bg-input)',
              boxShadow: 'var(--ring-subtle)',
              color: 'var(--text-primary)',
            }}
          />

          <button
            type="submit"
            disabled={!voiceAllowedNow || actionBusy || !sayText.trim()}
            className="btn-primary inline-grid h-9 w-9 shrink-0 place-items-center rounded-[8px]"
            title="Отправить реплику"
            aria-label="Отправить реплику"
          >
            <Send className="h-[15px] w-[15px]" />
          </button>

          <button
            type="button"
            onClick={() => void handleToggleMute()}
            disabled={actionBusy}
            className={emergencyMuted ? 'icon-btn h-9 w-9' : 'danger-icon h-9 w-9'}
            title={emergencyMuted ? 'Возобновить голос' : 'Выключить голос'}
            aria-label={emergencyMuted ? 'Возобновить голос' : 'Выключить голос'}
          >
            {emergencyMuted ? (
              <Volume2 className="h-[15px] w-[15px]" />
            ) : (
              <MicOff className="h-[15px] w-[15px]" />
            )}
          </button>
        </form>
      )}

      {selectedFrame && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: 'var(--backdrop-color)' }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setSelectedFrame(null);
          }}
        >
          <div className="v2-card flex w-full max-w-lg flex-col gap-3 p-5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-semibold">
                {selectedFrame.presenter || 'Снимок экрана'}
              </span>
              <button
                type="button"
                onClick={() => setSelectedFrame(null)}
                className="icon-btn h-7 w-7"
                aria-label="Закрыть"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <p className="text-xs leading-relaxed" style={{ color: 'var(--text-body)' }}>
              {selectedFrame.digest_text || 'Нет текстового описания кадра.'}
            </p>
            <div className="font-mono-tabular text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {selectedFrame.width}×{selectedFrame.height} · {selectedFrame.file_path}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
