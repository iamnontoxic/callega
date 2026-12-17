import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Download,
  FileText,
  Link2,
  Mic,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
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
  SpeakerLevel,
  SttModelsCatalogResponse,
  TranscriptSearchHit,
  Utterance,
  VoiceActivationMode,
  VoiceModeConfig,
  VoicePresetDescriptor,
} from '../api/types';
import { copyTextUniversal } from '../api/tauriBridge';
import type { BotAvatarPhase } from '../utils/botAvatar';
import {
  deriveLiveNotesFromUtterances,
  enrichMeetingSummary,
  loadActionChecks,
} from '../utils/briefingEnricher';
import {
  downloadHtmlFile,
  formatClock,
  formatNotionBriefing,
  formatStandaloneHtmlReport,
  formatSummaryBriefingMarkdown,
  formatTelegramDigest,
  formatTranscriptMarkdown,
  formatTranscriptPlain,
} from '../utils/exportShare';
import { platformDisplayName, validateMeetingUrl } from '../utils/urlValidation';
import { detectVoicePresetId, formatConflictError, presetLabel } from '../utils/voicePresets';
import { BotAvatar } from './BotAvatar';
import { BotCreatorModal } from './BotCreatorModal';
import { BotSettingsModal } from './BotSettingsModal';
import { ExportShareMenu } from './ExportShareMenu';
import type { DetailWorkspaceLayout } from './LivePresenceHeader';
import { MeetingCommandPalette } from './MeetingCommandPalette';
import { MeetingDetailView, type DetailTab } from './MeetingDetailView';
import type { SettingsTabId } from './SettingsDrawer';

type LaunchSimpleMode = 'record_only' | 'live_voice';

const HISTORY_PAGE_SIZE = 12;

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

function meetingToAvatarPhase(
  status: MeetingStatus,
  dialogue?: DialogueState,
  voiceSnap?: MeetingVoiceSnapshot | null,
): BotAvatarPhase {
  if (status === 'error') return 'error';
  const voiceStage = voiceSnap?.stage;
  if (dialogue === 'speaking' || voiceStage === 'speaking') return 'speaking';
  if (
    dialogue === 'thinking' ||
    voiceStage === 'generating' ||
    voiceStage === 'waiting_floor' ||
    status === 'joining' ||
    status === 'lobby'
  ) {
    return 'thinking';
  }
  if (status === 'in_call') {
    return isMeetingLiveMode(voiceSnap, dialogue) ? 'listening' : 'recording';
  }
  if (dialogue === 'listening' || voiceStage === 'listening') return 'listening';
  return 'idle';
}

