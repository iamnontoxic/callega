import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Download,
  Play,
  Plus,
  RefreshCw,
  Settings,
  Users,
  X,
} from 'lucide-react';
import { CallegaApiError, callegaClient } from '../api/client';
import type {
  BotFarmStatus,
  BotProfile,
  BotProfileItem,
  ConnectionMode,
  CreateHermesBindingRequest,
  DialogueState,
  HermesBinding,
  HermesStatusResponse,
  InstallProvisionStatus,
  JoinMeetingRequest,
  MeetingSession,
  MeetingStatus,
  MeetingSummary,
  MeetingVoiceSnapshot,
  ScreenFrame,
  ServiceConfig,
  ServiceHealthStatus,
  SttModelsCatalogResponse,
  Utterance,
  VoiceModeConfig,
  VoicePresetDescriptor,
} from '../api/types';
import { copyTextUniversal } from '../api/tauriBridge';
import type { BotAvatarPhase } from '../utils/botAvatar';
import { formatTranscriptPlain } from '../utils/exportShare';
import { platformDisplayName, validateMeetingUrl } from '../utils/urlValidation';
import { formatConflictError } from '../utils/voicePresets';
import { BotAvatar } from './BotAvatar';
import { BotCreatorModal } from './BotCreatorModal';
import { BotSettingsModal } from './BotSettingsModal';
import { ExportShareMenu } from './ExportShareMenu';
import { MeetingDetailView, type DetailTab } from './MeetingDetailView';
import type { SettingsTabId } from './SettingsDrawer';

type LaunchSimpleMode = 'record_only' | 'live_voice';

function pickDefaultProfileId(profiles: BotProfileItem[]): string {
  const builtIn = profiles.find((p) => p.profile.mode === 'callega_built_in');
  return builtIn?.profile.id ?? profiles[0]?.profile.id ?? '';
}

function isActiveStatus(status: MeetingStatus): boolean {
  return status === 'in_call' || status === 'joining' || status === 'lobby' || status === 'leaving';
}

function stripProtocol(url: string): string {
  return url.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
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

function cleanRoomLabel(url: string, platform: BotFarmStatus['platform']): string {
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    const seg = parsed.pathname.split('/').filter(Boolean).pop();
    if (seg) {
      return `${platformDisplayName(platform)} · ${seg.slice(0, 14)}`;
    }
  } catch {
    // ignore malformed url
  }
  return platformDisplayName(platform);
}

