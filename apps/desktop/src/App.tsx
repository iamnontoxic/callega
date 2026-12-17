import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CallegaApiError, CallegaEventStream, callegaClient } from './api/client';
import type {
  AgentAuditEntry,
  BotFarmStatus,
  BotProfile,
  BotProfileItem,
  ConnectionMode,
  CreateHermesBindingRequest,
  DaemonEvent,
  DialogueState,
  DictationConfigureRequest,
  DictationPrereqsReport,
  DictationSnapshot,
  DictationStateEvent,
  HermesBinding,
  HermesStatusResponse,
  InstallProvisionStatus,
  JoinMeetingRequest,
  McpSnippetsResponse,
  MeetingSession,
  MeetingSummary,
  MeetingVoiceSnapshot,
  RemotePairingResponse,
  ScreenFrame,
  ServiceConfig,
  ServiceHealthStatus,
  SpeakerLevel,
  SttModelsCatalogResponse,
  TranscriptSearchHit,
  Utterance,
  VoiceModeConfig,
  VoicePresetDescriptor,
} from './api/types';
import {
  dictationCancel,
  dictationCheckPrereqs,
  dictationConfigure,
  dictationDiscardPending,
  dictationGet,
  dictationRetryCopy,
  dictationStart,
  dictationStop,
  isTauriRuntime,
  listenDictationState,
  openWindowsMicSettings,
} from './api/tauriBridge';
import {
  DEMO_AUDIT,
  DEMO_BOT_PROFILES,
  DEMO_DIALOGUE_STATES,
  DEMO_FARM_BOTS,
  DEMO_HERMES_STATUS,
  DEMO_MCP_SNIPPETS,
  DEMO_MEETINGS_HISTORY,
  DEMO_SCREEN_MOCKUP_SVGS,
  DEMO_SCREENS,
  DEMO_SERVICE_CONFIG,
  DEMO_SERVICE_HEALTH,
  DEMO_SPEAKER_LEVELS,
  DEMO_STT_MODELS_CATALOG,
  DEMO_SUMMARIES,
  DEMO_UTTERANCES,
  DEMO_VOICE_SNAPSHOTS,
  OFFLINE_HERMES_STATUS,
} from './data/demoData';
import {
  CANONICAL_VOICE_PRESETS,
  createOnCallConfig,
  createOpenDialogueConfig,
  createQuietSecretaryConfig,
  formatConflictError,
} from './utils/voicePresets';
import {
  getDictationChimesEnabled,
  playDictationStartChime,
  playDictationStopChime,
  setDictationChimesEnabled,
} from './utils/audioFeedback';
import { TopHeader } from './components/TopHeader';
import { FarmWorkspace } from './components/FarmWorkspace';
import { SettingsDrawer, type SettingsTabId } from './components/SettingsDrawer';
import { DictationWidget } from './components/DictationWidget';
import { validateMeetingUrl } from './utils/urlValidation';

const DICTATION_CFG_STORAGE_KEY = 'callega_dictation_web_cfg_v1';

const INITIAL_LIVE_SERVICE_CONFIG: ServiceConfig = {
  stt: {
    mode: 'local_one_click',
    endpoint: null,
    model: 'gigaam-v4',
    language_omitted_for_gigaam: true,
  },
  tts: {
    mode: 'local_one_click',
    endpoint: null,
    voice: 'ru_m5',
  },
  llm: {
    endpoint: null,
    model: null,
    api_key: null,
    stream: true,
  },
};

function normalizeDictationErrorCode(code?: string | null): string | null {
  if (!code) return null;
  if (code === 'silence' || code === 'empty_result') return 'empty_speech';
  if (code === 'mic_permission') return 'mic_denied';
  return code;
}

function loadInitialDictationSnapshot(): DictationSnapshot {
  let savedAccelerator = 'Ctrl+Alt+D';
  let savedMode: DictationSnapshot['mode'] = 'hold';
  let savedAutoPaste = false;
  try {
    const raw = localStorage.getItem(DICTATION_CFG_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DictationConfigureRequest>;
      if (typeof parsed.accelerator === 'string' && parsed.accelerator.trim()) {
        savedAccelerator = parsed.accelerator.trim();
      }
      if (parsed.mode === 'hold' || parsed.mode === 'toggle') {
        savedMode = parsed.mode;
      }
      if (typeof parsed.autoPaste === 'boolean') {
        savedAutoPaste = parsed.autoPaste;
      }
    }
  } catch {
    // ignore malformed local config
  }
  return {
    enabled: false,
    accelerator: savedAccelerator,
    mode: savedMode,
    autoPaste: savedAutoPaste,
    registered: false,
    state: 'disabled',
    sessionId: null,
    seq: 0,
    elapsedMs: 0,
    level: null,
    errorCode: null,
    errorMessage: null,
    canRetryCopy: false,
    warningSecondsLeft: null,
  };
}

function searchUtteranceMap(
  map: Record<string, Utterance[]>,
  rawQuery: string,
  limit = 40,
): TranscriptSearchHit[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];
  const tokens = q.split(/\s+/).filter(Boolean);
  const hits: TranscriptSearchHit[] = [];
  for (const list of Object.values(map)) {
    for (const utterance of list) {
      const hayText = utterance.text.toLowerCase();
      const haySpeaker = utterance.speaker.toLowerCase();
      const exactIdx = hayText.indexOf(q);
      const allTokensMatch =
        exactIdx >= 0 || tokens.every((tok) => hayText.includes(tok) || haySpeaker.includes(tok));
      if (!allTokensMatch) continue;
      const rank = exactIdx >= 0 ? -(1000 - Math.min(900, exactIdx)) : -100;
      hits.push({
        utterance,
        snippet: utterance.text,
        rank,
      });
    }
  }
  hits.sort((a, b) => a.rank - b.rank || b.utterance.start_ms - a.utterance.start_ms);
  return hits.slice(0, limit);
}

