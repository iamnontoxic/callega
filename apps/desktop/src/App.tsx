import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CallegaApiError, CallegaEventStream, callegaClient } from './api/client';
import type {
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
  MeetingSession,
  MeetingSummary,
  MeetingVoiceSnapshot,
  ScreenFrame,
  ServiceConfig,
  ServiceHealthStatus,
  SttModelsCatalogResponse,
  Utterance,
  VoiceModeConfig,
  VoicePresetDescriptor,
} from './api/types';
import {
  copyTextUniversal,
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
  DEMO_BOT_PROFILES,
  DEMO_DIALOGUE_STATES,
  DEMO_FARM_BOTS,
  DEMO_MEETINGS_HISTORY,
  DEMO_SCREENS,
  DEMO_SERVICE_CONFIG,
  DEMO_SERVICE_HEALTH,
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
import { encodeFloat32ToWav16k } from './utils/dictationHotkeys';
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

function loadInitialDictationSnapshot(): DictationSnapshot {
  const base: DictationSnapshot = {
    enabled: false,
    accelerator: 'Ctrl+Alt+D',
    mode: 'hold',
    autoPaste: false,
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
  // Вне Tauri (браузер/PWA) глобальная диктовка недоступна — не показываем фейковый статус
  return base;
}

export function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem('callega_theme');
    return saved === 'light' ? 'light' : 'dark';
  });
  const [homeResetNonce, setHomeResetNonce] = useState(0);
  const [detailViewOpen, setDetailViewOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTabId>('speech');
  const settingsTriggerRef = useRef<HTMLButtonElement | null>(null);

  const [connectionMode, setConnectionMode] = useState<ConnectionMode>('connecting');
  const [demoPreviewActive, setDemoPreviewActive] = useState(false);

  // Живое состояние (всегда чистое при старте — без автоматических демо-встреч)
  const [farmBots, setFarmBots] = useState<BotFarmStatus[]>([]);
  const [meetingsHistory, setMeetingsHistory] = useState<MeetingSession[]>([]);
  const [profiles, setProfiles] = useState<BotProfileItem[]>(DEMO_BOT_PROFILES);
  const [selectedMeetingId, setSelectedMeetingId] = useState<string | null>(null);
  const [utterancesByMeeting, setUtterancesByMeeting] = useState<Record<string, Utterance[]>>({});
  const [screensByMeeting, setScreensByMeeting] = useState<Record<string, ScreenFrame[]>>({});
  const [summariesByMeeting, setSummariesByMeeting] = useState<Record<string, MeetingSummary>>({});
  const [dialogueByMeeting, setDialogueByMeeting] = useState<Record<string, DialogueState>>({});
  const [serviceConfig, setServiceConfig] = useState<ServiceConfig>(DEMO_SERVICE_CONFIG);
  const [serviceHealth, setServiceHealth] = useState<ServiceHealthStatus[]>([]);
  const [voicePresets, setVoicePresets] = useState<VoicePresetDescriptor[]>(CANONICAL_VOICE_PRESETS);
  const [voiceSnapshotsByMeeting, setVoiceSnapshotsByMeeting] =
    useState<Record<string, MeetingVoiceSnapshot>>({});
  const [hermesStatus, setHermesStatus] = useState<HermesStatusResponse>(OFFLINE_HERMES_STATUS);

  // Изолированное состояние Demo Preview (включается только явно по «Посмотреть демо»)
  const [demoFarmBots, setDemoFarmBots] = useState<BotFarmStatus[]>(DEMO_FARM_BOTS);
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

  // Быстрая локальная диктовка (нативный контроллер Tauri + web-fallback)
  const [dictation, setDictation] = useState<DictationSnapshot>(loadInitialDictationSnapshot);
  const [dictationPrereqs, setDictationPrereqs] = useState<DictationPrereqsReport | null>(null);
  const [chimesEnabled, setChimesEnabled] = useState<boolean>(getDictationChimesEnabled);
  const [lastWebDictationText, setLastWebDictationText] = useState<string | null>(null);
  const prevDictationStateRef = useRef(dictation.state);
  const dictationSeqRef = useRef(0);
  const dictationSessionRef = useRef<string | null>(null);
  const webRecRef = useRef<{
    sessionId: string;
    stream: MediaStream;
    ctx: AudioContext;
    processor: ScriptProcessorNode;
    chunks: Float32Array[];
    startedAt: number;
    timerId: number;
    cancelled: boolean;
  } | null>(null);
  const webPendingCopyRef = useRef<{ sessionId: string; text: string; expiresAt: number } | null>(
    null,
  );

  const streamRef = useRef<CallegaEventStream | null>(null);

  // Стабильный колбэк для SettingsDrawer/TopHeader: смена темы и live-события
  // не должны пересоздавать onClose и сбивать фокус Drawer (P2-02).
  const handleCloseSettings = useCallback(() => setSettingsOpen(false), []);

  const openSettingsTab = useCallback((tab?: SettingsTabId) => {
    setSettingsInitialTab(tab ?? 'speech');
    setSettingsOpen(true);
  }, []);

  const handleSelectHome = useCallback(() => {
    setSettingsOpen(false);
    setDetailViewOpen(false);
    setHomeResetNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('callega_theme', theme);
  }, [theme]);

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
    } else if (prev === 'recording' && (dictation.state === 'transcribing' || dictation.state === 'copied')) {
      playDictationStopChime();
    }
  }, [dictation.state]);

  const isDemoMode = demoPreviewActive;
  const isOfflineDemo = connectionMode !== 'connected';

  // Загрузка начального снимка из реального callega-daemon
  const syncFromDaemon = useCallback(async () => {
    try {
      const health = await callegaClient.getHealth();
      // Фиксируем эпоху демона из /api/v1/health: перезапуск (новая daemon_epoch)
      // сбрасывает WS-курсор lastSeq и требует полного пересинхрона (P1-05).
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
        setHermesStatus(hermesRes);
      }

      setSelectedMeetingId((prev) => {
        if (prev && farmRes.bots.some((b) => b.id === prev)) return prev;
        return farmRes.bots[0]?.id ?? meetingsRes.meetings[0]?.id ?? null;
      });
    } catch {
      setConnectionMode('offline');
    }
  }, []);

  // Подгрузка деталей выбранной встречи при работе с реальным демоном
  const loadMeetingDetails = useCallback(
    async (meetingId: string) => {
      if (connectionMode !== 'connected') return;
      try {
        const [detailRes, trRes, scRes, voiceRes] = await Promise.all([
          callegaClient.getMeeting(meetingId),
          callegaClient.getTranscript(meetingId, { limit: 500 }),
          callegaClient.getScreens(meetingId, 60),
          callegaClient.getMeetingVoice(meetingId).catch(() => null),
        ]);
        setUtterancesByMeeting((prev) => ({ ...prev, [meetingId]: trRes.utterances }));
        setScreensByMeeting((prev) => ({ ...prev, [meetingId]: scRes.screens }));
        if (detailRes.dialogue_state) {
          setDialogueByMeeting((prev) => ({
            ...prev,
            [meetingId]: detailRes.dialogue_state as DialogueState,
          }));
        }
        if (voiceRes) {
          setVoiceSnapshotsByMeeting((prev) => ({ ...prev, [meetingId]: voiceRes }));
        }
        try {
          const sum = await callegaClient.getSummary(meetingId);
          setSummariesByMeeting((prev) => ({ ...prev, [meetingId]: sum }));
        } catch {
          // summary ещё не создан — нормально
        }
      } catch {
        // игнорируем кратковременный сбой
      }
    },
    [connectionMode],
  );

  // Обработчик живых событий из WebSocket /ws/v1/events
  const handleDaemonEvent = useCallback((event: DaemonEvent) => {
    const mid = event.meeting_id ?? undefined;
    const payload = event.payload;
    switch (payload.type) {
      case 'meeting_status': {
        if (!mid) break;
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
        break;
      }
      case 'audio_levels': {
        break;
      }
      case 'screen_frame': {
        if (!mid) break;
        setScreensByMeeting((prev) => {
          const list = prev[mid] ?? [];
          if (list.some((f) => f.frame_id === payload.frame.frame_id)) return prev;
          return { ...prev, [mid]: [payload.frame, ...list] };
        });
        setFarmBots((prev) =>
          prev.map((b) => (b.id === mid ? { ...b, screen_count: b.screen_count + 1 } : b)),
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
        setVoiceSnapshotsByMeeting((prev) => {
          const existing = prev[mid];
          if (!existing) return prev;
          return {
            ...prev,
            [mid]: {
              ...existing,
              stage: payload.stage,
              reason: payload.reason ?? null,
              effective_voice: {
                ...existing.effective_voice,
                voice_revision: payload.voice_revision,
              },
            },
          };
        });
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
        setVoiceSnapshotsByMeeting((prev) => {
          const existing = prev[mid];
          if (!existing) return prev;
          return {
            ...prev,
            [mid]: {
              ...existing,
              room_busy: payload.state !== 'free',
            },
          };
        });
        break;
      }
      case 'hermes_binding_status': {
        let matched = false;
        setHermesStatus((prev) => {
          const nextBindings = prev.bindings.map((b) => {
            if (b.id !== payload.binding_id) return b;
            matched = true;
            return {
              ...b,
              status: payload.status,
              reason: payload.reason ?? null,
              last_seen_at: payload.last_seen_at ?? b.last_seen_at,
              updated_at: event.timestamp,
            };
          });
          return { ...prev, bindings: nextBindings };
        });
        if (!matched) {
          void callegaClient
            .getHermesStatus()
            .then(setHermesStatus)
            .catch(() => {});
        }
        break;
      }
    }
  }, []);

  // Полная пересинхронизация при перезапуске демона (смена daemon_epoch) или пропуске
  // событий WS-канала (lagged): чистим накопленные данные встреч и перечитываем snapshot.
  const handleResyncNeeded = useCallback(
    (_reason: 'epoch_change' | 'lagged') => {
      setUtterancesByMeeting({});
      setScreensByMeeting({});
      setSummariesByMeeting({});
      setDialogueByMeeting({});
      setVoiceSnapshotsByMeeting({});
      void syncFromDaemon();
    },
    [syncFromDaemon],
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
    };
  }, [handleDaemonEvent, syncFromDaemon, handleResyncNeeded]);

  useEffect(() => {
    if (selectedMeetingId && connectionMode === 'connected' && !isDemoMode) {
      void loadMeetingDetails(selectedMeetingId);
    }
  }, [selectedMeetingId, connectionMode, isDemoMode, loadMeetingDetails]);

  // ── Быстрая диктовка: подписка на Tauri-события + возврат фокуса окна ──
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
    setDictation((prev) => ({
      ...prev,
      state: ev.state,
      sessionId: ev.sessionId ?? null,
      seq: ev.seq,
      elapsedMs: ev.elapsedMs,
      level: ev.level ?? null,
      errorCode: ev.errorCode ?? null,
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
        setDictation(snap);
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

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | null = null;

    void refreshDictationSnapshot();
    void handleCheckDictationPrereqs();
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
  }, [applyDictationEvent, refreshDictationSnapshot, handleCheckDictationPrereqs]);

  const stopWebRecorderResources = useCallback(() => {
    const rec = webRecRef.current;
    if (!rec) return null;
    window.clearInterval(rec.timerId);
    try {
      rec.processor.disconnect();
    } catch {
      // ignore
    }
    try {
      void rec.ctx.close();
    } catch {
      // ignore
    }
    for (const track of rec.stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // ignore
      }
    }
    webRecRef.current = null;
    return rec;
  }, []);

  const handleConfigureDictation = useCallback(
    async (req: DictationConfigureRequest): Promise<DictationSnapshot> => {
      if (isTauriRuntime()) {
        const snap = await dictationConfigure(req);
        dictationSeqRef.current = snap.seq;
        dictationSessionRef.current = snap.sessionId ?? null;
        setDictation(snap);
        return snap;
      }
      localStorage.setItem(DICTATION_CFG_STORAGE_KEY, JSON.stringify(req));
      const nextSeq = dictationSeqRef.current + 1;
      dictationSeqRef.current = nextSeq;
      const nextSnap: DictationSnapshot = {
        enabled: req.enabled,
        accelerator: req.accelerator,
        mode: req.mode,
        autoPaste: Boolean(req.autoPaste),
        registered: req.enabled,
        state: req.enabled ? 'idle' : 'disabled',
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
      await dictationStop(dictation.sessionId ?? null).catch(() => {});
      return;
    }
    const rec = stopWebRecorderResources();
    if (!rec || rec.cancelled) return;
    const sid = rec.sessionId;
    const wav = encodeFloat32ToWav16k(rec.chunks, rec.ctx.sampleRate || 48_000);
    if (!wav) {
      setDictation((prev) => ({
        ...prev,
        state: 'error',
        sessionId: sid,
        errorCode: 'silence',
        errorMessage: 'Не расслышал. Попробуйте ещё раз.',
        canRetryCopy: false,
        warningSecondsLeft: null,
      }));
      return;
    }
    setDictation((prev) => ({
      ...prev,
      state: 'transcribing',
      sessionId: sid,
      level: null,
      warningSecondsLeft: null,
    }));
    try {
      const res = await callegaClient.transcribeDictationWav(wav, true);
      const text = (res.text || '').trim();
      if (!text) {
        setDictation((prev) => ({
          ...prev,
          state: 'error',
          sessionId: sid,
          errorCode: 'empty_result',
          errorMessage: 'Не расслышал. Попробуйте ещё раз.',
          canRetryCopy: false,
        }));
        return;
      }
      setDictation((prev) => ({ ...prev, state: 'copying', sessionId: sid }));
      const copied = await copyTextUniversal(text);
      setLastWebDictationText(text);
      if (!copied) {
        webPendingCopyRef.current = { sessionId: sid, text, expiresAt: Date.now() + 60_000 };
        setDictation((prev) => ({
          ...prev,
          state: 'error',
          sessionId: sid,
          errorCode: 'clipboard_busy',
          errorMessage: 'Текст готов, но не скопирован.',
          canRetryCopy: true,
        }));
        return;
      }
      setDictation((prev) => ({
        ...prev,
        state: 'copied',
        sessionId: sid,
        errorCode: null,
        errorMessage: null,
        canRetryCopy: false,
      }));
      window.setTimeout(() => {
        setDictation((prev) =>
          prev.sessionId === sid && prev.state === 'copied'
            ? { ...prev, state: prev.enabled ? 'idle' : 'disabled', sessionId: null }
            : prev,
        );
      }, 2200);
    } catch {
      setDictation((prev) => ({
        ...prev,
        state: 'error',
        sessionId: sid,
        errorCode: 'stt_unavailable',
        errorMessage: 'Не удалось распознать на этом компьютере.',
        canRetryCopy: false,
      }));
    }
  }, [connectionMode, dictation.sessionId, stopWebRecorderResources]);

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
    if (webRecRef.current) return;
    setLastWebDictationText(null);
    const sid = `web_dict_${Date.now().toString(36)}`;
    dictationSessionRef.current = sid;
    setDictation((prev) => ({
      ...prev,
      state: 'starting',
      sessionId: sid,
      elapsedMs: 0,
      level: 0,
      errorCode: null,
      errorMessage: null,
      canRetryCopy: false,
      warningSecondsLeft: null,
    }));
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('no_mic');
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ctx = new AudioContext();
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const chunks: Float32Array[] = [];
      let latestRms = 0;
      let firstFrameSeen = false;
      processor.onaudioprocess = (ev) => {
        const input = ev.inputBuffer.getChannelData(0);
        chunks.push(new Float32Array(input));
        let sum = 0;
        for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
        latestRms = Math.min(1, Math.sqrt(sum / input.length) * 6);
        if (!firstFrameSeen) {
          firstFrameSeen = true;
          setDictation((prev) =>
            prev.sessionId === sid && prev.state === 'starting'
              ? { ...prev, state: 'recording', level: latestRms }
              : prev,
          );
        }
      };
      source.connect(processor);
      processor.connect(ctx.destination);
      const startedAt = Date.now();
      const timerId = window.setInterval(() => {
        const elapsed = Date.now() - startedAt;
        const remainingSec = Math.max(0, Math.ceil((60_000 - elapsed) / 1000));
        if (elapsed >= 60_000) {
          void handleDictationStop();
          return;
        }
        setDictation((prev) =>
          prev.sessionId === sid && prev.state === 'recording'
            ? {
                ...prev,
                elapsedMs: elapsed,
                level: latestRms,
                warningSecondsLeft: remainingSec <= 10 ? remainingSec : null,
              }
            : prev,
        );
      }, 140);
      webRecRef.current = {
        sessionId: sid,
        stream,
        ctx,
        processor,
        chunks,
        startedAt,
        timerId,
        cancelled: false,
      };
    } catch {
      setDictation((prev) => ({
        ...prev,
        state: 'error',
        sessionId: sid,
        errorCode: 'mic_permission',
        errorMessage: 'Разрешите доступ к микрофону и попробуйте ещё раз.',
        canRetryCopy: false,
      }));
    }
  }, [handleDictationStop]);

  const handleDictationCancel = useCallback(async () => {
    if (isTauriRuntime()) {
      await dictationCancel(dictation.sessionId ?? null).catch(() => {});
      return;
    }
    if (webRecRef.current) {
      webRecRef.current.cancelled = true;
      stopWebRecorderResources();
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
  }, [dictation.sessionId, stopWebRecorderResources]);

  const handleDictationRetryCopy = useCallback(async () => {
    if (isTauriRuntime()) {
      await dictationRetryCopy(dictation.sessionId ?? null).catch(() => {});
      return;
    }
    const pending = webPendingCopyRef.current;
    if (!pending || Date.now() > pending.expiresAt) {
      webPendingCopyRef.current = null;
      setDictation((prev) => ({
        ...prev,
        state: prev.enabled ? 'idle' : 'disabled',
        canRetryCopy: false,
      }));
      return;
    }
    const ok = await copyTextUniversal(pending.text);
    if (ok) {
      webPendingCopyRef.current = null;
      setDictation((prev) => ({
        ...prev,
        state: 'copied',
        canRetryCopy: false,
        errorCode: null,
        errorMessage: null,
      }));
      window.setTimeout(() => {
        setDictation((prev) =>
          prev.state === 'copied'
            ? { ...prev, state: prev.enabled ? 'idle' : 'disabled', sessionId: null }
            : prev,
        );
      }, 2200);
    }
  }, [dictation.sessionId]);

  const handleDictationDiscardPending = useCallback(async () => {
    if (isTauriRuntime()) {
      await dictationDiscardPending(dictation.sessionId ?? null).catch(() => {});
      return;
    }
    webPendingCopyRef.current = null;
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
    if (isTauriRuntime() && !dictation.enabled) {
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

  // ── Действия фермы (строго по явному meeting_id) ────────────────
  const handleJoinMeeting = async (req: JoinMeetingRequest) => {
    const check = validateMeetingUrl(req.url);
    if (!check.valid || !check.platform || !check.normalizedUrl) {
      throw new Error(check.error ?? 'Нужна ссылка Google Meet или Яндекс Телемоста.');
    }

    if (!isDemoMode) {
      if (connectionMode !== 'connected') {
        throw new Error('Не удалось связаться с Callega. Бот не подключён.');
      }
      const session = await callegaClient.joinMeeting({ ...req, url: check.normalizedUrl });
      const farmStatus: BotFarmStatus = {
        id: session.id,
        url: session.url,
        platform: session.platform,
        bot_profile_id: session.bot_profile_id,
        status: session.status,
        participants: session.participants,
        utterance_count: session.utterance_count,
        screen_count: session.screen_count,
        started_at: session.started_at,
        ended_at: session.ended_at,
        worker_pid: session.worker_pid,
        agent_attribution: session.agent_attribution,
      };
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
        .then((snap) =>
          setVoiceSnapshotsByMeeting((prev) => ({ ...prev, [session.id]: snap })),
        )
        .catch(() => {});
      setSelectedMeetingId(session.id);
      return;
    }

    // Явный Demo Preview («Попробовать на примере») — изолирован от реального списка встреч
    const demoId = `${check.platform === 'google_meet' ? 'gm' : 'yt'}_demo_${Date.now().toString(36)}`;
    const startedAt = new Date().toISOString();
    const builtIn = profiles.find((p) => p.profile.mode === 'callega_built_in');
    const profileId =
      req.bot_profile_id ?? builtIn?.profile.id ?? profiles[0]?.profile.id ?? 'bot_callega_default';
    const prof = profiles.find((p) => p.profile.id === profileId)?.profile;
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
    const demoBot: BotFarmStatus = {
      id: demoId,
      url: check.normalizedUrl,
      platform: check.platform,
      bot_profile_id: profileId,
      status: 'joining',
      participants: [],
      utterance_count: 0,
      screen_count: 0,
      started_at: startedAt,
    };
    setDemoFarmBots((prev) => [demoBot, ...prev]);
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
    if (!isDemoMode && connectionMode === 'connected') {
      await callegaClient.leaveMeeting(meetingId, 'user_requested');
      await syncFromDaemon();
      return;
    }
    if (!isDemoMode) return;
    setDemoFarmBots((prev) =>
      prev.map((b) =>
        b.id === meetingId ? { ...b, status: 'ended', ended_at: new Date().toISOString() } : b,
      ),
    );
    setDemoDialogue((prev) => ({ ...prev, [meetingId]: 'idle' }));
  };

  const handleSay = async (meetingId: string, text: string) => {
    if (!isDemoMode && connectionMode === 'connected') {
      await callegaClient.sayInMeeting(meetingId, { text });
      return;
    }
    if (!isDemoMode) return;
    const nextSeq = (demoUtterances[meetingId]?.length ?? 0) + 1;
    const botProfile = profiles.find(
      (p) => p.profile.id === demoFarmBots.find((b) => b.id === meetingId)?.bot_profile_id,
    );
    const demoUtterance: Utterance = {
      id: Date.now(),
      seq: nextSeq,
      meeting_id: meetingId,
      speaker: botProfile?.profile.display_name ?? 'Callega',
      text,
      start_ms: nextSeq * 10_000,
      end_ms: nextSeq * 10_000 + 3000,
      is_bot: true,
      source: 'bot_say',
      created_at: new Date().toISOString(),
    };
    setDemoUtterances((prev) => ({
      ...prev,
      [meetingId]: [...(prev[meetingId] ?? []), demoUtterance],
    }));
  };



  const handleCaptureScreen = async (meetingId: string) => {
    if (!isDemoMode && connectionMode === 'connected') {
      await callegaClient.captureScreen(meetingId);
      return;
    }
    if (!isDemoMode) return;
    const count = (demoScreens[meetingId]?.length ?? 0) + 1;
    const frame: ScreenFrame = {
      frame_id: `f_${String(count).padStart(4, '0')}`,
      dhash: '0000000000000000',
      presenter: 'Пример',
      file_path: `screens/f_${String(count).padStart(4, '0')}.webp`,
      width: 1920,
      height: 1080,
      size_bytes: 124_000,
      digest_text: `Пример кадра #${count}`,
      is_revisit: false,
      captured_at: new Date().toISOString(),
    };
    setDemoScreens((prev) => ({
      ...prev,
      [meetingId]: [frame, ...(prev[meetingId] ?? [])],
    }));
  };

  const handleEnsureSummary = async (meetingId: string) => {
    if (isDemoMode) {
      if (demoSummaries[meetingId]) return;
      await handleGenerateSummary(meetingId);
      return;
    }
    if (connectionMode !== 'connected') return;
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

  const handleGenerateSummary = async (meetingId: string) => {
    if (!isDemoMode && connectionMode === 'connected') {
      const generated = await callegaClient.generateSummary(meetingId);
      setSummariesByMeeting((prev) => ({ ...prev, [meetingId]: generated }));
      return;
    }
    if (!isDemoMode) return;
    const list = demoUtterances[meetingId] ?? [];
    const hasLlmKey = Boolean(serviceConfig.llm.api_key?.trim());
    const generated: MeetingSummary = {
      meeting_id: meetingId,
      executive_summary:
        list.length > 0
          ? `Сводка по ${list.length} репликам созвона. В реальной встрече AI-брифинг автоматически анализирует весь транскрипт и кадры демонстрации экрана.`
          : 'Реплик в этом примере пока нет.',
      key_topics: ['Статус релиза и задачи команды', 'Локальный стек STT/TTS'],
      completed_work: ['Проверен запуск и запись расшифровки встречи'],
      key_decisions: ['Пример решения для демонстрации интерфейса.'],
      action_plan: [
        {
          owner: 'Команда',
          task: 'Проверить работу помощника на реальной встрече',
          priority: 'medium',
          due_hint: 'сегодня',
        },
      ],
      open_questions: ['Нужно ли подключить облачный LLM-ключ для автоматических AI-сводок?'],
      generated_at: new Date().toISOString(),
      source: hasLlmKey ? 'llm' : 'offline',
      model: hasLlmKey ? (serviceConfig.llm.model || 'gpt-4o-mini') : null,
    };
    setDemoSummaries((prev) => ({ ...prev, [meetingId]: generated }));
  };

  // ── Voice Mode v1 (live voice, stop/resume, global defaults) ───
  const handleUpdateMeetingVoice = async (
    meetingId: string,
    config: VoiceModeConfig,
    suspended = false,
  ) => {
    if (!isDemoMode && connectionMode === 'connected') {
      const currentRev = voiceSnapshotsByMeeting[meetingId]?.effective_voice.voice_revision ?? 0;
      try {
        const snap = await callegaClient.putMeetingVoice(meetingId, {
          expected_voice_revision: currentRev,
          config,
          suspended,
        });
        setVoiceSnapshotsByMeeting((prev) => ({ ...prev, [meetingId]: snap }));
        return;
      } catch (err) {
        if (err instanceof CallegaApiError && err.code === 'revision_conflict') {
          void callegaClient
            .getMeetingVoice(meetingId)
            .then((fresh) =>
              setVoiceSnapshotsByMeeting((prev) => ({ ...prev, [meetingId]: fresh })),
            )
            .catch(() => {});
        }
        throw err;
      }
    }
    if (!isDemoMode) return;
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
  };

  const handleVoiceStop = async (meetingId: string) => {
    if (!isDemoMode && connectionMode === 'connected') {
      await callegaClient.voiceStop(meetingId);
      setVoiceSnapshotsByMeeting((prev) => {
        const cur = prev[meetingId];
        if (!cur) return prev;
        return {
          ...prev,
          [meetingId]: { ...cur, emergency_muted: true, stage: 'idle', reason: 'paused' },
        };
      });
      void callegaClient
        .getMeetingVoice(meetingId)
        .then((fresh) =>
          setVoiceSnapshotsByMeeting((prev) => ({ ...prev, [meetingId]: fresh })),
        )
        .catch(() => {});
      return;
    }
    if (!isDemoMode) return;
    setDemoVoiceSnapshots((prev) => {
      const cur = prev[meetingId];
      if (!cur) return prev;
      return {
        ...prev,
        [meetingId]: { ...cur, emergency_muted: true, stage: 'idle', reason: 'paused' },
      };
    });
  };

  const handleVoiceResumeOutput = async (meetingId: string) => {
    if (!isDemoMode && connectionMode === 'connected') {
      const snap = await callegaClient.voiceResumeOutput(meetingId);
      setVoiceSnapshotsByMeeting((prev) => ({ ...prev, [meetingId]: snap }));
      return;
    }
    if (!isDemoMode) return;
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
  };



  // ── 1-Click Hermes Agent ───────────────────────────────────────
  const handleRefreshHermesStatus = async () => {
    if (connectionMode !== 'connected') {
      setHermesStatus(OFFLINE_HERMES_STATUS);
      return;
    }
    const res = await callegaClient.getHermesStatus();
    setHermesStatus(res);
  };

  const handleCreateHermesBinding = async (
    req: CreateHermesBindingRequest,
  ): Promise<HermesBinding> => {
    if (connectionMode !== 'connected') {
      throw new Error(
        'Запустите callega-daemon, чтобы подключить профиль к локальному Hermes Agent.',
      );
    }
    const { binding } = await callegaClient.createHermesBinding(req);
    const refreshed = await callegaClient.getHermesStatus().catch(() => null);
    if (refreshed) {
      setHermesStatus(refreshed);
    } else {
      setHermesStatus((prev) => ({
        ...prev,
        count: prev.bindings.some((b) => b.id === binding.id)
          ? prev.bindings.length
          : prev.bindings.length + 1,
        bindings: [binding, ...prev.bindings.filter((b) => b.id !== binding.id)],
      }));
    }
    return binding;
  };

  const handleRevokeHermesBinding = async (bindingId: string) => {
    if (connectionMode !== 'connected') {
      throw new Error('Служба Callega недоступна.');
    }
    const { binding } = await callegaClient.revokeHermesBinding(bindingId);
    const refreshed = await callegaClient.getHermesStatus().catch(() => null);
    if (refreshed) {
      setHermesStatus(refreshed);
    } else {
      setHermesStatus((prev) => ({
        ...prev,
        bindings: prev.bindings.map((b) => (b.id === binding.id ? binding : b)),
      }));
    }
  };

  // ── Профили ботов (с ETag / If-Match) ────────────────────────────
  const handleSaveProfile = async (
    profile: BotProfile,
    isNew: boolean,
    ifMatch?: number | string | null,
  ) => {
    if (connectionMode === 'connected') {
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
        return;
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
    }
    const assignedId = profile.id || `bot_demo_${Date.now().toString(36)}`;
    const nextRev = isNew ? 1 : (profile.profile_revision || 1) + 1;
    const item: BotProfileItem = {
      profile: { ...profile, id: assignedId, profile_revision: nextRev },
      sandbox_verification: {
        bot_id: assignedId,
        enforced: true,
        strict: true,
        allowed_tools: profile.sandbox.allowed_tools,
        reason: 'Локальная проверка Demo Preview (CE Sandbox Strict).',
      },
      etag: `"${nextRev}"`,
    };
    setProfiles((prev) => {
      const exists = prev.some((p) => p.profile.id === assignedId);
      return exists
        ? prev.map((p) => (p.profile.id === assignedId ? item : p))
        : [...prev, item];
    });
  };

  const handleDeleteProfile = async (botId: string) => {
    if (connectionMode === 'connected') {
      await callegaClient.deleteBot(botId);
    }
    setProfiles((prev) => prev.filter((p) => p.profile.id !== botId));
  };

  const handleLoadTranscript = useCallback(
    async (meetingId: string): Promise<Utterance[]> => {
      const cached = (isDemoMode ? demoUtterances : utterancesByMeeting)[meetingId];
      if (cached && cached.length > 0) return cached;
      if (!isDemoMode && connectionMode === 'connected') {
        const res = await callegaClient.getTranscript(meetingId, { limit: 1000 });
        setUtterancesByMeeting((prev) => ({ ...prev, [meetingId]: res.utterances }));
        return res.utterances;
      }
      return [];
    },
    [isDemoMode, demoUtterances, utterancesByMeeting, connectionMode],
  );

  // ── Сервисы STT/TTS ─────────────────────────────────────────────
  const handleSaveServiceConfig = async (cfg: ServiceConfig) => {
    if (connectionMode === 'connected') {
      const saved = await callegaClient.putServiceConfig(cfg);
      setServiceConfig(saved);
      return;
    }
    setServiceConfig(cfg);
  };

  const handleProbeHealth = async () => {
    if (connectionMode === 'connected') {
      const res = await callegaClient.getServicesHealth();
      setServiceHealth(res.services);
      return;
    }
    throw new Error('callega-daemon недоступен — запустите локальную службу для проверки STT/TTS.');
  };

  const handleDownloadSttModel = useCallback(
    async (modelId: string): Promise<SttModelsCatalogResponse> => {
      if (connectionMode === 'connected') {
        const res = await callegaClient.downloadSttModel(modelId);
        const target = res.models.find((m) => m.id === modelId);
        if (res.engine_state === 'ready' || (target?.installed && !target.downloading)) {
          const health = await callegaClient.getServicesHealth().catch(() => null);
          if (health) setServiceHealth(health.services);
        }
        return res;
      }
      return {
        ...DEMO_STT_MODELS_CATALOG,
        selected_model_id: modelId,
        models: DEMO_STT_MODELS_CATALOG.models.map((m) =>
          m.id === modelId ? { ...m, installed: true, downloading: false } : m,
        ),
      };
    },
    [connectionMode],
  );

  const handleInstallLocalStt = async (includeTts: boolean): Promise<InstallProvisionStatus> => {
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
      message: 'callega-daemon не запущен. Запустите локальную службу для 1-клик установки STT/TTS.',
      steps: [
        {
          name: 'Подключение к callega-daemon',
          status: 'failed',
          detail: 'HTTP 127.0.0.1:47821 не отвечает',
        },
      ],
      updated_at: new Date().toISOString(),
    };
  };

  // Строго разделяем примеры (demo) и реальные встречи (live); не смешиваем с историей
  const activeSelectedMeetingId = isDemoMode ? demoSelectedMeetingId : selectedMeetingId;
  const activeUtterancesByMeeting = isDemoMode ? demoUtterances : utterancesByMeeting;
  const activeScreensByMeeting = isDemoMode ? demoScreens : screensByMeeting;
  const activeSummariesByMeeting = isDemoMode ? demoSummaries : summariesByMeeting;
  const activeDialogueByMeeting = isDemoMode ? demoDialogue : dialogueByMeeting;
  const activeVoiceSnapshotsByMeeting = isDemoMode ? demoVoiceSnapshots : voiceSnapshotsByMeeting;

  // Строго только живые боты из /api/v1/farm (или демо-ферма в режиме Демо) — без подмешивания истории
  const visibleFarmBots = useMemo(
    () => (isDemoMode ? demoFarmBots : farmBots),
    [isDemoMode, demoFarmBots, farmBots],
  );

  // В демо-режиме всегда включаем демо-профили, чтобы bot_ce_colleague разрешался в имя
  const visibleProfiles = useMemo(() => {
    if (!isDemoMode) return profiles;
    const existingIds = new Set(profiles.map((p) => p.profile.id));
    const missingDemo = DEMO_BOT_PROFILES.filter((d) => !existingIds.has(d.profile.id));
    return [...missingDemo, ...profiles];
  }, [isDemoMode, profiles]);

  // Счётчик «В звонке» строго по in_call на реальных встречах (без joining, lobby и демо)
  const inCallCount = useMemo(
    () => (connectionMode === 'connected' ? farmBots.filter((b) => b.status === 'in_call').length : 0),
    [connectionMode, farmBots],
  );

  return (
    <div
      className={
        detailViewOpen
          ? 'relative flex h-screen flex-col overflow-hidden'
          : 'relative flex min-h-screen flex-col'
      }
      style={detailViewOpen ? { height: '100dvh' } : undefined}
    >
      {/* Subtle Film Grain слой */}
      <div className="callega-grain-overlay" aria-hidden="true" />

      <TopHeader
        settingsOpen={settingsOpen}
        onSelectHome={handleSelectHome}
        onOpenSettings={() => openSettingsTab('speech')}
        connectionMode={connectionMode}
        demoPreviewActive={isDemoMode}
        inCallCount={inCallCount}
        dictation={dictation}
        onDictationTrigger={handleDictationTrigger}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onReconnect={handleReconnect}
        settingsTriggerRef={settingsTriggerRef}
      />

      <main
        className={
          detailViewOpen
            ? 'flex min-h-0 w-full flex-1 flex-col overflow-hidden'
            : 'flex min-h-0 w-full flex-1 flex-col'
        }
      >
        <FarmWorkspace
          homeResetNonce={homeResetNonce}
          onDetailOpenChange={setDetailViewOpen}
          bots={visibleFarmBots}
          meetingsHistory={isDemoMode ? DEMO_MEETINGS_HISTORY : meetingsHistory}
          profiles={visibleProfiles}
          selectedMeetingId={activeSelectedMeetingId}
          onSelectMeeting={(id) => {
            if (isDemoMode) {
              setDemoSelectedMeetingId(id);
            } else {
              setSelectedMeetingId(id);
            }
          }}
          utterancesByMeeting={activeUtterancesByMeeting}
          screensByMeeting={activeScreensByMeeting}
          summariesByMeeting={activeSummariesByMeeting}
          dialogueByMeeting={activeDialogueByMeeting}
          voiceSnapshotsByMeeting={activeVoiceSnapshotsByMeeting}
          voicePresets={voicePresets}
          hermesStatus={hermesStatus}
          connectionMode={connectionMode}
          demoPreviewActive={isDemoMode}
          isOfflineDemo={isOfflineDemo}
          serviceConfig={serviceConfig}
          serviceHealth={isDemoMode ? DEMO_SERVICE_HEALTH : serviceHealth}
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
        serviceConfig={serviceConfig}
        serviceHealth={isDemoMode ? DEMO_SERVICE_HEALTH : serviceHealth}
        hermesStatus={hermesStatus}
        profiles={profiles}
        connectionMode={connectionMode}
        isOfflineDemo={isOfflineDemo}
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
        onCreateRemotePairing={() => callegaClient.createRemotePairing()}
        onReconnect={handleReconnect}
      />

      <DictationWidget
        snapshot={dictation}
        lastWebText={lastWebDictationText}
        onStop={() => void handleDictationStop()}
        onCancel={() => void handleDictationCancel()}
        onRetryCopy={() => void handleDictationRetryCopy()}
        onDiscardPending={() => void handleDictationDiscardPending()}
        onOpenSettings={() => openSettingsTab('dictation')}
        onOpenMicSettings={handleOpenMicSettings}
        onDismissError={handleDismissDictationError}
        onDismissWebResult={() => setLastWebDictationText(null)}
      />
    </div>
  );
}