function liveStatusChipMeta(status: MeetingStatus): {
  label: string;
  bg: string;
  color: string;
  border: string;
  dotColor: string;
  pulse?: boolean;
} {
  switch (status) {
    case 'joining':
      return {
        label: 'Подключаемся…',
        bg: 'var(--status-warn-bg)',
        color: 'var(--status-warn-text)',
        border: 'var(--status-warn-border)',
        dotColor: 'var(--status-warn-dot)',
        pulse: true,
      };
    case 'lobby':
      return {
        label: 'Ждём допуска в лобби',
        bg: 'var(--status-warn-bg)',
        color: 'var(--status-warn-text)',
        border: 'var(--status-warn-border)',
        dotColor: 'var(--status-warn-dot)',
        pulse: true,
      };
    case 'in_call':
      return {
        label: 'В звонке',
        bg: 'var(--status-live-bg)',
        color: 'var(--status-live-text)',
        border: 'var(--status-live-border)',
        dotColor: 'var(--status-live-dot)',
        pulse: true,
      };
    case 'leaving':
      return {
        label: 'Завершаем…',
        bg: 'var(--bg-surface)',
        color: 'var(--text-secondary)',
        border: 'var(--border-subtle)',
        dotColor: 'var(--text-muted)',
      };
    case 'error':
      return {
        label: 'Ошибка',
        bg: 'var(--status-danger-bg)',
        color: 'var(--status-danger-text)',
        border: 'var(--status-danger-border)',
        dotColor: 'var(--status-danger-dot)',
      };
    default:
      return {
        label: 'Завершена',
        bg: 'var(--bg-surface)',
        color: 'var(--text-secondary)',
        border: 'var(--border-subtle)',
        dotColor: 'var(--text-muted)',
      };
  }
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

export interface FarmWorkspaceProps {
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
  onSaveServiceConfig?: (cfg: ServiceConfig) => Promise<void>;
  onDownloadSttModel: (modelId: string) => Promise<SttModelsCatalogResponse>;
  onInstallLocalStt?: (includeTts: boolean) => Promise<InstallProvisionStatus>;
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
  // Optional Wave 2 contract props
  loadingMeetingId?: string | null;
  speakerLevelsByMeeting?: Record<string, SpeakerLevel[]>;
  onSearchTranscripts?: (query: string) => Promise<TranscriptSearchHit[]>;
  commandPaletteOpen?: boolean;
  onCommandPaletteOpenChange?: (open: boolean) => void;
  theme?: 'dark' | 'light';
  onToggleTheme?: () => void;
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
  loadingMeetingId = null,
  speakerLevelsByMeeting = {},
  onSearchTranscripts,
  commandPaletteOpen: controlledPaletteOpen,
  onCommandPaletteOpenChange,
  theme,
  onToggleTheme,
}: FarmWorkspaceProps) {
  void _onSaveServiceConfig;
  void _onInstallLocalStt;

  const [viewMode, setViewMode] = useState<'home' | 'detail'>('home');
  const [detailTab, setDetailTab] = useState<DetailTab>('transcript');
  const [detailLayout, setDetailLayout] = useState<DetailWorkspaceLayout | undefined>(undefined);
  const [jumpTarget, setJumpTarget] = useState<{ utteranceId: number; nonce: number } | null>(null);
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
  const creatorTriggerRef = useRef<HTMLButtonElement | null>(null);
  const botSettingsTriggerRef = useRef<HTMLElement | null>(null);

  const [generatingSummaryFor, setGeneratingSummaryFor] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [leavingId, setLeavingId] = useState<string | null>(null);
  const [confirmLeaveId, setConfirmLeaveId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const toastTimerRef = useRef<number | null>(null);

  // History search & pagination (migrated from deleted HistoryAuditView.tsx)
  const [historyQuery, setHistoryQuery] = useState('');
  const [historyVisibleCount, setHistoryVisibleCount] = useState(HISTORY_PAGE_SIZE);
  const [ftsHits, setFtsHits] = useState<TranscriptSearchHit[]>([]);
  const [ftsSearching, setFtsSearching] = useState(false);

  // Command palette (controlled or uncontrolled)
  const [internalPaletteOpen, setInternalPaletteOpen] = useState(false);
  const paletteOpen = controlledPaletteOpen ?? internalPaletteOpen;
  const setPaletteOpen = useCallback(
    (open: boolean) => {
      setInternalPaletteOpen(open);
      onCommandPaletteOpenChange?.(open);
    },
    [onCommandPaletteOpenChange],
  );

  const showToast = useCallback((kind: 'ok' | 'err', text: string) => {
    setToast({ kind, text });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Global Ctrl+K / Cmd+K shortcut for Command Palette (single authoritative listener; disabled when another modal is open)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
        const isK = e.key.toLowerCase() === 'k' || e.code === 'KeyK';
        if (!isK) return;
        if (creatorOpen || editingBotId) return;
        const openDialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
        if (!paletteOpen && openDialogs.length > 0) return;
        e.preventDefault();
        setPaletteOpen(!paletteOpen);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [paletteOpen, setPaletteOpen, creatorOpen, editingBotId]);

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

  const selectedProfile = useMemo(
    () => profiles.find((p) => p.profile.id === selectedProfileId)?.profile ?? profiles[0]?.profile ?? null,
    [profiles, selectedProfileId],
  );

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

  // Reset pagination when search query changes
  useEffect(() => {
    setHistoryVisibleCount(HISTORY_PAGE_SIZE);
  }, [historyQuery]);

  // Debounced live FTS5 transcript search when connected
  useEffect(() => {
    const q = historyQuery.trim();
    if (!onSearchTranscripts || connectionMode !== 'connected' || demoPreviewActive || q.length < 2) {
      setFtsHits([]);
      setFtsSearching(false);
      return;
    }
    let cancelled = false;
    setFtsSearching(true);
    const timer = window.setTimeout(() => {
      void onSearchTranscripts(q)
        .then((hits) => {
          if (!cancelled) setFtsHits(hits.slice(0, 12));
        })
        .catch(() => {
          if (!cancelled) setFtsHits([]);
        })
        .finally(() => {
          if (!cancelled) setFtsSearching(false);
        });
    }, 240);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [historyQuery, onSearchTranscripts, connectionMode, demoPreviewActive]);

  const filteredRecentMeetings = useMemo(() => {
    const q = historyQuery.trim().toLowerCase();
    if (!q) return recentMeetings;
    const ftsMeetingIds = new Set(ftsHits.map((h) => h.utterance.meeting_id));
    return recentMeetings.filter((m) => {
      if (ftsMeetingIds.has(m.id)) return true;
      const title = resolveMeetingTitle(m.title, m.url, m.platform).toLowerCase();
      if (title.includes(q)) return true;
      if (platformDisplayName(m.platform).toLowerCase().includes(q)) return true;
      const cachedUtts = utterancesByMeeting[m.id] ?? [];
      if (collectParticipantNames(m.participants, cachedUtts).some((n) => n.toLowerCase().includes(q))) {
        return true;
      }
      if (cachedUtts.some((u) => u.text.toLowerCase().includes(q) || u.speaker.toLowerCase().includes(q))) {
        return true;
      }
      const sum = summariesByMeeting[m.id];
      if (sum && sum.executive_summary.toLowerCase().includes(q)) return true;
      return false;
    });
  }, [recentMeetings, historyQuery, ftsHits, utterancesByMeeting, summariesByMeeting]);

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

  // Check if a local STT download is already in progress when onboarding is visible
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
            text: gigaam?.error || next.engine_error || 'Не удалось установить модель речи.',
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
    return serviceConfig.stt.model || 'Локальная модель';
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

  const isDetailVisible = viewMode === 'detail' && Boolean(detailMeeting);

  useEffect(() => {
    onDetailOpenChange?.(isDetailVisible);
  }, [isDetailVisible, onDetailOpenChange]);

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
    (
      meetingId: string,
      tab: DetailTab = 'transcript',
      autoEnsureSummary = false,
      utteranceId?: number,
    ) => {
      onSelectMeeting(meetingId);
      setDetailTab(tab);
      setDetailLayout(undefined);
      setSummaryError(null);
      setViewMode('detail');
      if (utteranceId != null) {
        setJumpTarget({ utteranceId, nonce: Date.now() });
      } else {
        setJumpTarget(null);
      }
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
          text:
            gigaam?.error ||
            catalog.engine_error ||
            'Не удалось загрузить локальную модель распознавания речи.',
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
          ? 'Загрузка локальной модели не поддерживается текущей версией службы. Обновите службу или подключите облако в Настройках.'
          : err instanceof Error && err.message
            ? err.message
            : 'Не удалось загрузить локальную модель распознавания речи на ПК.';
      setSttNotice({ kind: 'err', text });
      setSttBusy(false);
    }
  };

  // P0 FE-005: Reset launchMode to record_only on success; respect profile wake_phrase vs open
  const handleLaunch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitLockRef.current || connectionMode === 'connecting') return;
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

    const targetProfile =
      profiles.find((p) => p.profile.id === botProfileId)?.profile ?? selectedProfile;
    const liveActivation: VoiceActivationMode =
      targetProfile?.voice_config?.activation === 'open' ? 'open' : 'wake_phrase';

    submitLockRef.current = true;
    setJoining(true);
    setLaunchError(null);
    try {
      const req: JoinMeetingRequest = {
        url: validation.normalizedUrl,
        bot_profile_id: botProfileId,
        auto_reply: launchMode === 'live_voice',
        activation_override: launchMode === 'live_voice' ? liveActivation : 'off',
        save_participant_wavs: false,
        language: 'ru',
      };
      await onJoinMeeting(req);
      setUrlInput('');
      setLaunchMode('record_only');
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

  // Export handler for Command Palette quick actions
  const handlePaletteExport = useCallback(
    async (fmt: 'markdown' | 'notion' | 'telegram' | 'html') => {
      if (!detailMeeting) return;
      const title = resolveMeetingTitle(detailMeeting.title, detailMeeting.url, detailMeeting.platform);
      const utts = utterancesByMeeting[detailMeeting.id] ?? [];
      const scrs = screensByMeeting[detailMeeting.id] ?? [];
      const sum = summariesByMeeting[detailMeeting.id] ?? null;
      const effective = sum
        ? enrichMeetingSummary(sum, utts)
        : deriveLiveNotesFromUtterances(detailMeeting.id, utts, scrs);
      const checks = loadActionChecks(detailMeeting.id);

      if (fmt === 'html') {
        const html = formatStandaloneHtmlReport(title, effective, utts, scrs, checks);
        downloadHtmlFile(`callega-${detailMeeting.id}`, html);
        showToast('ok', 'Скачан HTML-отчёт');
        return;
      }
      const text =
        fmt === 'markdown'
          ? effective
            ? formatSummaryBriefingMarkdown(title, effective, checks)
            : formatTranscriptMarkdown(title, utts, null, checks)
          : fmt === 'notion'
            ? effective
              ? formatNotionBriefing(title, effective, utts, checks)
              : formatTranscriptMarkdown(title, utts, null, checks)
            : effective
              ? formatTelegramDigest(title, effective, checks)
              : formatTranscriptPlain(utts).slice(0, 3950);
      const ok = await copyTextUniversal(text);
      showToast(ok ? 'ok' : 'err', ok ? 'Скопировано в буфер обмена' : 'Не удалось скопировать');
    },
    [detailMeeting, utterancesByMeeting, screensByMeeting, summariesByMeeting, showToast],
  );

  const handleToggleTheme = useCallback(() => {
    if (onToggleTheme) {
      onToggleTheme();
      return;
    }
    if (typeof document === 'undefined') return;
    const current = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    const next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try {
      window.localStorage.setItem('callega_theme', next);
    } catch {
      // ignore storage restrictions
    }
  }, [onToggleTheme]);

  // FE-030: Don't flash onboarding banner while initial connection check is in flight
  const showOnboarding = !sttReady && !demoPreviewActive && connectionMode !== 'connecting';

  const selectedProfileActivation = selectedProfile?.voice_config?.activation;
  const selectedProfileWakePhrase = selectedProfile?.voice_config?.wake_phrases?.[0]?.trim();
  const launchModeHint =
    launchMode === 'record_only'
      ? 'Бот войдёт без звука, запишет расшифровку и соберёт AI-сводку.'
      : selectedProfileActivation === 'open'
        ? 'Бот подключится с голосом и будет свободно участвовать в диалоге.'
        : selectedProfileWakePhrase
          ? `Бот ответит голосом, когда к нему обратятся по имени («${selectedProfileWakePhrase}»).`
          : 'Бот подключится с голосом и будет отвечать при обращении по имени.';

  const launchCtaLabel =
    connectionMode === 'connecting'
      ? 'Подключаемся…'
      : joining
        ? 'Подключаем…'
        : launchMode === 'live_voice'
          ? 'Подключить с голосом'
          : 'Подключить бота';

  const paletteMeetings = useMemo(() => {
    const list: Array<{
      id: string;
      title: string;
      platform: MeetingSession['platform'];
      status: MeetingSession['status'];
      started_at: string;
    }> = [];
    const seen = new Set<string>();
    for (const b of activeBots) {
      seen.add(b.id);
      list.push({
        id: b.id,
        title: resolveMeetingTitle(b.title, b.url, b.platform),
        platform: b.platform,
        status: b.status,
        started_at: b.started_at,
      });
    }
    for (const m of recentMeetings) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      list.push({
        id: m.id,
        title: resolveMeetingTitle(m.title, m.url, m.platform),
        platform: m.platform,
        status: m.status,
        started_at: m.started_at,
      });
    }
    return list;
  }, [activeBots, recentMeetings]);

  const detailMeetingTitle = detailMeeting
    ? resolveMeetingTitle(detailMeeting.title, detailMeeting.url, detailMeeting.platform)
    : '';

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      {isDetailVisible && detailMeeting ? (
        <MeetingDetailView
          meeting={detailMeeting}
          meetingTitle={detailMeetingTitle}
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
          onOpenBotSettings={(botId) => {
            botSettingsTriggerRef.current = document.activeElement as HTMLElement | null;
            setEditingBotId(botId);
          }}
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
          speakerLevels={speakerLevelsByMeeting[detailMeeting.id] ?? []}
          loadingTranscript={loadingMeetingId === detailMeeting.id}
          onOpenCommandPalette={() => setPaletteOpen(true)}
          workspaceLayout={detailLayout}
          onChangeWorkspaceLayout={setDetailLayout}
          jumpTarget={jumpTarget}
        />
      ) : (
        <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-7 sm:py-8">
          <div className="mx-auto flex w-full max-w-[920px] flex-col gap-6">
            {/* Demo preview notice */}
            {demoPreviewActive && (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-[12px] px-4 py-2.5 text-[12.5px]"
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
                  className="min-h-[32px] cursor-pointer border-0 bg-transparent px-1 text-[12.5px] font-medium underline underline-offset-4"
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
                    className="mt-1 text-[13px] leading-relaxed"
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
                        ? 'Запускаем модель распознавания на ПК…'
                        : `Устанавливаем локальную модель… ${pct}% (${dlMb} / ${totMb} МБ)`;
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
                  className="text-[15.5px] font-semibold"
                  style={{ letterSpacing: '-0.02em', color: 'var(--text-primary)' }}
                >
                  {showOnboarding
                    ? 'Шаг 2 · Вставьте ссылку на встречу'
                    : 'Подключить бота к встрече'}
                </h1>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setPaletteOpen(true)}
                    className="btn-secondary inline-flex h-8 items-center gap-1.5 px-2.5 text-[12px]"
                    title="Быстрый поиск и команды (Ctrl+K)"
                  >
                    <Search className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">Поиск</span>
                    <kbd
                      className="rounded px-1.5 py-0.5 font-mono text-[10px]"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        color: 'var(--text-secondary)',
                        border: '1px solid var(--border-strong)',
                      }}
                    >
                      Ctrl K
                    </kbd>
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenSettings('speech')}
                    className="inline-flex min-h-[32px] cursor-pointer items-center gap-1.5 rounded-full border-0 px-2.5 py-1 text-[11.5px] transition-opacity hover:opacity-90"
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
                      ? 'Распознавание: готово'
                      : demoPreviewActive
                        ? 'Распознавание · Демо'
                        : connectionMode === 'connecting'
                          ? 'Проверяем службу…'
                          : sttBusy || sttDownloading
                            ? 'Загружаем модель…'
                            : 'Распознавание не настроено'}
                  </button>
                </div>
              </div>

              {/* Launch bar: 390px-safe stacked layout -> single row on sm+ (P1-05, FE-005, P1-04) */}
              <form onSubmit={handleLaunch} noValidate className="flex flex-col gap-2.5">
                <div
                  className="flex flex-col gap-2 rounded-[12px] p-2 sm:flex-row sm:items-center"
                  style={{
                    backgroundColor: 'var(--bg-input)',
                    boxShadow: 'var(--ring-std)',
                  }}
                >
                  <div className="flex min-h-[42px] min-w-0 flex-1 items-center gap-2 px-2">
                    <Link2
                      className="h-4 w-4 shrink-0"
                      style={{ color: 'var(--text-muted)' }}
                      aria-hidden="true"
                    />
                    <input
                      type="url"
                      value={urlInput}
                      onChange={(e) => {
                        setUrlInput(e.target.value);
                        if (launchError) setLaunchError(null);
                      }}
                      placeholder="https://meet.google.com/... или https://telemost.yandex.ru/..."
                      aria-label="Ссылка на встречу"
                      className="min-w-0 flex-1 border-0 bg-transparent text-[13.5px] outline-none placeholder:text-[var(--text-muted)]"
                      style={{ color: 'var(--text-primary)' }}
                    />
                  </div>

                  <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:flex-nowrap">
                    <div
                      className="v2-seg flex flex-1 shrink-0 sm:flex-none"
                      role="group"
                      aria-label="Режим подключения бота"
                    >
                      <button
                        type="button"
                        aria-pressed={launchMode === 'record_only'}
                        data-active={launchMode === 'record_only' ? 'true' : 'false'}
                        onClick={() => setLaunchMode('record_only')}
                        className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 sm:flex-none"
                      >
                        {launchMode === 'record_only' && (
                          <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        )}
                        Только запись
                      </button>
                      <button
                        type="button"
                        aria-pressed={launchMode === 'live_voice'}
                        data-active={launchMode === 'live_voice' ? 'true' : 'false'}
                        onClick={() => setLaunchMode('live_voice')}
                        className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 sm:flex-none"
                      >
                        {launchMode === 'live_voice' ? (
                          <Check
                            className="h-3.5 w-3.5 shrink-0"
                            style={{ color: 'var(--status-live-dot)' }}
                            aria-hidden="true"
                          />
                        ) : (
                          <Mic className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        )}
                        С голосом
                      </button>
                    </div>

                    <button
                      type="submit"
                      disabled={joining || connectionMode === 'connecting'}
                      className="btn-primary inline-flex min-h-[42px] w-full shrink-0 items-center justify-center gap-1.5 rounded-[9px] px-4 text-[13px] sm:w-auto"
                    >
                      <Play className="h-3.5 w-3.5 fill-current" />
                      {launchCtaLabel}
                    </button>
                  </div>
                </div>

                {/* Clear 1-line mode explanation (13px, FE-005) */}
                <p className="px-1 text-[13px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
                  {launchModeHint}
                </p>
              </form>

              {launchError && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[9px] px-3 py-2 text-[12.5px]"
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
                      className="cursor-pointer border-0 bg-transparent text-[12.5px] font-medium underline underline-offset-4"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      Открыть встречу
                    </button>
                  )}
                </div>
              )}

              {/* Inline bot strip with MCP indicator & voice preset tooltip (FE-031) */}
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <span className="mr-0.5 text-[12px]" style={{ color: 'var(--text-muted)' }}>
                  Бот:
                </span>
                {profiles.map((item) => {
                  const p = item.profile;
                  const botName = p.display_name || p.name;
                  const selected = p.id === selectedProfileId;
                  const isHermes = p.mode === 'hermes_connected';
                  const presetText = presetLabel(detectVoicePresetId(p.voice_config));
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
                        title={`${botName} · ${presetText}${isHermes ? ' · Hermes MCP' : ''}`}
                        className="inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-inherit"
                      >
                        <BotAvatar botId={p.id} name={botName} size={22} phase="idle" />
                        <span className="max-w-[140px] truncate font-medium">{botName}</span>
                        {isHermes && (
                          <span
                            className="rounded px-1 py-0.5 font-mono text-[9.5px] font-semibold"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              color: 'var(--text-muted)',
                              border: '1px solid var(--border-subtle)',
                            }}
                          >
                            MCP
                          </span>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          botSettingsTriggerRef.current = e.currentTarget;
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
                  ref={creatorTriggerRef}
                  type="button"
                  onClick={() => setCreatorOpen(true)}
                  className="inline-flex min-h-[34px] cursor-pointer items-center gap-1 rounded-full bg-transparent px-3 py-1.5 text-[12px] transition-colors hover:text-[var(--text-primary)]"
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

            {/* Active bots in calls */}
            <section className="flex flex-col gap-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
                <h2
                  className="text-[12px] font-semibold uppercase tracking-[0.06em]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Активные встречи{activeBots.length > 0 ? ` · ${activeBots.length}` : ''}
                </h2>
                {activeBots.length > 0 && (
                  <span className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    Откройте карточку для живого конспекта и расшифровки
                  </span>
                )}
              </div>

              {activeBots.length === 0 ? (
                /* Purposeful refined empty state (P2-01) */
                <div
                  className="flex flex-col gap-5 rounded-[16px] px-5 py-7"
                  style={{
                    backgroundColor: 'var(--bg-panel)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <div className="flex flex-col items-center text-center">
                    <div
                      className="text-[15px] font-semibold"
                      style={{ letterSpacing: '-0.015em', color: 'var(--text-primary)' }}
                    >
                      Готово к первой встрече
                    </div>
                    <p
                      className="mt-1 max-w-[500px] text-[13px] leading-relaxed"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      Вставьте ссылку на Google Meet или Яндекс Телемост выше — Callega войдёт в
                      звонок, соберёт живой конспект и сохранит слайды.
                    </p>
                    {!demoPreviewActive && (
                      <button
                        type="button"
                        onClick={onEnterDemo}
                        className="btn-secondary mt-3.5 inline-flex min-h-[38px] items-center gap-1.5 px-4 text-[12.5px]"
                      >
                        <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                        Посмотреть демо
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    {[
                      {
                        step: '01',
                        title: 'Google Meet и Телемост',
                        desc: 'Тихая запись по умолчанию или живое голосовое участие по имени.',
                      },
                      {
                        step: '02',
                        title: 'Живой конспект в эфире',
                        desc: 'Главы с таймкодами, решения, чек-лист задач и дословные цитаты.',
                      },
                      {
                        step: '03',
                        title: 'Экспорт в 1 клик',
                        desc: 'Копируйте отчёты в Notion, Markdown, Telegram или автономный HTML.',
                      },
                    ].map((card) => (
                      <div
                        key={card.step}
                        className="rounded-[12px] p-3.5"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-subtle)',
                        }}
                      >
                        <span
                          className="font-mono-tabular text-[11px] font-medium"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {card.step}
                        </span>
                        <div
                          className="mt-1 text-[13px] font-medium"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {card.title}
                        </div>
                        <p
                          className="mt-1 text-[12px] leading-relaxed"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {card.desc}
                        </p>
                      </div>
                    ))}
                  </div>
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
                    const avatarPhase = meetingToAvatarPhase(bot.status, dialogue, vSnap);
                    const timerText = formatElapsedTimer(bot.started_at, nowMs);
                    const statusChip = liveStatusChipMeta(bot.status);
                    const botLevels = speakerLevelsByMeeting[bot.id] ?? [];
                    const botAudioLevel = botLevels.reduce((acc, s) => Math.max(acc, s.rms || 0), 0);

                    /* FE-006: Semantic <article> with stretched-link primary button + sibling z-10 actions */
                    return (
                      <article
                        key={bot.id}
                        className={`v4-call-card relative flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between ${
                          bot.status === 'in_call' && liveMode ? 'live' : ''
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-3.5">
                          <BotAvatar
                            botId={bot.bot_profile_id}
                            name={botName}
                            size={38}
                            framed
                            phase={avatarPhase}
                            audioLevel={botAudioLevel}
                            showStatusDot
                          />
                          <div className="flex min-w-0 flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={() => openMeetingDetail(bot.id, 'transcript')}
                                className="cursor-pointer truncate border-0 bg-transparent p-0 text-left text-[14.5px] font-semibold after:absolute after:inset-0"
                                style={{ letterSpacing: '-0.015em', color: 'var(--text-primary)' }}
                              >
                                {chatTitle}
                              </button>
                              <span
                                className="rounded-[6px] px-2 py-0.5 text-[11px]"
                                style={{
                                  backgroundColor: 'var(--bg-surface)',
                                  border: '1px solid var(--border-subtle)',
                                  color: 'var(--text-secondary)',
                                }}
                              >
                                {botName}
                              </span>
                              {/* FE-027: Distinct Russian status badge (never label lobby as LIVE!) */}
                              <span
                                className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium"
                                style={{
                                  backgroundColor: statusChip.bg,
                                  color: statusChip.color,
                                  border: `1px solid ${statusChip.border}`,
                                }}
                              >
                                <span
                                  className={`v2-dot ${statusChip.pulse ? 'animate-pulse' : ''}`}
                                  style={{
                                    width: 6,
                                    height: 6,
                                    backgroundColor: statusChip.dotColor,
                                  }}
                                />
                                {statusChip.label}
                              </span>
                              {bot.status === 'in_call' && (
                                <span
                                  className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                                  style={{
                                    backgroundColor: 'var(--bg-surface)',
                                    color: 'var(--text-secondary)',
                                    border: '1px solid var(--border-subtle)',
                                  }}
                                >
                                  {liveMode ? 'С голосом' : 'Запись'}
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

                        <div className="relative z-10 flex shrink-0 flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => openMeetingDetail(bot.id, 'transcript')}
                            className="btn-secondary h-9 px-3 text-[12px]"
                          >
                            Открыть
                          </button>
                          <button
                            type="button"
                            onClick={() => openMeetingDetail(bot.id, 'summary', true)}
                            className="btn-secondary inline-flex h-9 items-center gap-1.5 px-3 text-[12px]"
                            title="Открыть или собрать AI-сводку"
                          >
                            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                            AI-сводка
                          </button>
                          {botProfile && (
                            <button
                              type="button"
                              onClick={(e) => {
                                botSettingsTriggerRef.current = e.currentTarget;
                                setEditingBotId(botProfile.id);
                              }}
                              className="icon-btn h-9 w-9"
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
                                className="btn-danger h-9 px-2.5 text-[12px]"
                              >
                                {leavingId === bot.id ? 'Выходим…' : 'Выйти?'}
                              </button>
                              <button
                                type="button"
                                disabled={leavingId === bot.id}
                                onClick={() => setConfirmLeaveId(null)}
                                className="btn-ghost h-9 px-2 text-[12px]"
                              >
                                Отмена
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={leavingId === bot.id}
                              onClick={() => setConfirmLeaveId(bot.id)}
                              className="danger-icon h-9 w-9"
                              title="Вывести бота из встречи"
                              aria-label="Вывести бота из встречи"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Recent recordings with inline search (client + FTS5) & pagination (FE-028) */}
            {recentMeetings.length > 0 && (
              <section className="flex flex-col gap-3">
                <div className="flex flex-col gap-2 px-0.5 sm:flex-row sm:items-center sm:justify-between">
                  <h2
                    className="text-[12px] font-semibold uppercase tracking-[0.06em]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Недавние записи · {filteredRecentMeetings.length}
                  </h2>
                  <div
                    className="flex w-full items-center gap-2 rounded-[9px] px-2.5 py-1.5 sm:w-[280px]"
                    style={{
                      backgroundColor: 'var(--bg-input)',
                      boxShadow: 'var(--ring-subtle)',
                    }}
                  >
                    <Search className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
                    <input
                      type="search"
                      value={historyQuery}
                      onChange={(e) => setHistoryQuery(e.target.value)}
                      placeholder="Поиск по записям и репликам…"
                      aria-label="Поиск по истории встреч"
                      className="min-w-0 flex-1 border-0 bg-transparent text-[12.5px] outline-none placeholder:text-[var(--text-muted)]"
                      style={{ color: 'var(--text-primary)' }}
                    />
                    {historyQuery && (
                      <button
                        type="button"
                        onClick={() => setHistoryQuery('')}
                        className="icon-btn h-6 w-6"
                        aria-label="Сбросить поиск по истории"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Live FTS5 utterance hits when searching connected daemon */}
                {historyQuery.trim().length >= 2 && (ftsSearching || ftsHits.length > 0) && (
                  <div
                    className="flex flex-col gap-1.5 rounded-[12px] p-3"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <div
                      className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-[0.06em]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <span>Совпадения в расшифровках</span>
                      {ftsSearching && <span>Поиск…</span>}
                    </div>
                    {ftsHits.slice(0, 5).map((hit) => {
                      const u = hit.utterance;
                      const m = meetingsHistory.find((item) => item.id === u.meeting_id);
                      const mTitle = m
                        ? resolveMeetingTitle(m.title, m.url, m.platform)
                        : u.meeting_id;
                      return (
                        <button
                          key={`${u.meeting_id}-${u.id}`}
                          type="button"
                          onClick={() => openMeetingDetail(u.meeting_id, 'transcript', false, u.id)}
                          className="flex w-full cursor-pointer items-start justify-between gap-2 rounded-[8px] border-0 bg-transparent px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
                        >
                          <div className="min-w-0 flex-1">
                            <div
                              className="truncate text-[12px] font-medium"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {u.speaker} · {mTitle}
                            </div>
                            <div
                              className="line-clamp-1 text-[12px]"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {u.text}
                            </div>
                          </div>
                          <span
                            className="font-mono-tabular shrink-0 rounded px-1.5 py-0.5 text-[10.5px]"
                            style={{
                              backgroundColor: 'var(--bg-panel)',
                              color: 'var(--text-muted)',
                              border: '1px solid var(--border-subtle)',
                            }}
                          >
                            {formatClock(u.start_ms)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {filteredRecentMeetings.length === 0 ? (
                  <div
                    className="rounded-[12px] px-4 py-6 text-center text-[13px]"
                    style={{
                      backgroundColor: 'var(--bg-panel)',
                      border: '1px dashed var(--border-subtle)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    По запросу «{historyQuery}» записей не найдено.
                  </div>
                ) : (
                  <>
                    <div className="flex flex-col gap-2">
                      {filteredRecentMeetings.slice(0, historyVisibleCount).map((m) => {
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

                        /* FE-006: Semantic <article> with stretched-link title button + sibling actions */
                        return (
                          <article
                            key={m.id}
                            className="relative flex min-h-[56px] flex-col justify-center gap-2 rounded-[12px] px-4 py-2.5 transition-colors hover:border-[var(--border-strong)] sm:flex-row sm:items-center sm:justify-between"
                            style={{
                              backgroundColor: 'var(--bg-panel)',
                              border: '1px solid var(--border-subtle)',
                            }}
                          >
                            <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                              <button
                                type="button"
                                onClick={() => openMeetingDetail(m.id, 'transcript')}
                                className="cursor-pointer truncate border-0 bg-transparent p-0 text-left text-[13.5px] font-medium after:absolute after:inset-0"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                {title}
                              </button>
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

                            <div className="relative z-10 flex shrink-0 items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => openMeetingDetail(m.id, 'summary', true)}
                                className="btn-secondary inline-flex h-8 items-center gap-1.5 px-2.5 text-[12px]"
                                title="Открыть AI-сводку по этой записи"
                              >
                                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                                AI-сводка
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
                                screens={screensByMeeting[m.id]}
                                onLoadUtterances={() => onLoadTranscript(m.id)}
                                compact
                                onFeedback={(msg) => showToast('ok', msg)}
                              />
                            </div>
                          </article>
                        );
                      })}
                    </div>

                    {filteredRecentMeetings.length > historyVisibleCount && (
                      <div className="flex justify-center pt-1">
                        <button
                          type="button"
                          onClick={() =>
                            setHistoryVisibleCount((c) => c + HISTORY_PAGE_SIZE)
                          }
                          className="btn-secondary inline-flex min-h-[38px] items-center gap-1.5 px-4 text-[12.5px]"
                        >
                          <FileText className="h-3.5 w-3.5" />
                          Показать ещё ({filteredRecentMeetings.length - historyVisibleCount})
                        </button>
                      </div>
                    )}
                  </>
                )}
              </section>
            )}
          </div>
        </div>
      )}

      {/* Fixed Floating Snackbar Toast (FE-029) */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed bottom-5 left-1/2 z-[45] max-w-[92vw] -translate-x-1/2 rounded-full px-4 py-2 text-[12.5px] font-medium"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            color:
              toast.kind === 'ok' ? 'var(--text-primary)' : 'var(--status-danger-text)',
            boxShadow: 'var(--ring-strong), var(--shadow-card)',
          }}
        >
          <span className="inline-flex items-center gap-2">
            <span
              className="v2-dot shrink-0"
              style={{
                backgroundColor:
                  toast.kind === 'ok'
                    ? 'var(--status-live-dot)'
                    : 'var(--status-danger-dot)',
              }}
            />
            {toast.text}
          </span>
        </div>
      )}

      {/* Global Ctrl+K Command Palette */}
      <MeetingCommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        activeMeeting={isDetailVisible ? detailMeeting : null}
        activeMeetingTitle={detailMeetingTitle}
        isDetailOpen={isDetailVisible}
        isActiveCall={Boolean(isDetailVisible && detailMeeting && isActiveStatus(detailMeeting.status))}
        workspaceLayout={detailLayout}
        meetings={paletteMeetings}
        utterancesByMeeting={utterancesByMeeting}
        summariesByMeeting={summariesByMeeting}
        onSearchTranscripts={
          connectionMode === 'connected' && !demoPreviewActive ? onSearchTranscripts : undefined
        }
        onSelectMeeting={(mid, uttId) => openMeetingDetail(mid, 'transcript', false, uttId)}
        onChangeLayout={(layout) => setDetailLayout(layout)}
        onBackHome={() => setViewMode('home')}
        onOpenSettings={() => onOpenSettings('speech')}
        onCreateBot={() => setCreatorOpen(true)}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        onQuickExport={(fmt) => void handlePaletteExport(fmt)}
        onStopSpeech={
          detailMeeting ? () => void onVoiceStop(detailMeeting.id) : undefined
        }
        onCaptureScreen={
          detailMeeting ? () => void onCaptureScreen(detailMeeting.id) : undefined
        }
        onGenerateSummary={
          detailMeeting ? () => void triggerSummary(detailMeeting.id) : undefined
        }
      />

      {/* Per-bot settings modal */}
      <BotSettingsModal
        profile={editingProfile}
        voicePresets={voicePresets}
        hermesStatus={hermesStatus}
        isOfflineDemo={isOfflineDemo}
        returnFocusTo={botSettingsTriggerRef}
        onClose={handleCloseBotSettings}
        onSavedToast={(msg) => showToast('ok', msg)}
        onSaveProfile={onSaveProfile}
        onDeleteProfile={onDeleteProfile}
        onRefreshHermesStatus={onRefreshHermesStatus}
        onCreateHermesBinding={onCreateHermesBinding}
        onRevokeHermesBinding={onRevokeHermesBinding}
      />

      {/* New bot creator modal */}
      <BotCreatorModal
        open={creatorOpen}
        voicePresets={voicePresets}
        existingProfiles={profiles}
        isOfflineDemo={isOfflineDemo}
        returnFocusTo={creatorTriggerRef}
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