export function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved = localStorage.getItem('callega_theme');
      return saved === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });
  const [homeResetNonce, setHomeResetNonce] = useState(0);
  const [detailViewOpen, setDetailViewOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTabId>('speech');
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const settingsTriggerRef = useRef<HTMLButtonElement | null>(null);

  const [connectionMode, setConnectionMode] = useState<ConnectionMode>('connecting');
  const [demoPreviewActive, setDemoPreviewActive] = useState(false);

  // Живое состояние (строго изолировано от демо-данных — пустое в офлайне, FE-003)
  const [farmBots, setFarmBots] = useState<BotFarmStatus[]>([]);
  const [meetingsHistory, setMeetingsHistory] = useState<MeetingSession[]>([]);
  const [profiles, setProfiles] = useState<BotProfileItem[]>([]);
  const [selectedMeetingId, setSelectedMeetingId] = useState<string | null>(null);
  const [loadingMeetingId, setLoadingMeetingId] = useState<string | null>(null);
  const [utterancesByMeeting, setUtterancesByMeeting] = useState<Record<string, Utterance[]>>({});
  const [screensByMeeting, setScreensByMeeting] = useState<Record<string, ScreenFrame[]>>({});
  const [summariesByMeeting, setSummariesByMeeting] = useState<Record<string, MeetingSummary>>({});
  const [dialogueByMeeting, setDialogueByMeeting] = useState<Record<string, DialogueState>>({});
  const [speakerLevelsByMeeting, setSpeakerLevelsByMeeting] = useState<
    Record<string, SpeakerLevel[]>
  >({});
  const [serviceConfig, setServiceConfig] = useState<ServiceConfig>(INITIAL_LIVE_SERVICE_CONFIG);
  const [serviceHealth, setServiceHealth] = useState<ServiceHealthStatus[]>([]);
  const [voicePresets, setVoicePresets] = useState<VoicePresetDescriptor[]>(CANONICAL_VOICE_PRESETS);
  const [voiceSnapshotsByMeeting, setVoiceSnapshotsByMeeting] =
    useState<Record<string, MeetingVoiceSnapshot>>({});
  const [hermesStatus, setHermesStatus] = useState<HermesStatusResponse>(OFFLINE_HERMES_STATUS);

  // Изолированное состояние Demo Preview (мутации в демо никогда не трогают реальную службу, FE-003)
  const [demoFarmBots, setDemoFarmBots] = useState<BotFarmStatus[]>(DEMO_FARM_BOTS);
  const [demoMeetingsHistory, setDemoMeetingsHistory] =
    useState<MeetingSession[]>(DEMO_MEETINGS_HISTORY);
  const [demoProfiles, setDemoProfiles] = useState<BotProfileItem[]>(DEMO_BOT_PROFILES);
  const [demoServiceConfig, setDemoServiceConfig] = useState<ServiceConfig>(DEMO_SERVICE_CONFIG);
  const [demoHermesStatus, setDemoHermesStatus] =
    useState<HermesStatusResponse>(DEMO_HERMES_STATUS);
  const [demoSelectedMeetingId, setDemoSelectedMeetingId] = useState<string | null>(
    DEMO_FARM_BOTS[0]?.id ?? null,
  );
  const [demoUtterances, setDemoUtterances] =
    useState<Record<string, Utterance[]>>(DEMO_UTTERANCES);
  const [demoScreens, setDemoScreens] = useState<Record<string, ScreenFrame[]>>(DEMO_SCREENS);
  const [demoSummaries, setDemoSummaries] =
    useState<Record<string, MeetingSummary>>(DEMO_SUMMARIES);
  const [demoDialogue, setDemoDialogue] =
    useState<Record<string, DialogueState>>(DEMO_DIALOGUE_STATES);
  const [demoVoiceSnapshots, setDemoVoiceSnapshots] =
    useState<Record<string, MeetingVoiceSnapshot>>(DEMO_VOICE_SNAPSHOTS);

  // Быстрая локальная диктовка (нативный контроллер Tauri)
  const [dictation, setDictation] = useState<DictationSnapshot>(loadInitialDictationSnapshot);
  const [dictationPrereqs, setDictationPrereqs] = useState<DictationPrereqsReport | null>(null);
  const [chimesEnabled, setChimesEnabled] = useState<boolean>(getDictationChimesEnabled);
  const [lastWebDictationText, setLastWebDictationText] = useState<string | null>(null);
  const prevDictationStateRef = useRef(dictation.state);
  const dictationSeqRef = useRef(-1);
  const dictationSessionRef = useRef<string | null>(null);

  // Рефы для устранения гонок WS <-> REST (FE-002, FE-059) и троттлинга audio_levels (~10 Гц)
  const streamRef = useRef<CallegaEventStream | null>(null);
  const inFlightSyncRef = useRef<Promise<void> | null>(null);
  const syncReqIdRef = useRef(0);
  const loadDetailReqIdRef = useRef(0);
  const knownFarmIdsRef = useRef<Set<string>>(new Set());
  const knownHistoryIdsRef = useRef<Set<string>>(new Set());
  const externalMeetingsRefreshTimerRef = useRef<number | null>(null);
  const seenUtteranceKeysRef = useRef<Set<string>>(new Set());
  const seenScreenKeysRef = useRef<Set<string>>(new Set());
  const voiceSnapshotsRef = useRef<Record<string, MeetingVoiceSnapshot>>({});
  const inFlightVoiceFetchRef = useRef<Set<string>>(new Set());
  const hermesStatusRef = useRef<HermesStatusResponse>(OFFLINE_HERMES_STATUS);

  const pendingAudioLevelsRef = useRef<Record<string, SpeakerLevel[]>>({});
  const audioLevelsRafRef = useRef<number | null>(null);
  const audioLevelsTimerRef = useRef<number | null>(null);
  const lastAudioLevelsFlushMsRef = useRef(0);

  useEffect(() => {
    knownFarmIdsRef.current = new Set(farmBots.map((b) => b.id));
  }, [farmBots]);

  useEffect(() => {
    knownHistoryIdsRef.current = new Set(meetingsHistory.map((m) => m.id));
  }, [meetingsHistory]);

  useEffect(() => {
    voiceSnapshotsRef.current = voiceSnapshotsByMeeting;
  }, [voiceSnapshotsByMeeting]);

  useEffect(() => {
    hermesStatusRef.current = hermesStatus;
  }, [hermesStatus]);

  const handleCloseSettings = useCallback(() => setSettingsOpen(false), []);

  const openSettingsTab = useCallback((tab?: SettingsTabId) => {
    setCommandPaletteOpen(false);
    setSettingsInitialTab(tab ?? 'speech');
    setSettingsOpen(true);
  }, []);

  const handleSelectHome = useCallback(() => {
    setSettingsOpen(false);
    setCommandPaletteOpen(false);
    setDetailViewOpen(false);
    setHomeResetNonce((n) => n + 1);
  }, []);

  // Синхронизация data-theme и <meta name="theme-color"> (FE-053)
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('callega_theme', theme);
    } catch {
      // ignore storage errors
    }
    const themeColor = theme === 'light' ? '#F6F6F7' : '#0A0B0D';
    const metas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
    if (metas.length > 0) {
      metas.forEach((meta) => meta.setAttribute('content', themeColor));
    } else {
      const meta = document.createElement('meta');
      meta.setAttribute('name', 'theme-color');
      meta.setAttribute('content', themeColor);
      document.head.appendChild(meta);
    }
  }, [theme]);

  const handleToggleTheme = useCallback(() => {
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  }, []);

  const handleSetChimesEnabled = useCallback((enabled: boolean) => {
    setDictationChimesEnabled(enabled);
    setChimesEnabled(enabled);
  }, []);

  useEffect(() => {
    const prev = prevDictationStateRef.current;
    prevDictationStateRef.current = dictation.state;
    if (prev === dictation.state) return;
    if (dictation.state === 'recording') {
      playDictationStartChime();
    } else if (
      prev === 'recording' &&
      (dictation.state === 'transcribing' || dictation.state === 'copied')
    ) {
      playDictationStopChime();
    }
  }, [dictation.state]);

  const isDemoMode = demoPreviewActive;
  const isOfflineDemo = connectionMode !== 'connected';

  const clearPendingAudioLevelsSchedule = useCallback(() => {
    if (audioLevelsRafRef.current !== null) {
      window.cancelAnimationFrame(audioLevelsRafRef.current);
      audioLevelsRafRef.current = null;
    }
    if (audioLevelsTimerRef.current !== null) {
      window.clearTimeout(audioLevelsTimerRef.current);
      audioLevelsTimerRef.current = null;
    }
    pendingAudioLevelsRef.current = {};
  }, []);

  const scheduleAudioLevelsFlush = useCallback(() => {
    if (audioLevelsRafRef.current !== null || audioLevelsTimerRef.current !== null) {
      return;
    }
    const flush = () => {
      audioLevelsRafRef.current = null;
      audioLevelsTimerRef.current = null;
      lastAudioLevelsFlushMsRef.current = Date.now();
      const batch = pendingAudioLevelsRef.current;
      pendingAudioLevelsRef.current = {};
      if (Object.keys(batch).length === 0) return;
      setSpeakerLevelsByMeeting((prev) => ({ ...prev, ...batch }));
    };
    const elapsed = Date.now() - lastAudioLevelsFlushMsRef.current;
    const minIntervalMs = 100; // ~10 Hz
    if (elapsed >= minIntervalMs) {
      audioLevelsRafRef.current = window.requestAnimationFrame(flush);
    } else {
      audioLevelsTimerRef.current = window.setTimeout(() => {
        audioLevelsTimerRef.current = null;
        audioLevelsRafRef.current = window.requestAnimationFrame(flush);
      }, minIntervalMs - elapsed);
    }
  }, []);

  const scheduleExternalMeetingsRefresh = useCallback(() => {
    if (externalMeetingsRefreshTimerRef.current !== null) return;
    externalMeetingsRefreshTimerRef.current = window.setTimeout(() => {
      externalMeetingsRefreshTimerRef.current = null;
      void Promise.all([
        callegaClient.getFarmStatus(),
        callegaClient.listMeetings({ limit: 50 }),
      ])
        .then(([farmRes, meetingsRes]) => {
          knownFarmIdsRef.current = new Set(farmRes.bots.map((b) => b.id));
          knownHistoryIdsRef.current = new Set(meetingsRes.meetings.map((m) => m.id));
          setFarmBots(farmRes.bots);
          setMeetingsHistory(meetingsRes.meetings);
          setSelectedMeetingId(
            (prev) => prev ?? farmRes.bots[0]?.id ?? meetingsRes.meetings[0]?.id ?? null,
          );
        })
        .catch(() => {});
    }, 180);
  }, []);

  const fetchMissingMeetingVoice = useCallback((mid: string) => {
    if (inFlightVoiceFetchRef.current.has(mid)) return;
    inFlightVoiceFetchRef.current.add(mid);
    void callegaClient
      .getMeetingVoice(mid)
      .then((snap) => {
        voiceSnapshotsRef.current = { ...voiceSnapshotsRef.current, [mid]: snap };
        setVoiceSnapshotsByMeeting((prev) => ({ ...prev, [mid]: snap }));
      })
      .catch(() => {})
      .finally(() => {
        inFlightVoiceFetchRef.current.delete(mid);
      });
  }, []);

  // Загрузка снимка из реальной службы с дедупликацией параллельных вызовов (FE-002)
  const syncFromDaemon = useCallback((options?: { force?: boolean }): Promise<void> => {
    if (inFlightSyncRef.current && !options?.force) {
      return inFlightSyncRef.current;
    }
    const syncId = ++syncReqIdRef.current;
    const promise = (async () => {
      try {
        const health = await callegaClient.getHealth();
        if (syncReqIdRef.current !== syncId) return;
        streamRef.current?.noteDaemonEpoch(health.daemon_epoch);
        const [
          farmRes,
          meetingsRes,
          botsRes,
          cfgRes,
          healthRes,
          presetsRes,
          hermesRes,
        ] = await Promise.all([
          callegaClient.getFarmStatus(),
          callegaClient.listMeetings({ limit: 50 }),
          callegaClient.listBots(),
          callegaClient.getServiceConfig(),
          callegaClient.getServicesHealth(),
          callegaClient.getVoicePresets().catch(() => null),
          callegaClient.getHermesStatus().catch(() => null),
        ]);
        if (syncReqIdRef.current !== syncId) return;

        knownFarmIdsRef.current = new Set(farmRes.bots.map((b) => b.id));
        knownHistoryIdsRef.current = new Set(meetingsRes.meetings.map((m) => m.id));
        setConnectionMode('connected');
        setFarmBots(farmRes.bots);
        setMeetingsHistory(meetingsRes.meetings);
        setProfiles(botsRes.bots);
        setServiceConfig(cfgRes);
        setServiceHealth(healthRes.services);
        if (presetsRes && presetsRes.presets.length > 0) {
          setVoicePresets(presetsRes.presets);
        }
        if (hermesRes) {
          hermesStatusRef.current = hermesRes;
          setHermesStatus(hermesRes);
        }

        setSelectedMeetingId((prev) => {
          if (
            prev &&
            (farmRes.bots.some((b) => b.id === prev) ||
              meetingsRes.meetings.some((m) => m.id === prev))
          ) {
            return prev;
          }
          return farmRes.bots[0]?.id ?? meetingsRes.meetings[0]?.id ?? null;
        });
      } catch {
        if (syncReqIdRef.current === syncId) {
          setConnectionMode('offline');
        }
      } finally {
        if (syncReqIdRef.current === syncId) {
          inFlightSyncRef.current = null;
        }
      }
    })();
    inFlightSyncRef.current = promise;
    return promise;
  }, []);

  // Подгрузка деталей выбранной встречи при работе с реальной службой
  const loadMeetingDetails = useCallback(
    async (meetingId: string) => {
      if (connectionMode !== 'connected') return;
      const reqId = ++loadDetailReqIdRef.current;
      setLoadingMeetingId(meetingId);
      try {
        const [detailRes, trRes, scRes, voiceRes] = await Promise.all([
          callegaClient.getMeeting(meetingId),
          callegaClient.getTranscript(meetingId, { limit: 500 }),
          callegaClient.getScreens(meetingId, 60),
          callegaClient.getMeetingVoice(meetingId).catch(() => null),
        ]);
        for (const u of trRes.utterances) {
          seenUtteranceKeysRef.current.add(`${u.meeting_id}:${u.id}:${u.seq}`);
        }
        for (const f of scRes.screens) {
          seenScreenKeysRef.current.add(`${meetingId}:${f.frame_id}`);
        }
        setUtterancesByMeeting((prev) => {
          const existing = prev[meetingId] ?? [];
          if (existing.length === 0) {
            return { ...prev, [meetingId]: trRes.utterances };
          }
          const byKey = new Map<string, Utterance>();
          for (const u of trRes.utterances) {
            byKey.set(`${u.id}:${u.seq}`, u);
          }
          for (const u of existing) {
            const key = `${u.id}:${u.seq}`;
            if (!byKey.has(key)) byKey.set(key, u);
          }
          const merged = Array.from(byKey.values()).sort(
            (a, b) => a.seq - b.seq || a.start_ms - b.start_ms || a.id - b.id,
          );
          return { ...prev, [meetingId]: merged };
        });
        setScreensByMeeting((prev) => {
          const existing = prev[meetingId] ?? [];
          if (existing.length === 0) {
            return { ...prev, [meetingId]: scRes.screens };
          }
          const restIds = new Set(scRes.screens.map((f) => f.frame_id));
          const newerWsFrames = existing.filter((f) => !restIds.has(f.frame_id));
          return {
            ...prev,
            [meetingId]:
              newerWsFrames.length > 0 ? [...newerWsFrames, ...scRes.screens] : scRes.screens,
          };
        });
        if (detailRes.dialogue_state) {
          setDialogueByMeeting((prev) => ({
            ...prev,
            [meetingId]: prev[meetingId] ?? (detailRes.dialogue_state as DialogueState),
          }));
        }
        if (voiceRes) {
          const curSnap = voiceSnapshotsRef.current[meetingId];
          if (
            !curSnap ||
            voiceRes.effective_voice.voice_revision >= curSnap.effective_voice.voice_revision
          ) {
            voiceSnapshotsRef.current = { ...voiceSnapshotsRef.current, [meetingId]: voiceRes };
            setVoiceSnapshotsByMeeting((prev) => ({ ...prev, [meetingId]: voiceRes }));
          }
        }
        try {
          const sum = await callegaClient.getSummary(meetingId);
          setSummariesByMeeting((prev) => ({ ...prev, [meetingId]: sum }));
        } catch {
          // summary ещё не создан — штатное состояние
        }
      } catch {
        // игнорируем кратковременный сбой
      } finally {
        if (loadDetailReqIdRef.current === reqId) {
          setLoadingMeetingId((cur) => (cur === meetingId ? null : cur));
        }
      }
    },
    [connectionMode],
  );

  // Обработчик живых событий из WebSocket /ws/v1/events
  const handleDaemonEvent = useCallback(
    (event: DaemonEvent) => {
      const mid = event.meeting_id ?? undefined;
      const payload = event.payload;
      switch (payload.type) {
        case 'meeting_status': {
          if (!mid) break;
          const knownInFarm = knownFarmIdsRef.current.has(mid);
          const knownInHistory = knownHistoryIdsRef.current.has(mid);
          if (!knownInFarm || !knownInHistory || payload.status === 'ended') {
            scheduleExternalMeetingsRefresh();
          }
          setFarmBots((prev) =>
            prev.map((bot) =>
              bot.id === mid
                ? { ...bot, status: payload.status, participants: payload.participants }
                : bot,
            ),
          );
          setMeetingsHistory((prev) =>
            prev.map((m) =>
              m.id === mid
                ? { ...m, status: payload.status, participants: payload.participants }
                : m,
            ),
          );
          break;
        }
        case 'transcript_utterance': {
          const u = payload.utterance;
          const uKey = `${u.meeting_id}:${u.id}:${u.seq}`;
          if (seenUtteranceKeysRef.current.has(uKey)) {
            break;
          }
          seenUtteranceKeysRef.current.add(uKey);
          if (!knownFarmIdsRef.current.has(u.meeting_id)) {
            scheduleExternalMeetingsRefresh();
          }
          setUtterancesByMeeting((prev) => {
            const list = prev[u.meeting_id] ?? [];
            if (list.some((item) => item.id === u.id && item.seq === u.seq)) return prev;
            return { ...prev, [u.meeting_id]: [...list, u] };
          });
          setFarmBots((prev) =>
            prev.map((b) =>
              b.id === u.meeting_id ? { ...b, utterance_count: b.utterance_count + 1 } : b,
            ),
          );
          setMeetingsHistory((prev) =>
            prev.map((m) =>
              m.id === u.meeting_id ? { ...m, utterance_count: m.utterance_count + 1 } : m,
            ),
          );
          break;
        }
        case 'audio_levels': {
          if (!mid) break;
          pendingAudioLevelsRef.current[mid] = payload.levels;
          scheduleAudioLevelsFlush();
          break;
        }
        case 'screen_frame': {
          if (!mid) break;
          const sKey = `${mid}:${payload.frame.frame_id}`;
          if (seenScreenKeysRef.current.has(sKey)) {
            break;
          }
          seenScreenKeysRef.current.add(sKey);
          setScreensByMeeting((prev) => {
            const list = prev[mid] ?? [];
            if (list.some((f) => f.frame_id === payload.frame.frame_id)) return prev;
            return { ...prev, [mid]: [payload.frame, ...list] };
          });
          setFarmBots((prev) =>
            prev.map((b) => (b.id === mid ? { ...b, screen_count: b.screen_count + 1 } : b)),
          );
          setMeetingsHistory((prev) =>
            prev.map((m) => (m.id === mid ? { ...m, screen_count: m.screen_count + 1 } : m)),
          );
          break;
        }
        case 'dialogue_state': {
          if (!mid) break;
          setDialogueByMeeting((prev) => ({ ...prev, [mid]: payload.state }));
          break;
        }
        case 'agent_event': {
          break;
        }
        case 'service_health': {
          setServiceHealth((prev) => {
            const next = prev.filter((s) => s.service_id !== payload.service.service_id);
            return [...next, payload.service];
          });
          break;
        }
        case 'voice_state': {
          if (!mid) break;
          if (!voiceSnapshotsRef.current[mid]) {
            fetchMissingMeetingVoice(mid);
          } else {
            setVoiceSnapshotsByMeeting((prev) => {
              const existing = prev[mid];
              if (!existing) return prev;
              if (payload.voice_revision < existing.effective_voice.voice_revision) {
                return prev;
              }
              const updated: MeetingVoiceSnapshot = {
                ...existing,
                stage: payload.stage,
                reason: payload.reason ?? null,
                effective_voice: {
                  ...existing.effective_voice,
                  voice_revision: payload.voice_revision,
                },
              };
              voiceSnapshotsRef.current = { ...voiceSnapshotsRef.current, [mid]: updated };
              return { ...prev, [mid]: updated };
            });
          }
          const mappedDialogue: DialogueState =
            payload.stage === 'speaking'
              ? 'speaking'
              : payload.stage === 'listening' || payload.stage === 'collecting'
                ? 'listening'
                : payload.stage === 'generating' || payload.stage === 'waiting_floor'
                  ? 'thinking'
                  : payload.stage === 'interrupted'
                    ? 'barge_in'
                    : payload.stage === 'standby'
                      ? 'standby'
                      : 'idle';
          setDialogueByMeeting((prev) => ({ ...prev, [mid]: mappedDialogue }));
          break;
        }
        case 'floor_changed': {
          if (!mid) break;
          if (!voiceSnapshotsRef.current[mid]) {
            fetchMissingMeetingVoice(mid);
          } else {
            setVoiceSnapshotsByMeeting((prev) => {
              const existing = prev[mid];
              if (!existing) return prev;
              const updated: MeetingVoiceSnapshot = {
                ...existing,
                room_busy: payload.state !== 'free',
              };
              voiceSnapshotsRef.current = { ...voiceSnapshotsRef.current, [mid]: updated };
              return { ...prev, [mid]: updated };
            });
          }
          break;
        }
        case 'hermes_binding_status': {
          const hasMatch = hermesStatusRef.current.bindings.some(
            (b) => b.id === payload.binding_id,
          );
          if (hasMatch) {
            setHermesStatus((prev) => {
              const nextBindings = prev.bindings.map((b) =>
                b.id === payload.binding_id
                  ? {
                      ...b,
                      status: payload.status,
                      reason: payload.reason ?? null,
                      last_seen_at: payload.last_seen_at ?? b.last_seen_at,
                      updated_at: event.timestamp,
                    }
                  : b,
              );
              const next = { ...prev, bindings: nextBindings };
              hermesStatusRef.current = next;
              return next;
            });
          } else {
            void callegaClient
              .getHermesStatus()
              .then((fresh) => {
                hermesStatusRef.current = fresh;
                setHermesStatus(fresh);
              })
              .catch(() => {});
          }
          break;
        }
      }
    },
    [fetchMissingMeetingVoice, scheduleAudioLevelsFlush, scheduleExternalMeetingsRefresh],
  );

  const handleResyncNeeded = useCallback(
    (_reason: 'epoch_change' | 'lagged') => {
      seenUtteranceKeysRef.current.clear();
      seenScreenKeysRef.current.clear();
      voiceSnapshotsRef.current = {};
      inFlightVoiceFetchRef.current.clear();
      clearPendingAudioLevelsSchedule();
      setUtterancesByMeeting({});
      setScreensByMeeting({});
      setSummariesByMeeting({});
      setDialogueByMeeting({});
      setSpeakerLevelsByMeeting({});
      setVoiceSnapshotsByMeeting({});
      void syncFromDaemon({ force: true });
    },
    [clearPendingAudioLevelsSchedule, syncFromDaemon],
  );

  const handleReconnect = useCallback(() => {
    streamRef.current?.reconnectNow();
    void syncFromDaemon();
  }, [syncFromDaemon]);

  useEffect(() => {
    void syncFromDaemon();
    const stream = new CallegaEventStream(callegaClient.baseUrl, {
      onEvent: handleDaemonEvent,
      onStateChange: (state) => {
        setConnectionMode(state);
        if (state === 'connected') {
          void syncFromDaemon();
        }
      },
      onResyncNeeded: handleResyncNeeded,
    });
    streamRef.current = stream;
    stream.start();
    return () => {
      stream.stop();
      streamRef.current = null;
      if (externalMeetingsRefreshTimerRef.current !== null) {
        window.clearTimeout(externalMeetingsRefreshTimerRef.current);
        externalMeetingsRefreshTimerRef.current = null;
      }
      clearPendingAudioLevelsSchedule();
    };
  }, [clearPendingAudioLevelsSchedule, handleDaemonEvent, handleResyncNeeded, syncFromDaemon]);

  useEffect(() => {
    if (selectedMeetingId && connectionMode === 'connected' && !isDemoMode) {
      void loadMeetingDetails(selectedMeetingId);
    }
  }, [selectedMeetingId, connectionMode, isDemoMode, loadMeetingDetails]);

  // ── Быстрая диктовка: дедупликация событий (FE-061-API) и нормализация ошибок (FE-004) ──
  const applyDictationEvent = useCallback((ev: DictationStateEvent) => {
    if (ev.sessionId && dictationSessionRef.current && ev.sessionId !== dictationSessionRef.current) {
      if (ev.seq <= dictationSeqRef.current && ev.state !== 'starting' && ev.state !== 'recording') {
        return;
      }
    } else if (ev.seq <= dictationSeqRef.current) {
      return;
    }
    dictationSeqRef.current = ev.seq;
    if (ev.sessionId !== undefined) {
      dictationSessionRef.current = ev.sessionId ?? null;
    }
    const normalizedError = normalizeDictationErrorCode(ev.errorCode);
    setDictation((prev) => ({
      ...prev,
      state: ev.state,
      sessionId: ev.sessionId ?? null,
      seq: ev.seq,
      elapsedMs: ev.elapsedMs,
      level: ev.level ?? null,
      errorCode: normalizedError,
      errorMessage: ev.errorMessage ?? null,
      canRetryCopy: ev.canRetryCopy,
      warningSecondsLeft: ev.warningSecondsLeft ?? null,
    }));
  }, []);

  const refreshDictationSnapshot = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const snap = await dictationGet();
      if (snap) {
        dictationSeqRef.current = snap.seq;
        dictationSessionRef.current = snap.sessionId ?? null;
        setDictation({
          ...snap,
          errorCode: normalizeDictationErrorCode(snap.errorCode),
        });
      }
    } catch {
      // игнорируем кратковременный сбой
    }
  }, []);

  const handleCheckDictationPrereqs = useCallback(async (): Promise<DictationPrereqsReport | null> => {
    if (isTauriRuntime()) {
      try {
        const report = await dictationCheckPrereqs();
        setDictationPrereqs(report);
        return report;
      } catch {
        return null;
      }
    }
    const sttReady = serviceHealth.some(
      (h) => h.service_id === 'stt-gigaam' && h.state === 'ready',
    );
    const micAvail =
      typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
    const report: DictationPrereqsReport = {
      microphoneAvailable: micAvail,
      microphoneName: micAvail ? 'Системный микрофон браузера' : null,
      sttReady: connectionMode === 'connected' && sttReady,
      sttDetail: connectionMode !== 'connected' ? 'Служба Callega не подключена' : null,
    };
    setDictationPrereqs(report);
    return report;
  }, [connectionMode, serviceHealth]);

  const checkPrereqsRef = useRef(handleCheckDictationPrereqs);
  useEffect(() => {
    checkPrereqsRef.current = handleCheckDictationPrereqs;
  }, [handleCheckDictationPrereqs]);

  // Подписка на Tauri-события диктовки не пересоздаётся на каждое событие service_health (FE-019)
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | null = null;

    void refreshDictationSnapshot();
    void checkPrereqsRef.current();
    void listenDictationState((ev) => {
      if (active) applyDictationEvent(ev);
    }).then((fn) => {
      if (active) {
        unlisten = fn;
      } else {
        fn();
      }
    });

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void refreshDictationSnapshot();
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      active = false;
      unlisten?.();
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [applyDictationEvent, refreshDictationSnapshot]);

  const handleConfigureDictation = useCallback(
    async (req: DictationConfigureRequest): Promise<DictationSnapshot> => {
      if (isTauriRuntime()) {
        const snap = await dictationConfigure(req);
        dictationSeqRef.current = snap.seq;
        dictationSessionRef.current = snap.sessionId ?? null;
        const normalized: DictationSnapshot = {
          ...snap,
          errorCode: normalizeDictationErrorCode(snap.errorCode),
        };
        setDictation(normalized);
        return normalized;
      }
      try {
        localStorage.setItem(DICTATION_CFG_STORAGE_KEY, JSON.stringify(req));
      } catch {
        // ignore storage errors
      }
      const nextSeq = Math.max(0, dictationSeqRef.current) + 1;
      dictationSeqRef.current = nextSeq;
      const nextSnap: DictationSnapshot = {
        enabled: false,
        accelerator: req.accelerator,
        mode: req.mode,
        autoPaste: Boolean(req.autoPaste),
        registered: false,
        state: 'disabled',
        sessionId: null,
        seq: nextSeq,
        elapsedMs: 0,
        level: null,
        errorCode: null,
        errorMessage: null,
        canRetryCopy: false,
        warningSecondsLeft: null,
      };
      setDictation(nextSnap);
      return nextSnap;
    },
    [],
  );

  const handleDictationStop = useCallback(async () => {
    if (isTauriRuntime()) {
      const sid = dictationSessionRef.current ?? dictation.sessionId ?? null;
      await dictationStop(sid).catch(() => {});
    }
  }, [dictation.sessionId]);

  const handleDictationStart = useCallback(async () => {
    if (isTauriRuntime()) {
      try {
        await dictationStart();
      } catch (err) {
        setDictation((prev) => ({
          ...prev,
          state: 'error',
          errorCode: 'start_failed',
          errorMessage: err instanceof Error ? err.message : 'Не удалось начать запись.',
          canRetryCopy: false,
        }));
      }
      return;
    }
    openSettingsTab('dictation');
  }, [openSettingsTab]);

  const handleDictationCancel = useCallback(async () => {
    if (isTauriRuntime()) {
      const sid = dictationSessionRef.current ?? dictation.sessionId ?? null;
      await dictationCancel(sid).catch(() => {});
      return;
    }
    setDictation((prev) => ({
      ...prev,
      state: prev.enabled ? 'idle' : 'disabled',
      sessionId: null,
      elapsedMs: 0,
      level: null,
      errorCode: null,
      errorMessage: null,
      canRetryCopy: false,
      warningSecondsLeft: null,
    }));
  }, [dictation.sessionId]);

  const handleDictationRetryCopy = useCallback(async () => {
    if (isTauriRuntime()) {
      const sid = dictationSessionRef.current ?? dictation.sessionId ?? null;
      await dictationRetryCopy(sid).catch(() => {});
    }
  }, [dictation.sessionId]);

  const handleDictationDiscardPending = useCallback(async () => {
    if (isTauriRuntime()) {
      const sid = dictationSessionRef.current ?? dictation.sessionId ?? null;
      await dictationDiscardPending(sid).catch(() => {});
      return;
    }
    setDictation((prev) => ({
      ...prev,
      state: prev.enabled ? 'idle' : 'disabled',
      sessionId: null,
      canRetryCopy: false,
      errorCode: null,
      errorMessage: null,
    }));
  }, [dictation.sessionId]);

  const handleDictationTrigger = useCallback(() => {
    if (!isTauriRuntime() || !dictation.enabled) {
      openSettingsTab('dictation');
      return;
    }
    if (dictation.state === 'recording' || dictation.state === 'starting') {
      void handleDictationStop();
      return;
    }
    if (dictation.state === 'transcribing' || dictation.state === 'copying') {
      return;
    }
    void handleDictationStart();
  }, [dictation.enabled, dictation.state, handleDictationStart, handleDictationStop, openSettingsTab]);

  const handleTryDictation = useCallback(() => {
    void handleDictationStart();
  }, [handleDictationStart]);

  const handleOpenMicSettings = useCallback(() => {
    void openWindowsMicSettings();
  }, []);

  const handleDismissDictationError = useCallback(() => {
    void handleDictationDiscardPending();
  }, [handleDictationDiscardPending]);

  const handleEnterDemo = useCallback(() => {
    setDemoPreviewActive(true);
    setDemoSelectedMeetingId((prev) => prev ?? DEMO_FARM_BOTS[0]?.id ?? null);
  }, []);

  const handleExitDemo = useCallback(() => {
    setDemoPreviewActive(false);
  }, []);

  // ── Действия фермы (строго по явному meeting_id и с изоляцией Demo Preview) ──
  const handleJoinMeeting = async (req: JoinMeetingRequest) => {
    const check = validateMeetingUrl(req.url);
    if (!check.valid || !check.platform || !check.normalizedUrl) {
      throw new Error(check.error ?? 'Нужна ссылка Google Meet или Яндекс Телемоста.');
    }

    if (!isDemoMode) {
      if (connectionMode !== 'connected') {
        throw new Error('Нет связи со службой Callega. Запустите приложение на ПК и повторите попытку.');
      }
      const session = await callegaClient.joinMeeting({ ...req, url: check.normalizedUrl });
      const farmStatus: BotFarmStatus = {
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
        worker_pid: session.worker_pid,
        agent_attribution: session.agent_attribution,
      };
      knownFarmIdsRef.current.add(session.id);
      knownHistoryIdsRef.current.add(session.id);
      setFarmBots((prev) => [farmStatus, ...prev.filter((b) => b.id !== session.id)]);
      setMeetingsHistory((prev) => [session, ...prev.filter((m) => m.id !== session.id)]);
      setDialogueByMeeting((prev) => ({
        ...prev,
        [session.id]:
          req.activation_override === 'wake_phrase'
            ? 'standby'
            : req.auto_reply || req.activation_override === 'open'
              ? 'listening'
              : 'idle',
      }));
      void callegaClient
        .getMeetingVoice(session.id)
        .then((snap) => {
          voiceSnapshotsRef.current = { ...voiceSnapshotsRef.current, [session.id]: snap };
          setVoiceSnapshotsByMeeting((prev) => ({ ...prev, [session.id]: snap }));
        })
        .catch(() => {});
      setSelectedMeetingId(session.id);
      return;
    }

    // Изолированный Demo Preview — не вызывает реальную службу
    const demoId = `${check.platform === 'google_meet' ? 'gm' : 'yt'}_demo_${Date.now().toString(36)}`;
    const startedAt = new Date().toISOString();
    const builtIn = demoProfiles.find((p) => p.profile.mode === 'callega_built_in');
    const profileId =
      req.bot_profile_id ?? builtIn?.profile.id ?? demoProfiles[0]?.profile.id ?? 'bot_ce_colleague';
    const prof = demoProfiles.find((p) => p.profile.id === profileId)?.profile;
    const demoVoiceConfig: VoiceModeConfig =
      req.activation_override === 'open'
        ? createOpenDialogueConfig(prof?.voice_config.wake_phrases ?? [])
        : req.activation_override === 'wake_phrase'
          ? createOnCallConfig(prof?.voice_config.wake_phrases ?? [])
          : req.activation_override === 'off'
            ? {
                ...createQuietSecretaryConfig(prof?.voice_config.wake_phrases ?? []),
                output_enabled: false,
              }
            : (prof?.voice_config ?? createQuietSecretaryConfig());
    const cameraActive = req.virtual_camera_avatar ?? prof?.virtual_camera_avatar ?? true;
    const demoBot: BotFarmStatus = {
      id: demoId,
      url: check.normalizedUrl,
      platform: check.platform,
      bot_profile_id: profileId,
      status: 'in_call',
      title: req.title?.trim() || 'Демо-встреча',
      participants: [
        {
          display_name: prof?.display_name ?? 'Callega Коллега',
          is_bot: true,
          audio_seconds: 0,
          utterance_count: 0,
          first_seen_at: startedAt,
          last_seen_at: startedAt,
        },
      ],
      utterance_count: 0,
      screen_count: 0,
      started_at: startedAt,
      camera_avatar_active: cameraActive,
    };
    const demoSession: MeetingSession = {
      id: demoId,
      url: check.normalizedUrl,
      platform: check.platform,
      bot_profile_id: profileId,
      status: 'in_call',
      title: demoBot.title,
      participants: demoBot.participants,
      utterance_count: 0,
      screen_count: 0,
      started_at: startedAt,
      ended_at: null,
      artifacts_dir: '',
      stt_backend: 'gigaam-v4',
      tts_backend: 'teratts-v2',
    };
    setDemoFarmBots((prev) => [demoBot, ...prev]);
    setDemoMeetingsHistory((prev) => [demoSession, ...prev]);
    setDemoDialogue((prev) => ({
      ...prev,
      [demoId]:
        demoVoiceConfig.activation === 'wake_phrase'
          ? 'standby'
          : demoVoiceConfig.activation === 'open'
            ? 'listening'
            : 'idle',
    }));
    setDemoVoiceSnapshots((prev) => ({
      ...prev,
      [demoId]: {
        effective_voice: {
          config: demoVoiceConfig,
          profile_revision: prof?.profile_revision ?? 1,
          voice_revision: 1,
          suspended: false,
        },
        stage:
          demoVoiceConfig.activation === 'wake_phrase'
            ? 'standby'
            : demoVoiceConfig.activation === 'open'
              ? 'listening'
              : 'idle',
        reason: demoVoiceConfig.activation === 'wake_phrase' ? 'waiting_wake' : 'none',
        room_busy: false,
        emergency_muted: false,
        room_bots: [],
      },
    }));
    setDemoSelectedMeetingId(demoId);
  };

  const handleLeaveMeeting = async (meetingId: string) => {
    if (isDemoMode) {
      const endedAt = new Date().toISOString();
      setDemoFarmBots((prev) => prev.filter((b) => b.id !== meetingId));
      setDemoMeetingsHistory((prev) =>
        prev.map((m) =>
          m.id === meetingId
            ? { ...m, status: 'ended', ended_at: endedAt, leave_reason: 'Встреча завершена в демо-режиме' }
            : m,
        ),
      );
      setDemoDialogue((prev) => ({ ...prev, [meetingId]: 'idle' }));
      return;
    }
    if (connectionMode !== 'connected') {
      throw new Error('Нет связи со службой Callega — невозможно завершить встречу.');
    }
    // Оптимистичный статус «leaving» без ожидания полного syncFromDaemon (FE-022)
    setFarmBots((prev) =>
      prev.map((b) => (b.id === meetingId ? { ...b, status: 'leaving' } : b)),
    );
    await callegaClient.leaveMeeting(meetingId, 'user_requested');
    const [farmRes, meetingsRes] = await Promise.all([
      callegaClient.getFarmStatus(),
      callegaClient.listMeetings({ limit: 50 }),
    ]);
    knownFarmIdsRef.current = new Set(farmRes.bots.map((b) => b.id));
    knownHistoryIdsRef.current = new Set(meetingsRes.meetings.map((m) => m.id));
    setFarmBots(farmRes.bots);
    setMeetingsHistory(meetingsRes.meetings);
  };

  const handleSay = async (meetingId: string, text: string) => {
    if (isDemoMode) {
      const nextSeq = (demoUtterances[meetingId]?.length ?? 0) + 1;
      const botProfile = demoProfiles.find(
        (p) => p.profile.id === demoFarmBots.find((b) => b.id === meetingId)?.bot_profile_id,
      );
      const demoUtterance: Utterance = {
        id: Date.now(),
        seq: nextSeq,
        meeting_id: meetingId,
        speaker: botProfile?.profile.display_name ?? 'Callega Коллега',
        text,
        start_ms: nextSeq * 12_000,
        end_ms: nextSeq * 12_000 + 3200,
        is_bot: true,
        source: 'bot_say',
        created_at: new Date().toISOString(),
      };
      setDemoUtterances((prev) => ({
        ...prev,
        [meetingId]: [...(prev[meetingId] ?? []), demoUtterance],
      }));
      setDemoFarmBots((prev) =>
        prev.map((b) =>
          b.id === meetingId ? { ...b, utterance_count: b.utterance_count + 1 } : b,
        ),
      );
      setDemoMeetingsHistory((prev) =>
        prev.map((m) =>
          m.id === meetingId ? { ...m, utterance_count: m.utterance_count + 1 } : m,
        ),
      );
      return;
    }
    if (connectionMode !== 'connected') {
      throw new Error('Нет связи со службой Callega — отправка реплики недоступна.');
    }
    await callegaClient.sayInMeeting(meetingId, { text });
  };

  const handleCaptureScreen = async (meetingId: string) => {
    if (isDemoMode) {
      const count = (demoScreens[meetingId]?.length ?? 0) + 1;
      const svgUri = DEMO_SCREEN_MOCKUP_SVGS[(count - 1) % DEMO_SCREEN_MOCKUP_SVGS.length];
      const frame: ScreenFrame = {
        frame_id: `f_${String(count).padStart(4, '0')}`,
        dhash: `demo_${count.toString(16).padStart(11, '0')}`,
        presenter: 'Демо-экран',
        file_path: svgUri,
        width: 1280,
        height: 720,
        size_bytes: 142_000,
        digest_text: `Снимок экрана #${count} (предпросмотр в демо-режиме)`,
        is_revisit: false,
        captured_at: new Date().toISOString(),
      };
      setDemoScreens((prev) => ({
        ...prev,
        [meetingId]: [frame, ...(prev[meetingId] ?? [])],
      }));
      setDemoFarmBots((prev) =>
        prev.map((b) => (b.id === meetingId ? { ...b, screen_count: b.screen_count + 1 } : b)),
      );
      setDemoMeetingsHistory((prev) =>
        prev.map((m) => (m.id === meetingId ? { ...m, screen_count: m.screen_count + 1 } : m)),
      );
      return;
    }
    if (connectionMode !== 'connected') {
      throw new Error('Нет связи со службой Callega — захват кадра недоступен.');
    }
    await callegaClient.captureScreen(meetingId);
  };

  const handleGenerateSummary = async (meetingId: string) => {
    if (isDemoMode) {
      const list = demoUtterances[meetingId] ?? [];
      const hasLlmKey = Boolean(demoServiceConfig.llm.api_key?.trim());
      const firstUtt = list[0];
      const lastUtt = list[list.length - 1];
      const generated: MeetingSummary = {
        meeting_id: meetingId,
        executive_summary:
          list.length > 0
            ? `Демо-сводка по ${list.length} репликам встречи. В рабочем режиме Callega автоматически извлекает главы с таймкодами, подтверждённые решения, цитаты и задачи с привязкой к репликам.`
            : 'В этой демо-встрече пока нет реплик для формирования конспекта.',
        key_topics: ['Ключевые тезисы обсуждения', 'Локальная обработка речи и конспектов'],
        completed_work: ['Проверена запись расшифровки и структура конспекта в демо-режиме'],
        key_decisions: ['Пример зафиксированного решения с привязкой к таймкоду реплики.'],
        chapters:
          firstUtt != null
            ? [
                {
                  title: 'Открытие обсуждения и постановка целей',
                  summary: firstUtt.text,
                  start_ms: firstUtt.start_ms,
                  source_utterance_id: firstUtt.id,
                },
              ]
            : [],
        decisions_detailed:
          lastUtt != null
            ? [
                {
                  text: lastUtt.text,
                  owner: lastUtt.speaker,
                  source_utterance_id: lastUtt.id,
                },
              ]
            : [],
        notable_quotes:
          firstUtt != null
            ? [
                {
                  speaker: firstUtt.speaker,
                  text: firstUtt.text,
                  start_ms: firstUtt.start_ms,
                  source_utterance_id: firstUtt.id,
                },
              ]
            : [],
        action_plan: [
          {
            owner: lastUtt?.speaker ?? 'Команда',
            task: 'Проверить работу помощника на реальном звонке',
            priority: 'medium',
            due_hint: 'сегодня',
            source_utterance_id: lastUtt?.id ?? null,
          },
        ],
        open_questions: [],
        generated_at: new Date().toISOString(),
        source: hasLlmKey ? 'llm' : 'offline',
        model: hasLlmKey ? (demoServiceConfig.llm.model || 'gpt-4o-mini') : null,
      };
      setDemoSummaries((prev) => ({ ...prev, [meetingId]: generated }));
      return;
    }
    if (connectionMode !== 'connected') {
      throw new Error('Нет связи со службой Callega — подключите её, чтобы собрать сводку.');
    }
    const generated = await callegaClient.generateSummary(meetingId);
    setSummariesByMeeting((prev) => ({ ...prev, [meetingId]: generated }));
  };

  const handleEnsureSummary = async (meetingId: string) => {
    if (isDemoMode) {
      if (demoSummaries[meetingId]) return;
      await handleGenerateSummary(meetingId);
      return;
    }
    if (connectionMode !== 'connected') {
      throw new Error('Нет связи со службой Callega — подключите её, чтобы собрать сводку.');
    }
    if (summariesByMeeting[meetingId]) return;
    try {
      const existing = await callegaClient.getSummary(meetingId);
      if (existing && typeof existing.executive_summary === 'string') {
        setSummariesByMeeting((prev) => ({ ...prev, [meetingId]: existing }));
        return;
      }
    } catch (err) {
      if (!(err instanceof CallegaApiError && err.status === 404)) {
        throw err;
      }
    }
    await handleGenerateSummary(meetingId);
  };

  // ── Управление голосом в звонке ──────────────────────────────────
  const handleUpdateMeetingVoice = async (
    meetingId: string,
    config: VoiceModeConfig,
    suspended = false,
  ) => {
    if (isDemoMode) {
      setDemoVoiceSnapshots((prev) => {
        const cur = prev[meetingId];
        const nextRev = (cur?.effective_voice.voice_revision ?? 0) + 1;
        const nextStage =
          !config.output_enabled || config.activation === 'off' || suspended
            ? 'idle'
            : config.activation === 'wake_phrase'
              ? 'standby'
              : 'listening';
        return {
          ...prev,
          [meetingId]: {
            effective_voice: {
              config,
              profile_revision: cur?.effective_voice.profile_revision ?? 1,
              voice_revision: nextRev,
              suspended,
            },
            stage: nextStage,
            reason: config.activation === 'wake_phrase' ? 'waiting_wake' : 'none',
            room_busy: cur?.room_busy ?? false,
            emergency_muted: cur?.emergency_muted ?? false,
            room_bots: cur?.room_bots ?? [],
          },
        };
      });
      return;
    }
    if (connectionMode !== 'connected') {
      throw new Error('Нет связи со службой Callega — изменение режима голоса недоступно.');
    }
    const currentRev = voiceSnapshotsByMeeting[meetingId]?.effective_voice.voice_revision ?? 0;
    try {
      const snap = await callegaClient.putMeetingVoice(meetingId, {
        expected_voice_revision: currentRev,
        config,
        suspended,
      });
      voiceSnapshotsRef.current = { ...voiceSnapshotsRef.current, [meetingId]: snap };
      setVoiceSnapshotsByMeeting((prev) => ({ ...prev, [meetingId]: snap }));
    } catch (err) {
      if (err instanceof CallegaApiError && err.code === 'revision_conflict') {
        void callegaClient
          .getMeetingVoice(meetingId)
          .then((fresh) => {
            voiceSnapshotsRef.current = { ...voiceSnapshotsRef.current, [meetingId]: fresh };
            setVoiceSnapshotsByMeeting((prev) => ({ ...prev, [meetingId]: fresh }));
          })
          .catch(() => {});
      }
      throw err;
    }
  };

  const handleVoiceStop = async (meetingId: string) => {
    if (isDemoMode) {
      setDemoVoiceSnapshots((prev) => {
        const cur = prev[meetingId];
        if (!cur) return prev;
        return {
          ...prev,
          [meetingId]: { ...cur, emergency_muted: true, stage: 'idle', reason: 'paused' },
        };
      });
      return;
    }
    if (connectionMode !== 'connected') {
      throw new Error('Нет связи со службой Callega.');
    }
    await callegaClient.voiceStop(meetingId);
    setVoiceSnapshotsByMeeting((prev) => {
      const cur = prev[meetingId];
      if (!cur) return prev;
      const updated: MeetingVoiceSnapshot = {
        ...cur,
        emergency_muted: true,
        stage: 'idle',
        reason: 'paused',
      };
      voiceSnapshotsRef.current = { ...voiceSnapshotsRef.current, [meetingId]: updated };
      return { ...prev, [meetingId]: updated };
    });
    void callegaClient
      .getMeetingVoice(meetingId)
      .then((fresh) => {
        voiceSnapshotsRef.current = { ...voiceSnapshotsRef.current, [meetingId]: fresh };
        setVoiceSnapshotsByMeeting((prev) => ({ ...prev, [meetingId]: fresh }));
      })
      .catch(() => {});
  };

  const handleVoiceResumeOutput = async (meetingId: string) => {
    if (isDemoMode) {
      setDemoVoiceSnapshots((prev) => {
        const cur = prev[meetingId];
        if (!cur) return prev;
        const cfg = cur.effective_voice.config;
        const stage =
          cfg.activation === 'wake_phrase'
            ? 'standby'
            : cfg.activation === 'open'
              ? 'listening'
              : 'idle';
        return {
          ...prev,
          [meetingId]: { ...cur, emergency_muted: false, stage, reason: 'none' },
        };
      });
      return;
    }
    if (connectionMode !== 'connected') {
      throw new Error('Нет связи со службой Callega.');
    }
    const snap = await callegaClient.voiceResumeOutput(meetingId);
    voiceSnapshotsRef.current = { ...voiceSnapshotsRef.current, [meetingId]: snap };
    setVoiceSnapshotsByMeeting((prev) => ({ ...prev, [meetingId]: snap }));
  };

  // ── 1-Click Hermes Agent (строго изолировано в Demo Preview, FE-003) ──
  const handleRefreshHermesStatus = async () => {
    if (isDemoMode) {
      return;
    }
    if (connectionMode !== 'connected') {
      hermesStatusRef.current = OFFLINE_HERMES_STATUS;
      setHermesStatus(OFFLINE_HERMES_STATUS);
      return;
    }
    const res = await callegaClient.getHermesStatus();
    hermesStatusRef.current = res;
    setHermesStatus(res);
  };

  const handleCreateHermesBinding = async (
    req: CreateHermesBindingRequest,
  ): Promise<HermesBinding> => {
    if (isDemoMode) {
      const now = new Date().toISOString();
      const target = req.target ?? {
        install_id: 'hermes_local_default',
        hermes_profile_id: 'default',
        label: 'Hermes Agent (профиль default)',
      };
      const demoBinding: HermesBinding = {
        id: `hb_demo_${Date.now().toString(36)}`,
        callega_profile_id: req.callega_profile_id,
        target,
        server_name: 'callega',
        scopes: req.requested_scopes ?? ['read', 'join'],
        status: 'connected',
        reason: 'Демо-режим: привязка создана локально для предпросмотра и не меняет конфиг Hermes.',
        last_checked_at: now,
        last_seen_at: now,
        created_at: now,
        updated_at: now,
      };
      setDemoHermesStatus((prev) => {
        const filtered = prev.bindings.filter(
          (b) => b.callega_profile_id !== req.callega_profile_id,
        );
        const bindings = [demoBinding, ...filtered];
        return { ...prev, count: bindings.length, bindings };
      });
      return demoBinding;
    }
    if (connectionMode !== 'connected') {
      throw new Error(
        'Служба Callega не запущена. Откройте приложение Callega на ПК, чтобы подключить профиль к Hermes Agent.',
      );
    }
    const { binding } = await callegaClient.createHermesBinding(req);
    const refreshed = await callegaClient.getHermesStatus().catch(() => null);
    if (refreshed) {
      hermesStatusRef.current = refreshed;
      setHermesStatus(refreshed);
    } else {
      setHermesStatus((prev) => {
        const bindings = [binding, ...prev.bindings.filter((b) => b.id !== binding.id)];
        const next = { ...prev, count: bindings.length, bindings };
        hermesStatusRef.current = next;
        return next;
      });
    }
    return binding;
  };

  const handleRevokeHermesBinding = async (bindingId: string) => {
    if (isDemoMode) {
      const now = new Date().toISOString();
      setDemoHermesStatus((prev) => ({
        ...prev,
        bindings: prev.bindings.map((b) =>
          b.id === bindingId
            ? {
                ...b,
                status: 'revoked',
                reason: 'Отозвано в демо-режиме (без изменения реальных настроек).',
                updated_at: now,
              }
            : b,
        ),
      }));
      return;
    }
    if (connectionMode !== 'connected') {
      throw new Error('Нет связи со службой Callega.');
    }
    const { binding } = await callegaClient.revokeHermesBinding(bindingId);
    const refreshed = await callegaClient.getHermesStatus().catch(() => null);
    if (refreshed) {
      hermesStatusRef.current = refreshed;
      setHermesStatus(refreshed);
    } else {
      setHermesStatus((prev) => {
        const next = {
          ...prev,
          bindings: prev.bindings.map((b) => (b.id === binding.id ? binding : b)),
        };
        hermesStatusRef.current = next;
        return next;
      });
    }
  };

  // ── Профили ботов (строго изолировано в Demo Preview, FE-003) ────
  const handleSaveProfile = async (
    profile: BotProfile,
    isNew: boolean,
    ifMatch?: number | string | null,
  ) => {
    if (isDemoMode) {
      const assignedId = profile.id || `bot_demo_${Date.now().toString(36)}`;
      const nextRev = isNew ? 1 : (profile.profile_revision || 1) + 1;
      const item: BotProfileItem = {
        profile: { ...profile, id: assignedId, profile_revision: nextRev },
        sandbox_verification: {
          bot_id: assignedId,
          enforced: true,
          strict: true,
          allowed_tools: profile.sandbox.allowed_tools,
          reason: 'Демо-режим: профиль обновлён локально для примера (реальные боты не затронуты).',
        },
        etag: `"${nextRev}"`,
      };
      setDemoProfiles((prev) => {
        const exists = prev.some((p) => p.profile.id === assignedId);
        return exists
          ? prev.map((p) => (p.profile.id === assignedId ? item : p))
          : [...prev, item];
      });
      return;
    }
    if (connectionMode !== 'connected') {
      throw new Error(
        'Нет связи со службой Callega. Запустите приложение Callega на ПК, чтобы сохранить бота.',
      );
    }
    try {
      const saved = isNew
        ? await callegaClient.createBot(profile)
        : await callegaClient.updateBot(profile, ifMatch ?? profile.profile_revision);
      setProfiles((prev) => {
        const exists = prev.some((p) => p.profile.id === saved.profile.id);
        return exists
          ? prev.map((p) => (p.profile.id === saved.profile.id ? saved : p))
          : [...prev, saved];
      });
    } catch (err) {
      if (err instanceof CallegaApiError && err.code === 'revision_conflict') {
        void callegaClient
          .listBots()
          .then((res) => setProfiles(res.bots))
          .catch(() => {});
        throw new Error(formatConflictError(err.code, err.message));
      }
      throw err;
    }
  };

  const handleDeleteProfile = async (botId: string) => {
    if (isDemoMode) {
      setDemoProfiles((prev) => prev.filter((p) => p.profile.id !== botId));
      return;
    }
    if (connectionMode !== 'connected') {
      throw new Error('Нет связи со службой Callega — удаление профиля недоступно.');
    }
    await callegaClient.deleteBot(botId);
    setProfiles((prev) => prev.filter((p) => p.profile.id !== botId));
  };

  const handleLoadTranscript = useCallback(
    async (meetingId: string): Promise<Utterance[]> => {
      const cached = (isDemoMode ? demoUtterances : utterancesByMeeting)[meetingId];
      if (cached && cached.length > 0) return cached;
      if (!isDemoMode && connectionMode === 'connected') {
        const res = await callegaClient.getTranscript(meetingId, { limit: 1000 });
        for (const u of res.utterances) {
          seenUtteranceKeysRef.current.add(`${u.meeting_id}:${u.id}:${u.seq}`);
        }
        setUtterancesByMeeting((prev) => ({ ...prev, [meetingId]: res.utterances }));
        return res.utterances;
      }
      return [];
    },
    [isDemoMode, demoUtterances, utterancesByMeeting, connectionMode],
  );

  const handleSearchTranscripts = useCallback(
    async (query: string): Promise<TranscriptSearchHit[]> => {
      const trimmed = query.trim();
      if (!trimmed) return [];
      if (isDemoMode) {
        return searchUtteranceMap(demoUtterances, trimmed, 40);
      }
      if (connectionMode === 'connected') {
        const res = await callegaClient.searchTranscripts(trimmed, undefined, 40);
        return res.hits;
      }
      return searchUtteranceMap(utterancesByMeeting, trimmed, 40);
    },
    [connectionMode, demoUtterances, isDemoMode, utterancesByMeeting],
  );

  // ── Сервисы STT/TTS/LLM и аудит (строго изолировано в Demo Preview, FE-003) ──
  const handleSaveServiceConfig = async (cfg: ServiceConfig) => {
    if (isDemoMode) {
      setDemoServiceConfig(cfg);
      return;
    }
    if (connectionMode !== 'connected') {
      throw new Error(
        'Нет связи со службой Callega. Запустите приложение Callega на ПК, чтобы применить настройки.',
      );
    }
    const saved = await callegaClient.putServiceConfig(cfg);
    setServiceConfig(saved);
  };

  const handleProbeHealth = async () => {
    if (isDemoMode) {
      return;
    }
    if (connectionMode === 'connected') {
      const res = await callegaClient.getServicesHealth();
      setServiceHealth(res.services);
      return;
    }
    throw new Error(
      'Служба Callega не подключена — запустите приложение на ПК для проверки речевых моделей.',
    );
  };

  const handleDownloadSttModel = useCallback(
    async (modelId: string): Promise<SttModelsCatalogResponse> => {
      if (isDemoMode) {
        return {
          ...DEMO_STT_MODELS_CATALOG,
          selected_model_id: modelId,
          models: DEMO_STT_MODELS_CATALOG.models.map((m) =>
            m.id === modelId ? { ...m, installed: true, downloading: false } : m,
          ),
        };
      }
      if (connectionMode !== 'connected') {
        throw new Error(
          'Служба Callega не подключена — запустите приложение на ПК для загрузки модели.',
        );
      }
      const res = await callegaClient.downloadSttModel(modelId);
      const target = res.models.find((m) => m.id === modelId);
      if (res.engine_state === 'ready' || (target?.installed && !target.downloading)) {
        const health = await callegaClient.getServicesHealth().catch(() => null);
        if (health) setServiceHealth(health.services);
      }
      return res;
    },
    [connectionMode, isDemoMode],
  );

  const handleInstallLocalStt = async (includeTts: boolean): Promise<InstallProvisionStatus> => {
    if (isDemoMode) {
      return {
        ok: true,
        state: 'demo_preview',
        docker_cli_found: true,
        docker_daemon_running: true,
        compose_file: 'demo-preview',
        message:
          'Демо-режим: показан пример локального стека распознавания и синтеза речи без изменений на вашем ПК.',
        steps: [
          {
            name: includeTts ? 'Локальный стек STT + TTS (Демо)' : 'Локальное распознавание STT (Демо)',
            status: 'ready',
            detail: 'Предпросмотр без запуска установки',
          },
        ],
        updated_at: new Date().toISOString(),
      };
    }
    if (connectionMode === 'connected') {
      const res = await callegaClient.installLocalStt({ dry_run: false, include_tts: includeTts });
      const health = await callegaClient.getServicesHealth();
      setServiceHealth(health.services);
      return res;
    }
    return {
      ok: false,
      state: 'daemon_offline',
      docker_cli_found: false,
      docker_daemon_running: false,
      compose_file: '',
      message:
        'Служба Callega не запущена. Откройте приложение Callega на ПК и нажмите «Повторить».',
      steps: [
        {
          name: 'Подключение к службе Callega',
          status: 'failed',
          detail: 'Локальная служба на этом ПК ещё не запущена',
        },
      ],
      updated_at: new Date().toISOString(),
    };
  };

  const handleCreateRemotePairing = useCallback(async (): Promise<RemotePairingResponse> => {
    if (isDemoMode) {
      return {
        pairing_url: 'https://callega-demo.local/?token=demo_preview_token',
        webapp_url: 'https://callega-demo.local/',
        expires_in_secs: 900,
      };
    }
    return callegaClient.createRemotePairing();
  }, [isDemoMode]);

  const handleLoadMcpSnippets = useCallback(async (): Promise<McpSnippetsResponse> => {
    if (isDemoMode) {
      return DEMO_MCP_SNIPPETS;
    }
    return callegaClient.getMcpSnippets();
  }, [isDemoMode]);

  const handleListAudit = useCallback(async (): Promise<AgentAuditEntry[]> => {
    if (isDemoMode) {
      return DEMO_AUDIT;
    }
    const res = await callegaClient.listAudit({ limit: 50 });
    return res.entries;
  }, [isDemoMode]);

  // Строго разделяем примеры (demo) и реальные данные (live)
  const activeSelectedMeetingId = isDemoMode ? demoSelectedMeetingId : selectedMeetingId;
  const activeUtterancesByMeeting = isDemoMode ? demoUtterances : utterancesByMeeting;
  const activeScreensByMeeting = isDemoMode ? demoScreens : screensByMeeting;
  const activeSummariesByMeeting = isDemoMode ? demoSummaries : summariesByMeeting;
  const activeDialogueByMeeting = isDemoMode ? demoDialogue : dialogueByMeeting;
  const activeVoiceSnapshotsByMeeting = isDemoMode ? demoVoiceSnapshots : voiceSnapshotsByMeeting;
  const activeSpeakerLevelsByMeeting = isDemoMode ? DEMO_SPEAKER_LEVELS : speakerLevelsByMeeting;
  const activeServiceConfig = isDemoMode ? demoServiceConfig : serviceConfig;
  const activeHermesStatus = isDemoMode ? demoHermesStatus : hermesStatus;
  const activeMeetingsHistory = isDemoMode ? demoMeetingsHistory : meetingsHistory;

  const visibleFarmBots = useMemo(
    () => (isDemoMode ? demoFarmBots : farmBots),
    [isDemoMode, demoFarmBots, farmBots],
  );

  const visibleProfiles = useMemo(
    () => (isDemoMode ? demoProfiles : profiles),
    [isDemoMode, demoProfiles, profiles],
  );

  const inCallCount = useMemo(
    () =>
      connectionMode === 'connected'
        ? farmBots.filter((b) => b.status === 'in_call').length
        : 0,
    [connectionMode, farmBots],
  );

  return (
    <div className="relative flex h-dvh flex-col overflow-hidden">
      <div className="callega-grain-overlay" aria-hidden="true" />

      <TopHeader
        settingsOpen={settingsOpen}
        onSelectHome={handleSelectHome}
        onOpenSettings={() => openSettingsTab('speech')}
        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
        connectionMode={connectionMode}
        demoPreviewActive={isDemoMode}
        inCallCount={inCallCount}
        dictation={dictation}
        onDictationTrigger={handleDictationTrigger}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        onReconnect={handleReconnect}
        settingsTriggerRef={settingsTriggerRef}
      />

      <main className="flex min-h-0 w-full flex-1 flex-col overflow-hidden">
        <FarmWorkspace
          homeResetNonce={homeResetNonce}
          onDetailOpenChange={setDetailViewOpen}
          theme={theme}
          onToggleTheme={handleToggleTheme}
          bots={visibleFarmBots}
          meetingsHistory={activeMeetingsHistory}
          profiles={visibleProfiles}
          selectedMeetingId={activeSelectedMeetingId}
          onSelectMeeting={(id) => {
            if (isDemoMode) {
              setDemoSelectedMeetingId(id);
            } else {
              setSelectedMeetingId(id);
            }
          }}
          loadingMeetingId={isDemoMode ? null : loadingMeetingId}
          speakerLevelsByMeeting={activeSpeakerLevelsByMeeting}
          utterancesByMeeting={activeUtterancesByMeeting}
          screensByMeeting={activeScreensByMeeting}
          summariesByMeeting={activeSummariesByMeeting}
          dialogueByMeeting={activeDialogueByMeeting}
          voiceSnapshotsByMeeting={activeVoiceSnapshotsByMeeting}
          voicePresets={voicePresets}
          hermesStatus={activeHermesStatus}
          connectionMode={connectionMode}
          demoPreviewActive={isDemoMode}
          isOfflineDemo={isOfflineDemo}
          serviceConfig={activeServiceConfig}
          serviceHealth={isDemoMode ? DEMO_SERVICE_HEALTH : serviceHealth}
          commandPaletteOpen={commandPaletteOpen}
          onCommandPaletteOpenChange={setCommandPaletteOpen}
          onSearchTranscripts={handleSearchTranscripts}
          onReconnect={handleReconnect}
          onEnterDemo={handleEnterDemo}
          onExitDemo={handleExitDemo}
          onOpenSettings={openSettingsTab}
          onSaveServiceConfig={handleSaveServiceConfig}
          onDownloadSttModel={handleDownloadSttModel}
          onInstallLocalStt={handleInstallLocalStt}
          onProbeHealth={handleProbeHealth}
          onJoinMeeting={handleJoinMeeting}
          onLeaveMeeting={handleLeaveMeeting}
          onSay={handleSay}
          onUpdateMeetingVoice={handleUpdateMeetingVoice}
          onVoiceStop={handleVoiceStop}
          onVoiceResumeOutput={handleVoiceResumeOutput}
          onCaptureScreen={handleCaptureScreen}
          onEnsureSummary={handleEnsureSummary}
          onGenerateSummary={handleGenerateSummary}
          onLoadTranscript={handleLoadTranscript}
          onSaveProfile={handleSaveProfile}
          onDeleteProfile={handleDeleteProfile}
          onRefreshHermesStatus={handleRefreshHermesStatus}
          onCreateHermesBinding={handleCreateHermesBinding}
          onRevokeHermesBinding={handleRevokeHermesBinding}
        />
      </main>

      <SettingsDrawer
        open={settingsOpen}
        initialTab={settingsInitialTab}
        onClose={handleCloseSettings}
        returnFocusTo={settingsTriggerRef}
        theme={theme}
        onSetTheme={setTheme}
        serviceConfig={activeServiceConfig}
        serviceHealth={isDemoMode ? DEMO_SERVICE_HEALTH : serviceHealth}
        hermesStatus={activeHermesStatus}
        profiles={visibleProfiles}
        connectionMode={connectionMode}
        isOfflineDemo={isOfflineDemo}
        demoPreviewActive={isDemoMode}
        daemonUrl={callegaClient.baseUrl}
        dictation={dictation}
        dictationPrereqs={dictationPrereqs}
        chimesEnabled={chimesEnabled}
        onSetChimesEnabled={handleSetChimesEnabled}
        onConfigureDictation={handleConfigureDictation}
        onTryDictation={handleTryDictation}
        onCheckDictationPrereqs={handleCheckDictationPrereqs}
        onOpenMicSettings={handleOpenMicSettings}
        onSaveServiceConfig={handleSaveServiceConfig}
        onRefreshHermesStatus={handleRefreshHermesStatus}
        onRevokeHermesBinding={handleRevokeHermesBinding}
        onProbeHealth={handleProbeHealth}
        onInstallLocalStt={handleInstallLocalStt}
        onCreateRemotePairing={handleCreateRemotePairing}
        onLoadMcpSnippets={handleLoadMcpSnippets}
        onListAudit={handleListAudit}
        onReconnect={handleReconnect}
      />

      <DictationWidget
        snapshot={dictation}
        lastWebText={lastWebDictationText}
        detailViewOpen={detailViewOpen}
        onStop={() => void handleDictationStop()}
        onCancel={() => void handleDictationCancel()}
        onRetryCopy={() => void handleDictationRetryCopy()}
        onDiscardPending={() => void handleDictationDiscardPending()}
        onOpenSettings={() => openSettingsTab('dictation')}
        onOpenSpeechSettings={() => openSettingsTab('speech')}
        onOpenMicSettings={handleOpenMicSettings}
        onDismissError={handleDismissDictationError}
        onDismissWebResult={() => setLastWebDictationText(null)}
      />
    </div>
  );
}