function resolveMeetingTitle(
  title: string | null | undefined,
  url: string,
  platform: BotFarmStatus['platform'],
): string {
  const clean = title?.trim();
  if (clean) return clean;
  return cleanRoomLabel(url, platform);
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

function formatParticipantsSummary(names: string[]): string {
  if (names.length === 0) return 'Ожидаем участников';
  if (names.length <= 3) return names.join(', ');
  return `${names.slice(0, 3).join(', ')} +${names.length - 3}`;
}

function formatElapsedTimer(startedAtIso: string, nowMs: number): string {
  const startMs = Date.parse(startedAtIso);
  if (Number.isNaN(startMs)) return '00:00';
  const sec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const secs = sec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatRecentDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const timeStr = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return `Сегодня, ${timeStr}`;
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const isYesterday =
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate();
  if (isYesterday) return `Вчера, ${timeStr}`;
  const dateStr = d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
  return `${dateStr}, ${timeStr}`;
}

function formatDurationLabel(startedAt: string, endedAt?: string | null): string | null {
  if (!endedAt) return null;
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return null;
  const mins = Math.max(1, Math.round((end - start) / 60_000));
  if (mins < 60) return `${mins} мин`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h} ч ${m} мин` : `${h} ч`;
}

function sessionToFarmStatus(session: MeetingSession): BotFarmStatus {
  return {
    id: session.id,
    url: session.url,
    platform: session.platform,
    bot_profile_id: session.bot_profile_id,
    status: session.status,
    title: session.title,
    participants: session.participants,
    utterance_count: session.utterance_count,
    screen_count: session.screen_count,
    started_at: session.started_at,
    ended_at: session.ended_at,
    worker_pid: null,
    agent_attribution: session.agent_attribution,
  };
}

interface FarmWorkspaceProps {
  homeResetNonce: number;
  onDetailOpenChange?: (open: boolean) => void;
  bots: BotFarmStatus[];
  meetingsHistory: MeetingSession[];
  profiles: BotProfileItem[];
  selectedMeetingId: string | null;
  onSelectMeeting: (meetingId: string) => void;
  utterancesByMeeting: Record<string, Utterance[]>;
  screensByMeeting: Record<string, ScreenFrame[]>;
  summariesByMeeting: Record<string, MeetingSummary>;
  dialogueByMeeting: Record<string, DialogueState>;
  voiceSnapshotsByMeeting: Record<string, MeetingVoiceSnapshot>;
  voicePresets: VoicePresetDescriptor[];
  hermesStatus: HermesStatusResponse;
  connectionMode: ConnectionMode;
  demoPreviewActive: boolean;
  isOfflineDemo: boolean;
  serviceConfig: ServiceConfig;
  serviceHealth: ServiceHealthStatus[];
  onReconnect: () => void;
  onEnterDemo: () => void;
  onExitDemo: () => void;
  onOpenSettings: (tab?: SettingsTabId) => void;
  onSaveServiceConfig: (cfg: ServiceConfig) => Promise<void>;
  onDownloadSttModel: (modelId: string) => Promise<SttModelsCatalogResponse>;
  onInstallLocalStt: (includeTts: boolean) => Promise<InstallProvisionStatus>;
  onProbeHealth: () => Promise<void>;
  onJoinMeeting: (req: JoinMeetingRequest) => Promise<void>;
  onLeaveMeeting: (meetingId: string) => Promise<void>;
  onSay: (meetingId: string, text: string) => Promise<void>;
  onUpdateMeetingVoice: (
    meetingId: string,
    config: VoiceModeConfig,
    suspended?: boolean,
  ) => Promise<void>;
  onVoiceStop: (meetingId: string) => Promise<void>;
  onVoiceResumeOutput: (meetingId: string) => Promise<void>;
  onCaptureScreen: (meetingId: string) => Promise<void>;
  onEnsureSummary: (meetingId: string) => Promise<void>;
  onGenerateSummary: (meetingId: string) => Promise<void>;
  onLoadTranscript: (meetingId: string) => Promise<Utterance[]>;
  onSaveProfile: (
    profile: BotProfile,
    isNew: boolean,
    ifMatch?: number | string | null,
  ) => Promise<void>;
  onDeleteProfile: (botId: string) => Promise<void>;
  onRefreshHermesStatus: () => Promise<void>;
  onCreateHermesBinding: (req: CreateHermesBindingRequest) => Promise<HermesBinding>;
  onRevokeHermesBinding: (bindingId: string) => Promise<void>;
}

export function FarmWorkspace({
  homeResetNonce,
  onDetailOpenChange,
  bots,
  meetingsHistory,
  profiles,
  selectedMeetingId,
  onSelectMeeting,
  utterancesByMeeting,
  screensByMeeting,
  summariesByMeeting,
  dialogueByMeeting,
  voiceSnapshotsByMeeting,
  voicePresets,
  hermesStatus,
  connectionMode,
  demoPreviewActive,
  isOfflineDemo,
  serviceConfig,
  serviceHealth,
  onReconnect,
  onEnterDemo,
  onExitDemo,
  onOpenSettings,
  onSaveServiceConfig: _onSaveServiceConfig,
  onDownloadSttModel,
  onInstallLocalStt: _onInstallLocalStt,
  onProbeHealth,
  onJoinMeeting,
  onLeaveMeeting,
  onSay,
  onUpdateMeetingVoice,
  onVoiceStop,
  onVoiceResumeOutput,
  onCaptureScreen,
  onEnsureSummary,
  onGenerateSummary,
  onLoadTranscript,
  onSaveProfile,
  onDeleteProfile,
  onRefreshHermesStatus,
  onCreateHermesBinding,
  onRevokeHermesBinding,
}: FarmWorkspaceProps) {
  void _onSaveServiceConfig;
  void _onInstallLocalStt;

  const [viewMode, setViewMode] = useState<'home' | 'detail'>('home');
  const [detailTab, setDetailTab] = useState<DetailTab>('transcript');
  const [urlInput, setUrlInput] = useState('');
  const [launchMode, setLaunchMode] = useState<LaunchSimpleMode>('record_only');
  const [selectedProfileId, setSelectedProfileId] = useState<string>(() =>
    pickDefaultProfileId(profiles),
  );
  const [joining, setJoining] = useState(false);
  const submitLockRef = useRef(false);
  const [launchError, setLaunchError] = useState<{
    text: string;
    duplicateMeetingId?: string;
  } | null>(null);

  const [sttBusy, setSttBusy] = useState(false);
  const [sttCatalog, setSttCatalog] = useState<SttModelsCatalogResponse | null>(null);
  const [sttNotice, setSttNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [editingBotId, setEditingBotId] = useState<string | null>(null);
  const [creatorOpen, setCreatorOpen] = useState(false);

  const [generatingSummaryFor, setGeneratingSummaryFor] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [leavingId, setLeavingId] = useState<string | null>(null);
  const [confirmLeaveId, setConfirmLeaveId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const showToast = useCallback((kind: 'ok' | 'err', text: string) => {
    setToast({ kind, text });
    window.setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 3200);
  }, []);

  // Clicking «Главная» in TopHeader returns cleanly to the Home dashboard
  useEffect(() => {
    if (homeResetNonce > 0) {
      setViewMode('home');
    }
  }, [homeResetNonce]);

  // Keep selectedProfileId valid if profiles list updates
  useEffect(() => {
    if (profiles.length === 0) return;
    if (!profiles.some((p) => p.profile.id === selectedProfileId)) {
      setSelectedProfileId(pickDefaultProfileId(profiles));
    }
  }, [profiles, selectedProfileId]);

  const activeBots = useMemo(() => bots.filter((b) => isActiveStatus(b.status)), [bots]);

  // Live 1s timer while at least one bot is active
  useEffect(() => {
    if (activeBots.length === 0) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activeBots.length]);

  const recentMeetings = useMemo(() => {
    const activeIds = new Set(activeBots.map((b) => b.id));
    return [...meetingsHistory]
      .filter((m) => !activeIds.has(m.id))
      .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
  }, [meetingsHistory, activeBots]);

  const sttHealthEntry = useMemo(
    () =>
      serviceHealth.find(
        (s) => s.kind === 'stt' || s.service_id === 'stt-gigaam' || s.service_id === 'stt-manual',
      ) ?? null,
    [serviceHealth],
  );

  const sttDownloading = useMemo(() => {
    if (!sttCatalog) return false;
    return Boolean(
      sttCatalog.runtime_downloading ||
        sttCatalog.engine_state === 'downloading' ||
        sttCatalog.engine_state === 'loading' ||
        sttCatalog.models.some((m) => m.downloading),
    );
  }, [sttCatalog]);

  const sttReady = useMemo(() => {
    if (sttHealthEntry?.state === 'ready') return true;
    if (serviceConfig.stt.mode === 'local_one_click' && sttCatalog?.engine_state === 'ready') {
      return true;
    }
    if (
      serviceConfig.stt.mode === 'cloud_api' &&
      Boolean(serviceConfig.stt.endpoint?.trim()) &&
      Boolean(serviceConfig.stt.api_key?.trim())
    ) {
      return true;
    }
    return false;
  }, [sttHealthEntry, serviceConfig.stt, sttCatalog?.engine_state]);

  // Check if a Zero-Docker STT download is already in progress when onboarding is visible
  useEffect(() => {
    if (sttReady || demoPreviewActive || connectionMode !== 'connected') return;
    let cancelled = false;
    void callegaClient
      .getSttModels()
      .then((res) => {
        if (!cancelled && res && Array.isArray(res.models)) {
          setSttCatalog(res);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sttReady, demoPreviewActive, connectionMode]);

  // Poll getSttModels() every 800ms while installing/downloading locally
  useEffect(() => {
    if (connectionMode !== 'connected' || sttReady) return;
    if (!sttBusy && !sttDownloading) return;

    let cancelled = false;
    let inFlight = false;
    const poll = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const next = await callegaClient.getSttModels();
        if (cancelled || !next || !Array.isArray(next.models)) return;
        setSttCatalog(next);
        const gigaam = next.models.find((m) => m.id === 'gigaam-v4');
        const active = Boolean(
          next.runtime_downloading ||
            next.engine_state === 'downloading' ||
            next.engine_state === 'loading' ||
            next.models.some((m) => m.downloading),
        );
        if (gigaam?.error || next.engine_error) {
          setSttBusy(false);
          setSttNotice({
            kind: 'err',
            text: gigaam?.error || next.engine_error || 'Не удалось установить GigaAM v4.',
          });
          return;
        }
        if (next.engine_state === 'ready' || (gigaam?.installed && !active)) {
          setSttBusy(false);
          await onProbeHealth().catch(() => {});
        }
      } catch {
        // ignore transient poll error
      } finally {
        inFlight = false;
      }
    };

    const timer = window.setInterval(() => {
      void poll();
    }, 800);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connectionMode, sttReady, sttBusy, sttDownloading, onProbeHealth]);

  const sttSummaryText = useMemo(() => {
    if (serviceConfig.stt.mode === 'cloud_api') {
      const host = stripProtocol(serviceConfig.stt.endpoint || 'API');
      const model = serviceConfig.stt.model || 'whisper-1';
      return `${model} · ${host}`;
    }
    return serviceConfig.stt.model || 'GigaAM v4';
  }, [serviceConfig.stt]);

  const editingProfile = useMemo(
    () => profiles.find((p) => p.profile.id === editingBotId)?.profile ?? null,
    [profiles, editingBotId],
  );

  // Resolve currently open meeting (either active bot or recent recording)
  const detailMeeting = useMemo<BotFarmStatus | null>(() => {
    if (!selectedMeetingId) return null;
    const fromBots = bots.find((b) => b.id === selectedMeetingId);
    if (fromBots) return fromBots;
    const fromHistory = meetingsHistory.find((m) => m.id === selectedMeetingId);
    if (fromHistory) return sessionToFarmStatus(fromHistory);
    return null;
  }, [selectedMeetingId, bots, meetingsHistory]);

  useEffect(() => {
    onDetailOpenChange?.(viewMode === 'detail' && Boolean(detailMeeting));
  }, [viewMode, detailMeeting, onDetailOpenChange]);

  const handleCloseCreator = useCallback(() => setCreatorOpen(false), []);
  const handleCloseBotSettings = useCallback(() => setEditingBotId(null), []);

  const ensureSummary = useCallback(
    async (meetingId: string) => {
      setGeneratingSummaryFor(meetingId);
      setSummaryError(null);
      try {
        await onEnsureSummary(meetingId);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Не удалось загрузить или сформировать AI-сводку.';
        setSummaryError(msg);
        showToast('err', msg);
      } finally {
        setGeneratingSummaryFor((prev) => (prev === meetingId ? null : prev));
      }
    },
    [onEnsureSummary, showToast],
  );

  const triggerSummary = useCallback(
    async (meetingId: string) => {
      setGeneratingSummaryFor(meetingId);
      setSummaryError(null);
      try {
        await onGenerateSummary(meetingId);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Не удалось сформировать AI-сводку.';
        setSummaryError(msg);
        showToast('err', msg);
      } finally {
        setGeneratingSummaryFor((prev) => (prev === meetingId ? null : prev));
      }
    },
    [onGenerateSummary, showToast],
  );

  const openMeetingDetail = useCallback(
    (meetingId: string, tab: DetailTab = 'transcript', autoEnsureSummary = false) => {
      onSelectMeeting(meetingId);
      setDetailTab(tab);
      setSummaryError(null);
      setViewMode('detail');
      void onLoadTranscript(meetingId).catch(() => {});
      if (tab === 'summary' && autoEnsureSummary && !summariesByMeeting[meetingId]) {
        void ensureSummary(meetingId);
      }
    },
    [onSelectMeeting, onLoadTranscript, summariesByMeeting, ensureSummary],
  );

  const handleQuickCopyMeeting = useCallback(
    async (meetingId: string) => {
      try {
        const cached = utterancesByMeeting[meetingId];
        const list = cached && cached.length > 0 ? cached : await onLoadTranscript(meetingId);
        if (list.length === 0) {
          showToast('err', 'В этой записи пока нет реплик.');
          return;
        }
        const ok = await copyTextUniversal(formatTranscriptPlain(list));
        if (ok) {
          setCopiedId(meetingId);
          showToast('ok', 'Расшифровка скопирована');
          window.setTimeout(() => {
            setCopiedId((prev) => (prev === meetingId ? null : prev));
          }, 1800);
        }
      } catch (err) {
        showToast('err', err instanceof Error ? err.message : 'Не удалось скопировать текст');
      }
    },
    [utterancesByMeeting, onLoadTranscript, showToast],
  );

  const handleQuickLeave = useCallback(
    async (meetingId: string) => {
      setConfirmLeaveId(null);
      setLeavingId(meetingId);
      try {
        await onLeaveMeeting(meetingId);
        showToast('ok', 'Бот выведен из встречи');
      } catch (err) {
        showToast('err', err instanceof Error ? err.message : 'Ошибка выхода из встречи');
      } finally {
        setLeavingId((prev) => (prev === meetingId ? null : prev));
      }
    },
    [onLeaveMeeting, showToast],
  );

  const handleInstallOnPc = async () => {
    setSttBusy(true);
    setSttNotice(null);
    try {
      const catalog = await onDownloadSttModel('gigaam-v4');
      setSttCatalog(catalog);
      const gigaam = catalog.models.find((m) => m.id === 'gigaam-v4');
      const active = Boolean(
        catalog.runtime_downloading ||
          catalog.engine_state === 'downloading' ||
          catalog.engine_state === 'loading' ||
          catalog.models.some((m) => m.downloading),
      );
      if (gigaam?.error || catalog.engine_error) {
        setSttNotice({
          kind: 'err',
          text: gigaam?.error || catalog.engine_error || 'Не удалось загрузить локальную модель распознавания речи.',
        });
        setSttBusy(false);
        return;
      }
      if (catalog.engine_state === 'ready' || (gigaam?.installed && !active)) {
        await onProbeHealth().catch(() => {});
        setSttNotice({ kind: 'ok', text: 'Локальная модель установлена и готова к работе.' });
        setSttBusy(false);
      }
    } catch (err) {
      const text =
        err instanceof CallegaApiError && (err.status === 404 || err.status === 405)
          ? 'Загрузка локальной модели не поддерживается текущей версией службы Callega. Обновите службу или подключите облако в Настройках.'
          : err instanceof Error && err.message
            ? err.message
            : 'Не удалось загрузить локальную модель распознавания речи на ПК.';
      setSttNotice({ kind: 'err', text });
      setSttBusy(false);
    }
  };

  const handleLaunch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitLockRef.current) return;
    const validation = validateMeetingUrl(urlInput);
    if (!validation.valid || !validation.normalizedUrl) {
      setLaunchError({
        text: validation.error || 'Вставьте корректную ссылку на Google Meet или Яндекс Телемост.',
      });
      return;
    }
    const botProfileId = selectedProfileId || pickDefaultProfileId(profiles);
    if (!botProfileId) {
      setLaunchError({ text: 'Создайте или выберите профиль бота.' });
      return;
    }

    submitLockRef.current = true;
    setJoining(true);
    setLaunchError(null);
    try {
      const req: JoinMeetingRequest = {
        url: validation.normalizedUrl,
        bot_profile_id: botProfileId,
        auto_reply: launchMode === 'live_voice',
        activation_override: launchMode === 'live_voice' ? 'open' : 'off',
        save_participant_wavs: false,
        language: 'ru',
      };
      await onJoinMeeting(req);
      setUrlInput('');
      showToast('ok', 'Бот подключается к встрече');
    } catch (err) {
      if (err instanceof CallegaApiError) {
        const dupBot =
          err.code === 'duplicate_meeting'
            ? bots.find((b) => b.url === validation.normalizedUrl)
            : undefined;
        setLaunchError({
          text: formatConflictError(err.code, err.message),
          duplicateMeetingId: dupBot?.id,
        });
      } else {
        setLaunchError({
          text: err instanceof Error ? err.message : 'Не удалось подключить бота к встрече.',
        });
      }
    } finally {
      setJoining(false);
      submitLockRef.current = false;
    }
  };

  const showOnboarding = !sttReady && !demoPreviewActive;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {viewMode === 'detail' && detailMeeting ? (
        <MeetingDetailView
          meeting={detailMeeting}
          meetingTitle={resolveMeetingTitle(
            detailMeeting.title,
            detailMeeting.url,
            detailMeeting.platform,
          )}
          profile={
            profiles.find((p) => p.profile.id === detailMeeting.bot_profile_id)?.profile ?? null
          }
          utterances={utterancesByMeeting[detailMeeting.id] ?? []}
          screens={screensByMeeting[detailMeeting.id] ?? []}
          summary={summariesByMeeting[detailMeeting.id] ?? null}
          dialogue={dialogueByMeeting[detailMeeting.id] ?? 'idle'}
          voiceSnapshot={voiceSnapshotsByMeeting[detailMeeting.id] ?? null}
          voicePresets={voicePresets}
          detailTab={detailTab}
          onSelectDetailTab={setDetailTab}
          generatingSummary={generatingSummaryFor === detailMeeting.id}
          summaryError={summaryError}
          copiedTranscript={copiedId === detailMeeting.id}
          toast={toast}
          onBackHome={() => setViewMode('home')}
          onOpenBotSettings={(botId) => setEditingBotId(botId)}
          onOpenSettings={onOpenSettings}
          onEnsureSummary={() => void ensureSummary(detailMeeting.id)}
          onGenerateSummary={() => void triggerSummary(detailMeeting.id)}
          onCopyTranscript={() => void handleQuickCopyMeeting(detailMeeting.id)}
          onLeaveMeeting={() => onLeaveMeeting(detailMeeting.id)}
          onSay={(text) => onSay(detailMeeting.id, text)}
          onUpdateMeetingVoice={(cfg, suspended) =>
            onUpdateMeetingVoice(detailMeeting.id, cfg, suspended)
          }
          onVoiceStop={() => onVoiceStop(detailMeeting.id)}
          onVoiceResumeOutput={() => onVoiceResumeOutput(detailMeeting.id)}
          onCaptureScreen={() => onCaptureScreen(detailMeeting.id)}
          onShowToast={showToast}
        />
      ) : (
        <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-7 sm:py-8">
          <div className="mx-auto flex w-full max-w-[920px] flex-col gap-6">
            {/* Demo preview notice */}
            {demoPreviewActive && (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-[12px] px-4 py-2.5 text-[12px]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  boxShadow: 'var(--ring-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                <span className="inline-flex items-center gap-2">
                  <span
                    className="v2-dot"
                    style={{ backgroundColor: 'var(--status-warn-dot)' }}
                  />
                  Демонстрационный режим — показаны примеры встреч и AI-сводок
                </span>
                <button
                  type="button"
                  onClick={onExitDemo}
                  className="cursor-pointer border-0 bg-transparent text-[12px] font-medium underline underline-offset-4"
                  style={{ color: 'var(--text-primary)' }}
                >
                  Выйти из демо
                </button>
              </div>
            )}

            {/* Step 1 onboarding banner when STT is not ready */}
            {showOnboarding && (
              <section
                className="flex flex-col gap-3 rounded-[14px] p-4 sm:flex-row sm:items-center sm:justify-between sm:px-5"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-strong)',
                }}
              >
                <div className="min-w-0">
                  <h2
                    className="text-[14px] font-semibold"
                    style={{ letterSpacing: '-0.015em', color: 'var(--text-primary)' }}
                  >
                    Шаг 1 · Включите распознавание речи
                  </h2>
                  <p
                    className="mt-1 text-[12.5px] leading-relaxed"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {connectionMode === 'offline'
                      ? 'Служба Callega не подключена. Повторите подключение, настройте облако или откройте демо.'
                      : 'Локальная модель установится на ПК в один клик. Либо подключите облако в настройках.'}
                  </p>
                  {(sttBusy || sttDownloading) && (() => {
                    const gigaam = sttCatalog?.models.find((m) => m.id === 'gigaam-v4');
                    const isRuntime = Boolean(sttCatalog?.runtime_downloading);
                    const isLoading = !isRuntime && sttCatalog?.engine_state === 'loading';
                    const pct = isRuntime
                      ? Math.max(0, Math.min(100, Math.round(sttCatalog?.runtime_progress_pct ?? 0)))
                      : Math.max(0, Math.min(100, Math.round(gigaam?.download_progress_pct ?? 0)));
                    const dlMb = Math.round((gigaam?.downloaded_bytes ?? 0) / (1024 * 1024));
                    const totMb = gigaam?.total_bytes
                      ? Math.round(gigaam.total_bytes / (1024 * 1024))
                      : (gigaam?.size_mb ?? 243);
                    const progressLabel = isRuntime
                      ? `Загружаем движок… ${pct}%`
                      : isLoading
                        ? 'Запускаем GigaAM v4 на ПК…'
                        : `Устанавливаем GigaAM v4 на ПК… ${pct}% (${dlMb} / ${totMb} МБ)`;
                    const indeterminate = isLoading || (!isRuntime && pct === 0 && dlMb === 0);
                    return (
                      <div className="mt-2.5 max-w-[440px]">
                        <div
                          className="font-mono-tabular text-[12px]"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {progressLabel}
                        </div>
                        <div className="v3-progress-track mt-1.5">
                          <div
                            className="v3-progress-fill"
                            data-indeterminate={indeterminate ? 'true' : 'false'}
                            style={{ width: `${Math.max(4, pct)}%` }}
                          />
                        </div>
                      </div>
                    );
                  })()}
                  {sttNotice && !sttBusy && !sttDownloading && (
                    <p
                      className="mt-1.5 text-[12px]"
                      style={{
                        color:
                          sttNotice.kind === 'ok'
                            ? 'var(--status-live-text)'
                            : 'var(--status-danger-text)',
                      }}
                    >
                      {sttNotice.text}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {connectionMode === 'offline' ? (
                    <>
                      <button
                        type="button"
                        onClick={onReconnect}
                        className="btn-primary inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px]"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        Повторить
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenSettings('speech')}
                        className="btn-secondary h-9 px-3.5 text-[12.5px]"
                      >
                        Облако
                      </button>
                      <button
                        type="button"
                        onClick={onEnterDemo}
                        className="btn-secondary h-9 px-3.5 text-[12.5px]"
                      >
                        Демо
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={sttBusy || sttDownloading}
                        onClick={() => void handleInstallOnPc()}
                        className="btn-primary inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px]"
                      >
                        <Download className="h-3.5 w-3.5" />
                        {sttBusy || sttDownloading ? 'Устанавливаем…' : 'Включить на ПК'}
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenSettings('speech')}
                        className="btn-secondary h-9 px-3.5 text-[12.5px]"
                      >
                        Облако
                      </button>
                    </>
                  )}
                </div>
              </section>
            )}

            {/* Hero launch card + inline bot strip */}
            <section
              className="flex flex-col gap-3.5 rounded-[16px] p-4 sm:p-5"
              style={{
                backgroundColor: 'var(--bg-panel)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h1
                  className="text-[15px] font-semibold"
                  style={{ letterSpacing: '-0.02em', color: 'var(--text-primary)' }}
                >
                  {showOnboarding
                    ? 'Шаг 2 · Вставьте ссылку на встречу'
                    : 'Подключить бота к встрече'}
                </h1>
                <button
                  type="button"
                  onClick={() => onOpenSettings('speech')}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border-0 px-2.5 py-1 text-[11.5px] transition-opacity hover:opacity-90"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    boxShadow: 'var(--ring-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                  title={`Настройки распознавания речи (${sttSummaryText})`}
                >
                  <span
                    className="v2-dot"
                    style={{
                      backgroundColor: sttReady
                        ? 'var(--status-live-dot)'
                        : 'var(--status-warn-dot)',
                    }}
                  />
                  {sttReady
                    ? 'Распознавание речи: готово'
                    : demoPreviewActive
                      ? 'Локальная модель · Демо'
                      : sttBusy || sttDownloading
                        ? 'Загружаем локальную модель…'
                        : 'Распознавание речи не настроено'}
                </button>
              </div>

              {/* Minimal launch bar: URL + 2-mode pill + Primary CTA */}
              <form onSubmit={handleLaunch} noValidate className="v2-cmd-bar flex-wrap sm:flex-nowrap">
                <input
                  type="url"
                  value={urlInput}
                  onChange={(e) => {
                    setUrlInput(e.target.value);
                    if (launchError) setLaunchError(null);
                  }}
                  placeholder="https://meet.google.com/... или https://telemost.yandex.ru/..."
                  aria-label="Ссылка на встречу"
                  className="min-w-[180px] flex-1 border-0 bg-transparent text-[13.5px] outline-none placeholder:text-[var(--text-muted)]"
                  style={{ color: 'var(--text-primary)' }}
                />
                <div className="v2-seg shrink-0" role="group" aria-label="Режим бота">
                  <button
                    type="button"
                    data-active={launchMode === 'record_only' ? 'true' : 'false'}
                    onClick={() => setLaunchMode('record_only')}
                  >
                    Транскрибация
                  </button>
                  <button
                    type="button"
                    data-active={launchMode === 'live_voice' ? 'true' : 'false'}
                    onClick={() => setLaunchMode('live_voice')}
                    className="inline-flex items-center gap-1.5"
                  >
                    <span
                      className="v2-dot"
                      style={{
                        width: 6,
                        height: 6,
                        backgroundColor:
                          launchMode === 'live_voice'
                            ? 'var(--status-live-dot)'
                            : 'var(--text-muted)',
                      }}
                    />
                    LIVE
                  </button>
                </div>
                <button
                  type="submit"
                  disabled={joining}
                  className="btn-primary inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[9px] px-4 text-[13px]"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  {joining ? 'Подключаем…' : 'Записать'}
                </button>
              </form>

              {launchError && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[9px] px-3 py-2 text-[12px]"
                  style={{
                    backgroundColor: 'var(--status-danger-bg)',
                    color: 'var(--status-danger-text)',
                    boxShadow: '0 0 0 1px var(--status-danger-border)',
                  }}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    {launchError.text}
                  </span>
                  {launchError.duplicateMeetingId && (
                    <button
                      type="button"
                      onClick={() =>
                        openMeetingDetail(launchError.duplicateMeetingId!, 'transcript')
                      }
                      className="cursor-pointer border-0 bg-transparent text-[12px] font-medium underline underline-offset-4"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      Открыть встречу
                    </button>
                  )}
                </div>
              )}

              {/* Inline bot strip right on Главная (replaces separate Профили tab) */}
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <span
                  className="mr-0.5 text-[12px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Бот:
                </span>
                {profiles.map((item) => {
                  const p = item.profile;
                  const botName = p.display_name || p.name;
                  const selected = p.id === selectedProfileId;
                  return (
                    <div
                      key={p.id}
                      className="v4-bot-chip"
                      data-selected={selected ? 'true' : 'false'}
                    >
                      <button
                        type="button"
                        onClick={() => setSelectedProfileId(p.id)}
                        aria-pressed={selected}
                        className="inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-inherit"
                      >
                        <BotAvatar botId={p.id} name={botName} size={22} phase="idle" />
                        <span className="max-w-[150px] truncate font-medium">{botName}</span>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingBotId(p.id);
                        }}
                        className="v4-bot-gear"
                        title={`Настроить бота ${botName}`}
                        aria-label={`Настроить бота ${botName}`}
                      >
                        <Settings className="h-3 w-3" />
                      </button>
                    </div>
                  );
                })}

                <button
                  type="button"
                  onClick={() => setCreatorOpen(true)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-transparent px-3 py-1.5 text-[12px] transition-colors hover:text-[var(--text-primary)]"
                  style={{
                    border: '1px dashed var(--border-strong)',
                    color: 'var(--text-muted)',
                  }}
                >
                  <Plus className="h-3.5 w-3.5" />
                  Новый бот
                </button>
              </div>
            </section>

            {/* Toast feedback on Home */}
            {toast && (
              <div
                role="status"
                className="rounded-[10px] px-3.5 py-2 text-[12px]"
                style={{
                  backgroundColor:
                    toast.kind === 'ok' ? 'var(--status-live-bg)' : 'var(--status-danger-bg)',
                  color:
                    toast.kind === 'ok' ? 'var(--status-live-text)' : 'var(--status-danger-text)',
                  border:
                    toast.kind === 'ok'
                      ? '1px solid var(--status-live-border)'
                      : '1px solid var(--status-danger-border)',
                }}
              >
                {toast.text}
              </div>
            )}

            {/* Active bots in chats */}
            <section className="flex flex-col gap-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
                <h2
                  className="text-[12px] font-semibold uppercase tracking-[0.06em]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Активные боты в чатах{activeBots.length > 0 ? ` · ${activeBots.length}` : ''}
                </h2>
                {activeBots.length > 0 && (
                  <span className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    Нажмите на встречу, чтобы открыть текст или AI-сводку
                  </span>
                )}
              </div>

              {activeBots.length === 0 ? (
                <div
                  className="rounded-[14px] px-5 py-7 text-center text-[13px]"
                  style={{
                    backgroundColor: 'var(--bg-panel)',
                    border: '1px dashed var(--border-subtle)',
                    color: 'var(--text-muted)',
                  }}
                >
                  <div
                    className="mb-1 text-[14px] font-medium"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    Пока нет активных ботов в чатах
                  </div>
                  <p className="mx-auto max-w-[480px] text-[12.5px] leading-relaxed">
                    Вставьте ссылку выше — бот сам зайдёт на созвон, покажет участников и соберёт
                    расшифровку.
                  </p>
                  {!demoPreviewActive && (
                    <button
                      type="button"
                      onClick={onEnterDemo}
                      className="btn-secondary mt-3 h-8 px-3 text-[12px]"
                    >
                      Посмотреть пример встречи
                    </button>
                  )}
                </div>
              ) : (
                <div className="flex flex-col gap-2.5">
                  {activeBots.map((bot) => {
                    const botProfile =
                      profiles.find((p) => p.profile.id === bot.bot_profile_id)?.profile ?? null;
                    const botName =
                      botProfile?.display_name || botProfile?.name || bot.bot_profile_id;
                    const vSnap = voiceSnapshotsByMeeting[bot.id] ?? null;
                    const dialogue = dialogueByMeeting[bot.id] ?? 'idle';
                    const liveMode = isMeetingLiveMode(vSnap, dialogue);
                    const utterances = utterancesByMeeting[bot.id] ?? [];
                    const participantNames = collectParticipantNames(bot.participants, utterances);
                    const chatTitle = resolveMeetingTitle(bot.title, bot.url, bot.platform);
                    const avatarPhase = meetingToAvatarPhase(bot.status, dialogue, vSnap?.stage);
                    const timerText = formatElapsedTimer(bot.started_at, nowMs);

                    return (
                      <div
                        key={bot.id}
                        onClick={() => openMeetingDetail(bot.id, 'transcript')}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            openMeetingDetail(bot.id, 'transcript');
                          }
                        }}
                        className={`v4-call-card flex cursor-pointer flex-col gap-3 sm:flex-row sm:items-center sm:justify-between ${
                          liveMode ? 'live' : ''
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-3.5">
                          <BotAvatar
                            botId={bot.bot_profile_id}
                            name={botName}
                            size={38}
                            framed
                            phase={avatarPhase}
                            showStatusDot
                          />
                          <div className="flex min-w-0 flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className="truncate text-[14.5px] font-semibold"
                                style={{ letterSpacing: '-0.015em', color: 'var(--text-primary)' }}
                              >
                                {chatTitle}
                              </span>
                              <span
                                className="rounded-[6px] px-2 py-0.5 text-[11px]"
                                style={{
                                  backgroundColor: 'var(--bg-surface)',
                                  border: '1px solid var(--border-subtle)',
                                  color: 'var(--text-secondary)',
                                }}
                              >
                                Бот: {botName}
                              </span>
                              {liveMode ? (
                                <span
                                  className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold"
                                  style={{
                                    backgroundColor: 'var(--status-live-bg)',
                                    color: 'var(--status-live-text)',
                                    border: '1px solid var(--status-live-border)',
                                  }}
                                >
                                  <span
                                    className="v2-dot"
                                    style={{
                                      width: 6,
                                      height: 6,
                                      backgroundColor: 'var(--status-live-dot)',
                                    }}
                                  />
                                  LIVE
                                </span>
                              ) : (
                                <span
                                  className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                                  style={{
                                    backgroundColor: 'var(--bg-surface)',
                                    color: 'var(--text-secondary)',
                                    border: '1px solid var(--border-subtle)',
                                  }}
                                >
                                  Транскрибация
                                </span>
                              )}
                              <span
                                className="font-mono-tabular text-[12px]"
                                style={{ color: 'var(--text-muted)' }}
                              >
                                {timerText}
                              </span>
                            </div>
                            <div
                              className="flex flex-wrap items-center gap-2 text-[12px]"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              <span className="inline-flex items-center gap-1.5">
                                <Users
                                  className="h-3.5 w-3.5 shrink-0"
                                  style={{ color: 'var(--text-muted)' }}
                                />
                                <span className="truncate">
                                  {formatParticipantsSummary(participantNames)}
                                </span>
                              </span>
                              <span style={{ color: 'var(--text-muted)' }}>
                                · {platformDisplayName(bot.platform)}
                              </span>
                            </div>
                          </div>
                        </div>

                        <div
                          className="flex shrink-0 flex-wrap items-center gap-1.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={() => openMeetingDetail(bot.id, 'transcript')}
                            className="btn-secondary h-8 px-2.5 text-[12px]"
                          >
                            Открыть
                          </button>
                          <button
                            type="button"
                            onClick={() => openMeetingDetail(bot.id, 'summary', true)}
                            className="btn-secondary inline-flex h-8 items-center gap-1 px-2.5 text-[12px]"
                            title="Открыть или собрать AI-сводку"
                          >
                            ✨ AI-сводка
                          </button>
                          {botProfile && (
                            <button
                              type="button"
                              onClick={() => setEditingBotId(botProfile.id)}
                              className="icon-btn h-8 w-8"
                              title={`Настроить бота ${botName}`}
                              aria-label={`Настроить бота ${botName}`}
                            >
                              <Settings className="h-3.5 w-3.5" />
                            </button>
                          )}
                          {confirmLeaveId === bot.id ? (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                disabled={leavingId === bot.id}
                                onClick={() => void handleQuickLeave(bot.id)}
                                className="btn-danger h-8 px-2.5 text-[11.5px]"
                              >
                                {leavingId === bot.id ? 'Выходим…' : 'Выйти?'}
                              </button>
                              <button
                                type="button"
                                disabled={leavingId === bot.id}
                                onClick={() => setConfirmLeaveId(null)}
                                className="btn-ghost h-8 px-2 text-[11.5px]"
                              >
                                Отмена
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={leavingId === bot.id}
                              onClick={() => setConfirmLeaveId(bot.id)}
                              className="danger-icon h-8 w-8"
                              title="Вывести бота из встречи"
                              aria-label="Вывести бота из встречи"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Recent recordings right on Главная (replaces История tab) */}
            {recentMeetings.length > 0 && (
              <section className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
                  <h2
                    className="text-[12px] font-semibold uppercase tracking-[0.06em]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Недавние записи
                  </h2>
                  <span className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    Нажмите на строку, чтобы открыть запись
                  </span>
                </div>

                <div className="flex flex-col gap-2">
                  {recentMeetings.slice(0, 12).map((m) => {
                    const title = resolveMeetingTitle(m.title, m.url, m.platform);
                    const dateStr = formatRecentDate(m.started_at);
                    const duration = formatDurationLabel(m.started_at, m.ended_at);
                    const cachedUtterances = utterancesByMeeting[m.id] ?? [];
                    const participants = collectParticipantNames(m.participants, cachedUtterances);
                    const metaParts = [dateStr];
                    if (duration) metaParts.push(duration);
                    if (participants.length > 0) {
                      metaParts.push(`${participants.length} уч.`);
                    }
                    if (m.utterance_count > 0) {
                      metaParts.push(`${m.utterance_count} репл.`);
                    }
                    const hasSummary = Boolean(summariesByMeeting[m.id]);
                    const isError = m.status === 'error';

                    return (
                      <div
                        key={m.id}
                        onClick={() => openMeetingDetail(m.id, 'transcript')}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            openMeetingDetail(m.id, 'transcript');
                          }
                        }}
                        className="flex min-h-[54px] cursor-pointer flex-col justify-center gap-2 rounded-[12px] px-4 py-2.5 transition-colors hover:border-[var(--border-strong)] sm:flex-row sm:items-center sm:justify-between"
                        style={{
                          backgroundColor: 'var(--bg-panel)',
                          border: '1px solid var(--border-subtle)',
                        }}
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                          <span
                            className="truncate text-[13.5px] font-medium"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {title}
                          </span>
                          <span
                            className="shrink-0 rounded-full px-2 py-0.5 text-[10.5px]"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              border: '1px solid var(--border-subtle)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            {platformDisplayName(m.platform)}
                          </span>
                          {isError && (
                            <span
                              className="shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                              style={{
                                backgroundColor: 'var(--status-danger-bg)',
                                color: 'var(--status-danger-text)',
                                border: '1px solid var(--status-danger-border)',
                              }}
                            >
                              Ошибка
                            </span>
                          )}
                          <span
                            className="font-mono-tabular text-[12px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {metaParts.filter(Boolean).join(' · ')}
                          </span>
                        </div>

                        <div
                          className="flex shrink-0 items-center gap-1.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={() => openMeetingDetail(m.id, 'summary', true)}
                            className="btn-secondary inline-flex h-7 items-center gap-1 px-2.5 text-[11.5px]"
                            title="Открыть AI-сводку по этой записи"
                          >
                            ✨ AI-сводка
                            {hasSummary && (
                              <span
                                className="v2-dot"
                                style={{
                                  width: 5,
                                  height: 5,
                                  backgroundColor: 'var(--status-live-dot)',
                                }}
                              />
                            )}
                          </button>
                          <ExportShareMenu
                            title={title}
                            filename={`callega-${m.id}`}
                            utterances={cachedUtterances.length > 0 ? cachedUtterances : undefined}
                            summary={summariesByMeeting[m.id] ?? null}
                            onLoadUtterances={() => onLoadTranscript(m.id)}
                            compact
                            onFeedback={(msg) => showToast('ok', msg)}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        </div>
      )}

      {/* Per-bot settings modal (opened via ⚙ on chips, active cards, or detail header) */}
      <BotSettingsModal
        profile={editingProfile}
        voicePresets={voicePresets}
        hermesStatus={hermesStatus}
        isOfflineDemo={isOfflineDemo}
        onClose={handleCloseBotSettings}
        onSavedToast={(msg) => showToast('ok', msg)}
        onSaveProfile={onSaveProfile}
        onDeleteProfile={onDeleteProfile}
        onRefreshHermesStatus={onRefreshHermesStatus}
        onCreateHermesBinding={onCreateHermesBinding}
        onRevokeHermesBinding={onRevokeHermesBinding}
      />

      {/* Hermes-style new bot creator modal (opened via + Новый бот) */}
      <BotCreatorModal
        open={creatorOpen}
        voicePresets={voicePresets}
        existingProfiles={profiles}
        isOfflineDemo={isOfflineDemo}
        onClose={handleCloseCreator}
        onSaveProfile={onSaveProfile}
        onCreated={(created) => {
          setSelectedProfileId(created.id);
          showToast('ok', `Бот «${created.display_name || created.name}» создан`);
        }}
      />
    </div>
  );
}
