import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  Keyboard,
  Layers,
  Pencil,
  Play,
  QrCode,
  RefreshCw,
  Save,
  Settings,
  Smartphone,
  Sparkles,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import { callegaClient } from '../api/client';
import type {
  BotProfileItem,
  ConnectionMode,
  DictationConfigureRequest,
  DictationMode,
  DictationPrereqsReport,
  DictationSnapshot,
  HermesStatusResponse,
  InstallProvisionStatus,
  IslandState,
  RemotePairingResponse,
  ServiceConfig,
  ServiceHealthStatus,
  SttMode,
  SttModelDescriptor,
  SttModelsCatalogResponse,
  TailscaleEnableResponse,
  TailscaleStatus,
} from '../api/types';
import {
  copyTextUniversal,
  isTauriRuntime,
  islandGetState,
  islandSetExcludeCapture,
  islandSetVisible,
  listenIslandState,
  openDataDir,
} from '../api/tauriBridge';
import { DEMO_STT_MODELS_CATALOG } from '../data/demoData';
import { captureShortcutFromKeyboardEvent } from '../utils/dictationHotkeys';
import { encodeQrMatrix, qrMatrixToSvgPath } from '../utils/qrSvg';

export type SettingsTabId = 'speech' | 'dictation' | 'remote' | 'system';

interface SettingsDrawerProps {
  open: boolean;
  initialTab?: SettingsTabId;
  onClose: () => void;
  returnFocusTo: React.RefObject<HTMLButtonElement | null>;
  theme: 'dark' | 'light';
  onSetTheme: (theme: 'dark' | 'light') => void;
  serviceConfig: ServiceConfig;
  serviceHealth: ServiceHealthStatus[];
  hermesStatus: HermesStatusResponse;
  profiles: BotProfileItem[];
  connectionMode: ConnectionMode;
  isOfflineDemo: boolean;
  daemonUrl: string;
  dictation: DictationSnapshot;
  dictationPrereqs: DictationPrereqsReport | null;
  chimesEnabled: boolean;
  onSetChimesEnabled: (enabled: boolean) => void;
  onConfigureDictation: (req: DictationConfigureRequest) => Promise<DictationSnapshot>;
  onTryDictation: () => void;
  onCheckDictationPrereqs: () => Promise<DictationPrereqsReport | null>;
  onOpenMicSettings: () => void;
  onSaveServiceConfig: (cfg: ServiceConfig) => Promise<void>;
  onRefreshHermesStatus: () => Promise<void>;
  onRevokeHermesBinding: (bindingId: string) => Promise<void>;
  onProbeHealth: () => Promise<void>;
  onInstallLocalStt: (includeTts: boolean) => Promise<InstallProvisionStatus>;
  onCreateRemotePairing: () => Promise<RemotePairingResponse>;
  onReconnect: () => void;
  onOpenProfiles?: () => void;
}

const LLM_BRIEFING_PRESETS: Array<{
  id: string;
  label: string;
  endpoint: string;
  model: string;
  needsKey: boolean;
}> = [
  {
    id: 'openai',
    label: 'OpenAI',
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    needsKey: true,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    endpoint: 'https://openrouter.ai/api/v1',
    model: 'openai/gpt-4o-mini',
    needsKey: true,
  },
  {
    id: 'ollama',
    label: 'Local Ollama',
    endpoint: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    needsKey: false,
  },
];

const FALLBACK_STT_MODELS: SttModelDescriptor[] = DEMO_STT_MODELS_CATALOG.models;

const CLOUD_API_PRESETS = [
  { id: 'openai', label: 'OpenAI', endpoint: 'https://api.openai.com/v1', model: 'whisper-1' },
  {
    id: 'groq',
    label: 'Groq',
    endpoint: 'https://api.groq.com/openai/v1',
    model: 'whisper-large-v3-turbo',
  },
  {
    id: 'callega_cloud',
    label: 'Callega Cloud',
    endpoint: 'https://api.callega.ai/v1',
    model: 'gigaam-v4',
  },
  { id: 'custom', label: 'Свой', endpoint: '', model: '' },
];

function modelRuScore(model: SttModelDescriptor): number {
  const q = model.ru_quality.toLowerCase();
  if (model.id.startsWith('gigaam') || q.includes('отлично') || q.includes('sota')) return 5;
  if (q.includes('очень хорошо')) return 4;
  if (q.includes('хорошо')) return 3;
  if (q.includes('базово')) return 2;
  return 3;
}

function modelSpeedScore(model: SttModelDescriptor): number {
  const s = model.speed_tier.toLowerCase();
  if (s.includes('молниеносно') || s.includes('очень быстро')) return 5;
  if (s.includes('быстро')) return 4;
  if (s.includes('средне')) return 3;
  return 2;
}

function modelSizeScore(model: SttModelDescriptor): number {
  if (model.size_mb <= 260) return 5;
  if (model.size_mb <= 450) return 4;
  if (model.size_mb <= 650) return 3;
  if (model.size_mb <= 900) return 2;
  return 1;
}

function formatBackendLabel(backend?: string | null): string | null {
  const clean = backend?.trim();
  if (!clean) return null;
  if (/^vulkan/i.test(clean)) return 'Vulkan';
  if (/^metal/i.test(clean)) return 'Metal';
  if (/^cuda/i.test(clean)) return 'CUDA';
  if (/^cpu/i.test(clean)) return 'CPU';
  return clean;
}

function isSttCatalogBusy(cat: SttModelsCatalogResponse): boolean {
  return Boolean(
    cat.runtime_downloading ||
      cat.engine_state === 'downloading' ||
      cat.engine_state === 'loading' ||
      cat.models.some((m) => m.downloading),
  );
}

function modelFootnote(model: SttModelDescriptor): string {
  if (model.id === 'gigaam-v4') return 'Без Docker · CPU/GPU';
  if (model.id === 'parakeet-tdt-v3') return 'Топ для английского и EU';
  if (model.id === 'whisper-large-v3-turbo') return 'Лучше с GPU · 99 языков';
  if (model.id === 'whisper-small') return 'Лёгкий мультиязычный запасной вариант';
  return model.runtime;
}

function MetricBars({ value }: { value: number }) {
  return (
    <span className="v3-metric-bars" aria-label={`${value} из 5`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <i key={n} data-filled={n <= value ? 'true' : 'false'} />
      ))}
    </span>
  );
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selector =
    'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => el.offsetParent !== null,
  );
}

export function SettingsDrawer({
  open,
  initialTab,
  onClose,
  returnFocusTo,
  theme,
  onSetTheme,
  serviceConfig,
  serviceHealth,
  hermesStatus,
  profiles: _profiles,
  connectionMode,
  isOfflineDemo,
  daemonUrl,
  dictation,
  dictationPrereqs: _dictationPrereqs,
  chimesEnabled,
  onSetChimesEnabled,
  onConfigureDictation,
  onTryDictation,
  onCheckDictationPrereqs,
  onOpenMicSettings: _onOpenMicSettings,
  onSaveServiceConfig,
  onRefreshHermesStatus,
  onRevokeHermesBinding,
  onProbeHealth,
  onInstallLocalStt,
  onCreateRemotePairing,
  onReconnect,
  onOpenProfiles: _onOpenProfiles,
}: SettingsDrawerProps) {
  void _profiles;
  void _dictationPrereqs;
  void _onOpenMicSettings;
  void _onOpenProfiles;

  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab ?? 'speech');
  const [draft, setDraft] = useState<ServiceConfig>(serviceConfig);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [showLlmApiKey, setShowLlmApiKey] = useState(false);
  const [probing, setProbing] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [sttCatalog, setSttCatalog] = useState<SttModelsCatalogResponse>({
    ...DEMO_STT_MODELS_CATALOG,
    selected_model_id:
      serviceConfig.stt.model &&
      FALLBACK_STT_MODELS.some((m) => m.id === serviceConfig.stt.model)
        ? serviceConfig.stt.model
        : DEMO_STT_MODELS_CATALOG.selected_model_id,
  });
  const [selectingModelId, setSelectingModelId] = useState<string | null>(null);
  const [downloadingModelId, setDownloadingModelId] = useState<string | null>(null);
  const [deletingModelId, setDeletingModelId] = useState<string | null>(null);
  const [confirmDeleteModelId, setConfirmDeleteModelId] = useState<string | null>(null);
  const [confirmRevokeHermesId, setConfirmRevokeHermesId] = useState<string | null>(null);
  const [llmKeysByEndpoint, setLlmKeysByEndpoint] = useState<Record<string, string>>(() => {
    const ep = (serviceConfig.llm.endpoint || '').replace(/\/+$/, '');
    return ep && serviceConfig.llm.api_key ? { [ep]: serviceConfig.llm.api_key } : {};
  });
  const [sttCloudKeysByProvider, setSttCloudKeysByProvider] = useState<Record<string, string>>(() => {
    const prov = serviceConfig.stt.provider || 'openai';
    return serviceConfig.stt.mode === 'cloud_api' && serviceConfig.stt.api_key
      ? { [prov]: serviceConfig.stt.api_key }
      : {};
  });
  const wasSttBusyRef = useRef(false);

  const [capturingHotkey, setCapturingHotkey] = useState(false);
  const [dictationBusy, setDictationBusy] = useState(false);
  const [dictationFeedback, setDictationFeedback] = useState<{
    kind: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [islandState, setIslandState] = useState<IslandState>({
    visible: false,
    mode: 'collapsed',
    exclude_from_capture: false,
    capture_exclusion_supported: isTauriRuntime(),
  });
  const [islandBusy, setIslandBusy] = useState(false);

  const [tailscaleStatus, setTailscaleStatus] = useState<TailscaleStatus | null>(null);
  const [tailscaleLoading, setTailscaleLoading] = useState(false);
  const [tailscaleBusy, setTailscaleBusy] = useState(false);
  const [tailscaleEnableInfo, setTailscaleEnableInfo] =
    useState<TailscaleEnableResponse | null>(null);
  const [tailscaleError, setTailscaleError] = useState<string | null>(null);
  const [copiedTailscale, setCopiedTailscale] = useState(false);

  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingResult, setPairingResult] = useState<RemotePairingResponse | null>(null);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [copiedPairing, setCopiedPairing] = useState(false);

  const capturingHotkeyRef = useRef(false);
  useEffect(() => {
    capturingHotkeyRef.current = capturingHotkey;
  }, [capturingHotkey]);

  const prevOpenRef = useRef(false);
  const drawerTeardownRef = useRef<(() => void) | null>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    setDraft(serviceConfig);
    const ep = (serviceConfig.llm.endpoint || '').replace(/\/+$/, '');
    if (ep && serviceConfig.llm.api_key) {
      setLlmKeysByEndpoint((prev) => ({ ...prev, [ep]: serviceConfig.llm.api_key ?? '' }));
    }
    if (serviceConfig.stt.mode === 'cloud_api' && serviceConfig.stt.api_key) {
      const prov = serviceConfig.stt.provider || 'openai';
      setSttCloudKeysByProvider((prev) => ({ ...prev, [prov]: serviceConfig.stt.api_key ?? '' }));
    }
  }, [serviceConfig]);

  useEffect(() => {
    if (!open) {
      setCapturingHotkey(false);
      setShowLlmApiKey(false);
      setConfirmDeleteModelId(null);
      setConfirmRevokeHermesId(null);
      return;
    }
    if (initialTab) {
      setActiveTab(initialTab);
      setNotice(null);
    }
  }, [open, initialTab]);

  const loadSttCatalog = useCallback(async () => {
    if (connectionMode !== 'connected') {
      setSttCatalog({
        ...DEMO_STT_MODELS_CATALOG,
        selected_model_id:
          serviceConfig.stt.model &&
          FALLBACK_STT_MODELS.some((m) => m.id === serviceConfig.stt.model)
            ? serviceConfig.stt.model
            : DEMO_STT_MODELS_CATALOG.selected_model_id,
      });
      return;
    }
    try {
      const res = await callegaClient.getSttModels();
      if (res && Array.isArray(res.models) && res.models.length > 0) {
        setSttCatalog(res);
        wasSttBusyRef.current = isSttCatalogBusy(res);
      }
    } catch {
      // keep fallback catalog
    }
  }, [connectionMode, serviceConfig.stt.model]);

  const sttCatalogBusy = useMemo(() => isSttCatalogBusy(sttCatalog), [sttCatalog]);

  // Auto-poll getSttModels() every 800ms while engine or any model is downloading/loading
  useEffect(() => {
    if (!open || connectionMode !== 'connected' || !sttCatalogBusy) return;
    wasSttBusyRef.current = true;
    let cancelled = false;
    let inFlight = false;
    const tick = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const next = await callegaClient.getSttModels();
        if (cancelled || !next || !Array.isArray(next.models) || next.models.length === 0) return;
        setSttCatalog(next);
        const stillBusy = isSttCatalogBusy(next);
        if (!stillBusy && wasSttBusyRef.current) {
          wasSttBusyRef.current = false;
          if (next.engine_state === 'ready' || next.models.some((m) => m.installed)) {
            void onProbeHealth().catch(() => {});
          }
        }
      } catch {
        // ignore transient poll error
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => {
      void tick();
    }, 800);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, connectionMode, sttCatalogBusy, onProbeHealth]);

  const loadTailscaleStatus = useCallback(async () => {
    if (connectionMode !== 'connected') {
      setTailscaleStatus(null);
      return;
    }
    setTailscaleLoading(true);
    setTailscaleError(null);
    try {
      const st = await callegaClient.getTailscaleStatus();
      setTailscaleStatus(st);
    } catch (err) {
      setTailscaleStatus(null);
      setTailscaleError(
        err instanceof Error ? err.message : 'Не удалось проверить статус Tailscale',
      );
    } finally {
      setTailscaleLoading(false);
    }
  }, [connectionMode]);

  useEffect(() => {
    if (!open) return;
    void loadSttCatalog();
    void loadTailscaleStatus();

    let active = true;
    let unlisten: (() => void) | null = null;
    void islandGetState().then((st) => {
      if (active) setIslandState(st);
    });
    void listenIslandState((st) => {
      if (active) setIslandState(st);
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [open, loadSttCatalog, loadTailscaleStatus]);

  const isConfigDirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(serviceConfig),
    [draft, serviceConfig],
  );

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open === wasOpen) return;

    if (open) {
      const prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      const focusTimer = window.setTimeout(() => closeBtnRef.current?.focus(), 0);

      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          if (capturingHotkeyRef.current) {
            event.preventDefault();
            event.stopPropagation();
            setCapturingHotkey(false);
            setDictationFeedback(null);
            return;
          }
          event.preventDefault();
          onCloseRef.current();
          return;
        }
        if (event.key !== 'Tab' || !panelRef.current) return;
        const focusables = getFocusableElements(panelRef.current);
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (!active || active === first || !panelRef.current.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !panelRef.current.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      };

      document.addEventListener('keydown', handleKeyDown, true);
      drawerTeardownRef.current = () => {
        window.clearTimeout(focusTimer);
        document.removeEventListener('keydown', handleKeyDown, true);
        document.body.style.overflow = prevOverflow;
      };
      return;
    }

    drawerTeardownRef.current?.();
    drawerTeardownRef.current = null;
    window.setTimeout(() => returnFocusTo.current?.focus(), 0);
  }, [open, returnFocusTo]);

  useEffect(
    () => () => {
      drawerTeardownRef.current?.();
      drawerTeardownRef.current = null;
    },
    [],
  );

  const tailscaleShareUrl = useMemo(() => {
    if (tailscaleEnableInfo?.pairing_url) return tailscaleEnableInfo.pairing_url;
    if (tailscaleStatus?.serve_active && tailscaleStatus.https_url) {
      return tailscaleStatus.https_url;
    }
    return null;
  }, [tailscaleEnableInfo, tailscaleStatus]);

  const tailscaleQrMatrix = useMemo(
    () => (tailscaleShareUrl ? encodeQrMatrix(tailscaleShareUrl) : null),
    [tailscaleShareUrl],
  );
  const tailscaleQrPath = useMemo(
    () => (tailscaleQrMatrix ? qrMatrixToSvgPath(tailscaleQrMatrix) : ''),
    [tailscaleQrMatrix],
  );

  const pairingUrl = useMemo(() => {
    if (!pairingResult) return null;
    const direct =
      pairingResult.pairing_url || pairingResult.url || pairingResult.webapp_url || null;
    if (direct) return direct;
    if (pairingResult.token) {
      const base = pairingResult.lan_ip ? `http://${pairingResult.lan_ip}:47821` : daemonUrl;
      return `${base}/?token=${encodeURIComponent(pairingResult.token)}`;
    }
    return null;
  }, [pairingResult, daemonUrl]);

  const lanQrMatrix = useMemo(() => (pairingUrl ? encodeQrMatrix(pairingUrl) : null), [pairingUrl]);
  const lanQrPath = useMemo(
    () => (lanQrMatrix ? qrMatrixToSvgPath(lanQrMatrix) : ''),
    [lanQrMatrix],
  );

  if (!open) return null;

  const sttHealth = serviceHealth.find(
    (h) => h.kind === 'stt' || h.service_id === 'stt-gigaam' || h.service_id === 'stt-manual',
  );
  const sttReady =
    sttHealth?.state === 'ready' ||
    (serviceConfig.stt.mode === 'cloud_api' &&
      Boolean(serviceConfig.stt.endpoint && serviceConfig.stt.api_key));

  const activeBindings = hermesStatus.bindings.filter((b) => b.status !== 'revoked');
  const inTauri = isTauriRuntime();

  const handleSttModeSwitch = (mode: SttMode) => {
    setNotice(null);
    setConfirmDeleteModelId(null);
    setDraft((prev) => {
      if (prev.stt.mode === mode) return prev;
      if (mode === 'local_one_click') {
        const isKnownLocalModel =
          Boolean(prev.stt.model) && sttCatalog.models.some((m) => m.id === prev.stt.model);
        return {
          ...prev,
          stt: {
            ...prev.stt,
            mode,
            provider: null,
            endpoint: null,
            api_key: null,
            model: isKnownLocalModel
              ? prev.stt.model
              : sttCatalog.selected_model_id || 'gigaam-v4',
          },
        };
      }
      if (mode === 'manual') {
        const currentEp = prev.stt.endpoint || '';
        const looksCloud = CLOUD_API_PRESETS.some(
          (p) => p.endpoint && currentEp.startsWith(p.endpoint),
        );
        return {
          ...prev,
          stt: {
            ...prev.stt,
            mode,
            provider: null,
            api_key: null,
            endpoint: !currentEp || looksCloud ? 'http://127.0.0.1:8765' : currentEp,
            model: prev.stt.model || 'gigaam-v4',
          },
        };
      }
      // cloud_api
      const prov = prev.stt.provider || 'openai';
      const preset = CLOUD_API_PRESETS.find((p) => p.id === prov) ?? CLOUD_API_PRESETS[0];
      const currentEp = prev.stt.endpoint || '';
      const looksLocal = currentEp.includes('127.0.0.1') || currentEp.includes('localhost');
      return {
        ...prev,
        stt: {
          ...prev.stt,
          mode,
          provider: preset.id,
          endpoint: !currentEp || looksLocal ? preset.endpoint : currentEp,
          model:
            !prev.stt.model || sttCatalog.models.some((m) => m.id === prev.stt.model)
              ? preset.model || 'whisper-1'
              : prev.stt.model,
          api_key: sttCloudKeysByProvider[preset.id] || null,
        },
      };
    });
  };

  const handleSelectSttModel = async (modelId: string) => {
    setSelectingModelId(modelId);
    setConfirmDeleteModelId(null);
    setNotice(null);
    try {
      if (connectionMode === 'connected') {
        const updated = await callegaClient.selectSttModel(modelId);
        setSttCatalog(updated);
        wasSttBusyRef.current = isSttCatalogBusy(updated);
        const nextDraft: ServiceConfig = {
          ...draft,
          stt: { ...draft.stt, mode: 'local_one_click', model: modelId },
        };
        setDraft(nextDraft);
        await onSaveServiceConfig(nextDraft).catch(() => {});
        if (!isSttCatalogBusy(updated)) {
          await onProbeHealth().catch(() => {});
        }
      } else {
        setSttCatalog((prev) => ({ ...prev, selected_model_id: modelId }));
        const nextDraft: ServiceConfig = {
          ...draft,
          stt: { ...draft.stt, mode: 'local_one_click', model: modelId },
        };
        setDraft(nextDraft);
        await onSaveServiceConfig(nextDraft);
      }
      const modelName =
        sttCatalog.models.find((m) => m.id === modelId)?.name ?? modelId;
      setNotice({ kind: 'ok', text: `Активная модель STT: ${modelName}.` });
    } catch (err) {
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Не удалось переключить модель STT',
      });
    } finally {
      setSelectingModelId(null);
    }
  };

  const handleDownloadSttModel = async (modelId: string) => {
    setDownloadingModelId(modelId);
    setConfirmDeleteModelId(null);
    setNotice(null);
    try {
      if (connectionMode === 'connected') {
        const updated = await callegaClient.downloadSttModel(modelId);
        setSttCatalog(updated);
        const busy = isSttCatalogBusy(updated);
        wasSttBusyRef.current = busy;
        if (!busy && (updated.engine_state === 'ready' || updated.models.find((m) => m.id === modelId)?.installed)) {
          await onProbeHealth().catch(() => {});
        }
      } else {
        setSttCatalog((prev) => ({
          ...prev,
          selected_model_id: modelId,
          runtime_ready: true,
          engine_state: 'ready',
          models: prev.models.map((m) =>
            m.id === modelId
              ? { ...m, installed: true, downloading: false, download_progress_pct: 100, error: null }
              : m,
          ),
        }));
        const modelName = sttCatalog.models.find((m) => m.id === modelId)?.name ?? modelId;
        setNotice({ kind: 'ok', text: `Модель ${modelName} готова (демо).` });
      }
    } catch (err) {
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Не удалось начать загрузку модели',
      });
    } finally {
      setDownloadingModelId(null);
    }
  };

  const handleDeleteSttModel = async (modelId: string) => {
    setDeletingModelId(modelId);
    setConfirmDeleteModelId(null);
    setNotice(null);
    try {
      if (connectionMode === 'connected') {
        const updated = await callegaClient.deleteSttModel(modelId);
        setSttCatalog(updated);
        await onProbeHealth().catch(() => {});
      } else {
        setSttCatalog((prev) => ({
          ...prev,
          models: prev.models.map((m) =>
            m.id === modelId
              ? { ...m, installed: false, downloading: false, download_progress_pct: 0, error: null }
              : m,
          ),
        }));
      }
      const modelName = sttCatalog.models.find((m) => m.id === modelId)?.name ?? modelId;
      setNotice({ kind: 'ok', text: `Файл модели ${modelName} удалён.` });
    } catch (err) {
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Не удалось удалить файл модели',
      });
    } finally {
      setDeletingModelId(null);
    }
  };

  const handleSaveConfig = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setSaving(true);
    setNotice(null);
    try {
      await onSaveServiceConfig(draft);
      setNotice({
        kind: 'ok',
        text: isOfflineDemo ? 'Сохранено локально.' : 'Параметры применены.',
      });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : 'Ошибка сохранения' });
    } finally {
      setSaving(false);
    }
  };

  const handleProbe = async () => {
    setProbing(true);
    setNotice(null);
    try {
      await onProbeHealth();
      await loadSttCatalog();
      setNotice({ kind: 'ok', text: 'Статус служб обновлён.' });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : 'Ошибка проверки' });
    } finally {
      setProbing(false);
    }
  };

  const handleInstallSpeech = async (includeTts: boolean) => {
    setInstalling(true);
    setNotice(null);
    try {
      const res = await onInstallLocalStt(includeTts);
      if (res.ok) await onProbeHealth().catch(() => {});
      setNotice({ kind: res.ok ? 'ok' : 'err', text: res.message });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : 'Ошибка установки' });
    } finally {
      setInstalling(false);
    }
  };

  const applyDictationConfig = async (
    next: DictationConfigureRequest,
    successText: string,
  ) => {
    setDictationBusy(true);
    setDictationFeedback(null);
    try {
      await onConfigureDictation(next);
      if (next.enabled) {
        await onCheckDictationPrereqs().catch(() => null);
      }
      setDictationFeedback({ kind: 'ok', text: successText });
    } catch (err) {
      setDictationFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Сочетание занято — выберите другое.',
      });
    } finally {
      setDictationBusy(false);
    }
  };

  const handleToggleDictation = () => {
    const nextEnabled = !dictation.enabled;
    void applyDictationConfig(
      {
        enabled: nextEnabled,
        accelerator: dictation.accelerator,
        mode: dictation.mode,
        autoPaste: Boolean(dictation.autoPaste),
      },
      nextEnabled ? 'Диктовка включена.' : 'Диктовка выключена.',
    );
  };

  const handleToggleAutoPaste = () => {
    const nextAutoPaste = !dictation.autoPaste;
    void applyDictationConfig(
      {
        enabled: dictation.enabled,
        accelerator: dictation.accelerator,
        mode: dictation.mode,
        autoPaste: nextAutoPaste,
      },
      nextAutoPaste
        ? 'Автовставка (Ctrl+V) включена.'
        : 'Только копирование в буфер.',
    );
  };

  const handleChangeDictationMode = (mode: DictationMode) => {
    if (mode === dictation.mode) return;
    void applyDictationConfig(
      {
        enabled: dictation.enabled,
        accelerator: dictation.accelerator,
        mode,
        autoPaste: Boolean(dictation.autoPaste),
      },
      mode === 'hold' ? 'Режим: держать клавишу.' : 'Режим: нажать для старта/стопа.',
    );
  };

  const handleHotkeyCaptureKeyDown = async (event: React.KeyboardEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      setCapturingHotkey(false);
      setDictationFeedback(null);
      return;
    }
    const captured = captureShortcutFromKeyboardEvent(event.nativeEvent);
    if (captured.pendingModifierOnly) return;
    if (captured.error || !captured.accelerator) {
      setDictationFeedback({
        kind: 'err',
        text:
          captured.error ??
          'Нужен модификатор (Ctrl, Alt или Shift) и клавиша.',
      });
      return;
    }
    setCapturingHotkey(false);
    await applyDictationConfig(
      {
        enabled: dictation.enabled,
        accelerator: captured.accelerator,
        mode: dictation.mode,
        autoPaste: Boolean(dictation.autoPaste),
      },
      `Сохранено: ${captured.accelerator}`,
    );
  };

  const handleToggleIslandVisible = async () => {
    const next = !islandState.visible;
    setIslandBusy(true);
    setIslandState((prev) => ({ ...prev, visible: next }));
    try {
      const res = await islandSetVisible(next);
      if (res) setIslandState(res);
    } finally {
      setIslandBusy(false);
    }
  };

  const handleToggleIslandExcludeCapture = async () => {
    const next = !islandState.exclude_from_capture;
    setIslandBusy(true);
    setIslandState((prev) => ({ ...prev, exclude_from_capture: next }));
    try {
      const res = await islandSetExcludeCapture(next);
      if (res) setIslandState(res);
    } finally {
      setIslandBusy(false);
    }
  };

  const handleToggleTailscale = async () => {
    if (connectionMode !== 'connected') {
      setTailscaleError('Подключите службу Callega для управления Tailscale.');
      return;
    }
    const isActive = Boolean(tailscaleStatus?.serve_active);
    setTailscaleBusy(true);
    setTailscaleError(null);
    try {
      if (isActive) {
        await callegaClient.disableTailscale();
        setTailscaleEnableInfo(null);
        setTailscaleStatus((prev) => (prev ? { ...prev, serve_active: false } : prev));
      } else {
        const enabled = await callegaClient.enableTailscale();
        setTailscaleEnableInfo(enabled);
        setTailscaleStatus((prev) => ({
          installed: true,
          logged_in: true,
          dns_name: enabled.dns_name ?? prev?.dns_name ?? null,
          serve_active: true,
          https_url: enabled.https_url,
          port: prev?.port ?? 8444,
          error: null,
        }));
      }
    } catch (err) {
      setTailscaleError(
        err instanceof Error ? err.message : 'Не удалось переключить Tailscale Serve.',
      );
      await loadTailscaleStatus();
    } finally {
      setTailscaleBusy(false);
    }
  };

  const handleRefreshTailscaleToken = async () => {
    if (connectionMode !== 'connected') return;
    setTailscaleBusy(true);
    setTailscaleError(null);
    try {
      const enabled = await callegaClient.enableTailscale();
      setTailscaleEnableInfo(enabled);
    } catch (err) {
      setTailscaleError(
        err instanceof Error ? err.message : 'Не удалось обновить QR-токен Tailscale.',
      );
    } finally {
      setTailscaleBusy(false);
    }
  };

  const handleCopyTailscaleUrl = async () => {
    if (!tailscaleShareUrl) return;
    const ok = await copyTextUniversal(tailscaleShareUrl);
    if (ok) {
      setCopiedTailscale(true);
      window.setTimeout(() => setCopiedTailscale(false), 1600);
    }
  };

  const handleGeneratePairing = async () => {
    setPairingBusy(true);
    setPairingError(null);
    try {
      const res = await onCreateRemotePairing();
      setPairingResult(res);
    } catch (err) {
      setPairingResult(null);
      setPairingError(
        connectionMode !== 'connected'
          ? 'Служба Callega не запущена — подключите её для создания QR-кода.'
          : err instanceof Error
            ? err.message
            : 'Не удалось создать ссылку подключения.',
      );
    } finally {
      setPairingBusy(false);
    }
  };

  const handleCopyPairing = async () => {
    if (!pairingUrl) return;
    const ok = await copyTextUniversal(pairingUrl);
    if (ok) {
      setCopiedPairing(true);
      window.setTimeout(() => setCopiedPairing(false), 1600);
    }
  };

  const handleOpenDataDir = async () => {
    const res = await openDataDir();
    setNotice({
      kind: res.ok ? 'ok' : 'err',
      text: res.ok
        ? `Открыта папка: ${res.path}`
        : (res.error ?? 'Недоступно в браузере'),
    });
  };

  const tailscaleActive = Boolean(tailscaleStatus?.serve_active);
  const tailscaleUnavailable =
    connectionMode === 'connected' &&
    tailscaleStatus !== null &&
    (!tailscaleStatus.installed || !tailscaleStatus.logged_in || Boolean(tailscaleStatus.error));

  const navTabs: Array<{ id: SettingsTabId; label: string; dotColor?: string }> = [
    {
      id: 'speech',
      label: 'Речь и модели',
      dotColor:
        connectionMode !== 'connected'
          ? 'var(--status-danger-dot)'
          : sttReady
            ? 'var(--status-live-dot)'
            : 'var(--status-warn-dot)',
    },
    {
      id: 'dictation',
      label: 'Диктовка и остров',
      dotColor:
        inTauri && (dictation.enabled || islandState.visible)
          ? 'var(--status-live-dot)'
          : undefined,
    },
    {
      id: 'remote',
      label: 'Телефон и Telegram',
      dotColor: tailscaleActive ? 'var(--status-live-dot)' : undefined,
    },
    {
      id: 'system',
      label: 'Система и API',
    },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4"
      style={{ backgroundColor: 'var(--backdrop-color)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-drawer-title"
        className="v3-settings-shell"
      >
        {/* Single close button shared across mobile & desktop */}
        <button
          ref={closeBtnRef}
          type="button"
          onClick={onClose}
          className="icon-btn absolute top-2.5 right-3 z-20 h-7 w-7 sm:top-3 sm:right-4"
          aria-label="Закрыть настройки"
        >
          <X className="h-3.5 w-3.5" />
        </button>

        <aside className="v3-settings-nav" aria-label="Разделы настроек">
          <div className="flex items-center justify-between gap-2 px-1.5 pr-9 pb-1 sm:pr-1.5 sm:pb-3">
            <h2
              id="settings-drawer-title"
              className="inline-flex items-center gap-2 text-[13.5px] font-semibold"
              style={{ letterSpacing: '-0.015em' }}
            >
              <Settings className="h-3.5 w-3.5" style={{ color: 'var(--text-secondary)' }} />
              Настройки
            </h2>
          </div>

          <div className="v3-settings-nav-list flex flex-col gap-1" role="tablist">
            {navTabs.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-active={active ? 'true' : 'false'}
                  onClick={() => {
                    setActiveTab(tab.id);
                    setNotice(null);
                  }}
                  className="v3-settings-tab"
                >
                  <span>{tab.label}</span>
                  {tab.dotColor && (
                    <span
                      className="v2-dot"
                      style={{ backgroundColor: tab.dotColor }}
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}
          </div>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div
            className="hidden items-center justify-between gap-3 py-3.5 pr-12 pl-6 sm:flex"
            style={{ boxShadow: '0 1px 0 var(--border-subtle)' }}
          >
            <div className="truncate text-[14px] font-semibold" style={{ letterSpacing: '-0.015em' }}>
              {navTabs.find((t) => t.id === activeTab)?.label}
            </div>
          </div>

          <form
            onSubmit={handleSaveConfig}
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto px-3.5 py-3.5 sm:px-6 sm:py-5">
              {activeTab === 'speech' && (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="text-[13.5px] font-semibold">Распознавание речи</span>
                      <button
                        type="button"
                        onClick={() => void handleProbe()}
                        disabled={probing}
                        className="icon-btn h-7 w-7"
                        title="Проверить состояние STT"
                        aria-label="Проверить состояние STT"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${probing ? 'animate-spin' : ''}`} />
                      </button>
                    </div>

                    <div className="v2-seg" role="group" aria-label="Режим распознавания речи">
                      <button
                        type="button"
                        data-active={draft.stt.mode === 'local_one_click' ? 'true' : 'false'}
                        onClick={() => handleSttModeSwitch('local_one_click')}
                      >
                        На ПК
                      </button>
                      <button
                        type="button"
                        data-active={draft.stt.mode === 'manual' ? 'true' : 'false'}
                        onClick={() => handleSttModeSwitch('manual')}
                      >
                        Свой сервер
                      </button>
                      <button
                        type="button"
                        data-active={draft.stt.mode === 'cloud_api' ? 'true' : 'false'}
                        onClick={() => handleSttModeSwitch('cloud_api')}
                      >
                        Облако
                      </button>
                    </div>
                  </div>

                  {draft.stt.mode === 'local_one_click' && (() => {
                    const backendLabel = formatBackendLabel(sttCatalog.active_backend);
                    const runtimePct = Math.max(
                      0,
                      Math.min(100, Math.round(sttCatalog.runtime_progress_pct ?? 0)),
                    );
                    return (
                      <div className="flex flex-col gap-2.5">
                        <div className="flex flex-col gap-2 px-0.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                            <div className="inline-flex flex-wrap items-center gap-2">
                              <span style={{ color: 'var(--text-muted)' }}>
                                Локальная модель · работает прямо на ПК
                              </span>
                              {backendLabel && (
                                <span className="v3-backend-pill">{backendLabel}</span>
                              )}
                            </div>
                            {sttCatalog.engine_state === 'loading' && (
                              <span
                                className="font-mono-tabular text-[11px]"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                Загрузка модели в память…
                              </span>
                            )}
                          </div>

                          {sttCatalog.runtime_downloading && (
                            <div
                              className="flex flex-col gap-1.5 rounded-[10px] px-3 py-2"
                              style={{
                                backgroundColor: 'var(--bg-surface)',
                                boxShadow: 'var(--ring-subtle)',
                              }}
                            >
                              <div
                                className="font-mono-tabular flex items-center justify-between text-[11.5px]"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                <span>Загрузка движка…</span>
                                <span>{runtimePct}%</span>
                              </div>
                              <div className="v3-progress-track">
                                <div
                                  className="v3-progress-fill"
                                  data-indeterminate={runtimePct === 0 ? 'true' : 'false'}
                                  style={{ width: `${Math.max(4, runtimePct)}%` }}
                                />
                              </div>
                            </div>
                          )}

                          {sttCatalog.engine_error && (
                            <div
                              className="rounded-[9px] px-3 py-2 text-[11.5px]"
                              style={{
                                backgroundColor: 'var(--status-danger-bg)',
                                color: 'var(--status-danger-text)',
                                boxShadow: '0 0 0 1px var(--status-danger-border)',
                              }}
                            >
                              {sttCatalog.engine_error}
                            </div>
                          )}
                        </div>

                        {sttCatalog.models.map((model) => {
                          const isSelected = sttCatalog.selected_model_id === model.id;
                          const isSelecting = selectingModelId === model.id;
                          const isDownloading =
                            Boolean(model.downloading) || downloadingModelId === model.id;
                          const isDeleting = deletingModelId === model.id;
                          const isInstalled =
                            model.installed !== undefined
                              ? Boolean(model.installed)
                              : isSelected && sttReady;
                          const ruScore = modelRuScore(model);
                          const speedScore = modelSpeedScore(model);
                          const sizeScore = modelSizeScore(model);
                          const pct = Math.max(
                            0,
                            Math.min(100, Math.round(model.download_progress_pct ?? 0)),
                          );
                          const downloadedMb = Math.round(
                            (model.downloaded_bytes ?? 0) / (1024 * 1024),
                          );
                          const totalMb = model.total_bytes
                            ? Math.round(model.total_bytes / (1024 * 1024))
                            : model.size_mb;
                          const indeterminate =
                            isDownloading && pct === 0 && downloadedMb === 0;
                          const isConfirmingDelete = confirmDeleteModelId === model.id;

                          return (
                            <div
                              key={model.id}
                              className="v3-model-row"
                              data-selected={isSelected && isInstalled ? 'true' : 'false'}
                            >
                              <div className="min-w-0">
                                <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                                  <span className="text-[13.5px] font-semibold">{model.name}</span>
                                  {model.default && (
                                    <span
                                      className="rounded-full px-2 py-0.5 text-[10.5px] font-semibold"
                                      style={{
                                        backgroundColor: 'var(--accent)',
                                        color: 'var(--accent-fg)',
                                      }}
                                    >
                                      По умолчанию
                                    </span>
                                  )}
                                  <span
                                    className="rounded-full px-2 py-0.5 text-[10.5px]"
                                    style={{
                                      color: 'var(--text-secondary)',
                                      boxShadow: 'var(--ring-std)',
                                    }}
                                  >
                                    {model.languages}
                                  </span>
                                  <span
                                    className="font-mono-tabular rounded-full px-2 py-0.5 text-[10.5px]"
                                    style={{
                                      color: 'var(--text-secondary)',
                                      boxShadow: 'var(--ring-std)',
                                    }}
                                  >
                                    {model.size_mb} МБ
                                  </span>
                                </div>

                                <div
                                  className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[11.5px]"
                                  style={{ color: 'var(--text-secondary)' }}
                                >
                                  <span className="inline-flex items-center gap-1.5">
                                    Русский <MetricBars value={ruScore} />
                                  </span>
                                  <span className="inline-flex items-center gap-1.5">
                                    Скорость <MetricBars value={speedScore} />
                                  </span>
                                  <span className="inline-flex items-center gap-1.5">
                                    Размер <MetricBars value={sizeScore} />
                                  </span>
                                  <span style={{ color: 'var(--text-muted)' }}>
                                    {modelFootnote(model)}
                                  </span>
                                </div>
                              </div>

                              <div className="v3-model-actions">
                                {isDownloading ? (
                                  <div className="flex w-[156px] flex-col gap-1">
                                    <div
                                      className="font-mono-tabular flex items-center justify-between gap-2 text-[11px]"
                                      style={{ color: 'var(--text-secondary)' }}
                                    >
                                      <span style={{ color: 'var(--text-primary)' }}>{pct}%</span>
                                      <span>
                                        {downloadedMb} / {totalMb} МБ
                                      </span>
                                    </div>
                                    <div className="v3-progress-track">
                                      <div
                                        className="v3-progress-fill"
                                        data-indeterminate={indeterminate ? 'true' : 'false'}
                                        style={{ width: `${Math.max(4, pct)}%` }}
                                      />
                                    </div>
                                  </div>
                                ) : isInstalled ? (
                                  isConfirmingDelete ? (
                                    <>
                                      <button
                                        type="button"
                                        disabled={isDeleting}
                                        onClick={() => void handleDeleteSttModel(model.id)}
                                        className="btn-danger h-[30px] px-2.5 text-[11.5px]"
                                      >
                                        {isDeleting ? 'Удаляем…' : 'Удалить?'}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={isDeleting}
                                        onClick={() => setConfirmDeleteModelId(null)}
                                        className="btn-ghost h-[30px] px-2 text-[11.5px]"
                                      >
                                        Отмена
                                      </button>
                                    </>
                                  ) : isSelected ? (
                                    <>
                                      <span className="v3-model-btn-active">
                                        <span
                                          className="v2-dot"
                                          style={{
                                            width: 6,
                                            height: 6,
                                            backgroundColor: 'var(--status-live-dot)',
                                          }}
                                        />
                                        Активна
                                      </span>
                                      <button
                                        type="button"
                                        disabled={isDeleting}
                                        onClick={() => setConfirmDeleteModelId(model.id)}
                                        className="v3-model-icon-btn"
                                        title="Удалить файл модели"
                                        aria-label={`Удалить файл модели ${model.name}`}
                                      >
                                        <Trash2 className="h-3.5 w-3.5" />
                                      </button>
                                    </>
                                  ) : (
                                    <>
                                      <button
                                        type="button"
                                        disabled={isSelecting || isDeleting}
                                        onClick={() => void handleSelectSttModel(model.id)}
                                        className="v3-model-btn"
                                      >
                                        {isSelecting ? 'Выбор…' : 'Выбрать'}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={isSelecting || isDeleting}
                                        onClick={() => setConfirmDeleteModelId(model.id)}
                                        className="v3-model-icon-btn"
                                        title="Удалить файл модели"
                                        aria-label={`Удалить файл модели ${model.name}`}
                                      >
                                        <Trash2 className="h-3.5 w-3.5" />
                                      </button>
                                    </>
                                  )
                                ) : (
                                  <button
                                    type="button"
                                    disabled={isSelecting || isDeleting}
                                    onClick={() => void handleDownloadSttModel(model.id)}
                                    className="v3-model-btn font-mono-tabular"
                                  >
                                    <Download className="h-3.5 w-3.5" />
                                    <span>Скачать · {model.size_mb} МБ</span>
                                  </button>
                                )}
                              </div>

                              {model.error && (
                                <div className="v3-model-row-error">
                                  <span className="min-w-0 truncate" title={model.error}>
                                    {model.error}
                                  </span>
                                  <button
                                    type="button"
                                    disabled={isDownloading}
                                    onClick={() => void handleDownloadSttModel(model.id)}
                                    className="v3-model-btn h-7 px-2.5 text-[11.5px]"
                                  >
                                    Повторить
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })()}

                  {draft.stt.mode === 'manual' && (
                    <div
                      className="flex flex-col gap-3 rounded-[12px] p-4"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        boxShadow: 'var(--ring-subtle), var(--inset-top)',
                      }}
                    >
                      <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                        Свой сервер: подключение к вашему локальному серверу распознавания речи.
                      </p>
                      <label className="flex flex-col gap-1">
                        <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                          Локальный Endpoint
                        </span>
                        <input
                          type="text"
                          value={draft.stt.endpoint ?? ''}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              stt: { ...prev.stt, endpoint: e.target.value || null },
                            }))
                          }
                          placeholder="http://127.0.0.1:8765"
                          className="font-mono-tabular input-field h-9 px-3 text-xs"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                          Имя модели
                        </span>
                        <input
                          type="text"
                          value={draft.stt.model ?? ''}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              stt: { ...prev.stt, model: e.target.value || null },
                            }))
                          }
                          placeholder="gigaam-v4"
                          className="font-mono-tabular input-field h-9 px-3 text-xs"
                        />
                      </label>
                    </div>
                  )}

                  {draft.stt.mode === 'cloud_api' && (
                    <div
                      className="flex flex-col gap-3 rounded-[12px] p-4"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        boxShadow: 'var(--ring-subtle), var(--inset-top)',
                      }}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        {CLOUD_API_PRESETS.map((preset) => {
                          const active = draft.stt.provider === preset.id;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              onClick={() => {
                                const prevProv = draft.stt.provider || 'openai';
                                const currentKey = draft.stt.api_key ?? '';
                                setSttCloudKeysByProvider((map) => ({
                                  ...map,
                                  [prevProv]: currentKey,
                                }));
                                const nextKey =
                                  preset.id === prevProv
                                    ? currentKey
                                    : sttCloudKeysByProvider[preset.id] || '';
                                setDraft((prev) => ({
                                  ...prev,
                                  stt: {
                                    ...prev.stt,
                                    mode: 'cloud_api',
                                    provider: preset.id,
                                    endpoint: preset.endpoint || prev.stt.endpoint,
                                    model: preset.model || prev.stt.model,
                                    api_key: nextKey || null,
                                  },
                                }));
                              }}
                              className="rounded-full px-3 py-1 text-[11.5px] font-medium transition-colors"
                              style={{
                                backgroundColor: active ? 'var(--accent)' : 'var(--bg-input)',
                                color: active ? 'var(--accent-fg)' : 'var(--text-secondary)',
                                boxShadow: 'var(--ring-subtle)',
                              }}
                            >
                              {preset.label}
                            </button>
                          );
                        })}
                      </div>

                      <label className="flex flex-col gap-1">
                        <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                          HTTPS Endpoint
                        </span>
                        <input
                          type="text"
                          value={draft.stt.endpoint ?? ''}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              stt: { ...prev.stt, endpoint: e.target.value || null },
                            }))
                          }
                          placeholder="https://api.openai.com/v1"
                          className="font-mono-tabular input-field h-9 px-3 text-xs"
                        />
                      </label>

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label className="flex flex-col gap-1">
                          <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                            Модель
                          </span>
                          <input
                            type="text"
                            value={draft.stt.model ?? ''}
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                stt: { ...prev.stt, model: e.target.value || null },
                              }))
                            }
                            placeholder="whisper-1"
                            className="font-mono-tabular input-field h-9 px-3 text-xs"
                          />
                        </label>

                        <label className="flex flex-col gap-1">
                          <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                            API Key
                          </span>
                          <input
                            type="password"
                            value={draft.stt.api_key ?? ''}
                            onChange={(e) => {
                              const val = e.target.value;
                              const prov = draft.stt.provider || 'openai';
                              setSttCloudKeysByProvider((map) => ({ ...map, [prov]: val }));
                              setDraft((prev) => ({
                                ...prev,
                                stt: { ...prev.stt, api_key: val || null },
                              }));
                            }}
                            placeholder="sk-…"
                            className="font-mono-tabular input-field h-9 px-3 text-xs"
                          />
                        </label>
                      </div>
                    </div>
                  )}
                </>
              )}

              {activeTab === 'dictation' && (
                <div className="flex flex-col gap-3">
                  {!inTauri && (
                    <div
                      className="rounded-[10px] px-3.5 py-2.5 text-[12px]"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        color: 'var(--text-secondary)',
                        boxShadow: 'var(--ring-subtle)',
                      }}
                    >
                      Глобальная диктовка и плавающий остров доступны в приложении для ПК.
                    </div>
                  )}

                  <div className="v2-row-card">
                    <div>
                      <div className="text-[13px] font-medium">Диктовка в буфер</div>
                      <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                        {inTauri
                          ? 'Глобальная клавиша → распознавание → вставка'
                          : 'Доступно в приложении для ПК'}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={inTauri && dictation.enabled}
                      data-checked={inTauri && dictation.enabled ? 'true' : 'false'}
                      disabled={dictationBusy || !inTauri}
                      onClick={handleToggleDictation}
                      className="v2-toggle"
                      title={!inTauri ? 'Доступно в приложении для ПК' : undefined}
                      aria-label="Включить диктовку в буфер"
                    />
                  </div>

                  <div className="v2-row-card">
                    <div>
                      <div className="text-[13px] font-medium">Горячая клавиша</div>
                      {!inTauri && (
                        <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                          Доступно в приложении для ПК
                        </div>
                      )}
                    </div>
                    {capturingHotkey && inTauri ? (
                      <div
                        tabIndex={0}
                        autoFocus
                        role="textbox"
                        aria-label="Нажмите сочетание клавиш"
                        onKeyDown={handleHotkeyCaptureKeyDown}
                        onBlur={() => setCapturingHotkey(false)}
                        className="inline-flex items-center gap-1.5 rounded-[6px] px-2.5 py-1 text-[11.5px] outline-none"
                        style={{
                          backgroundColor: 'var(--bg-elevated)',
                          boxShadow: 'var(--ring-strong)',
                        }}
                      >
                        <Keyboard className="h-3.5 w-3.5 animate-pulse" />
                        <span>Нажмите…</span>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <span
                          className="font-mono-tabular rounded-[6px] px-2 py-1 text-[11.5px]"
                          style={{
                            backgroundColor: 'var(--bg-input)',
                            boxShadow: 'var(--ring-std)',
                            opacity: inTauri ? 1 : 0.5,
                          }}
                        >
                          {dictation.accelerator}
                        </span>
                        <button
                          type="button"
                          disabled={dictationBusy || !inTauri}
                          onClick={() => {
                            setDictationFeedback(null);
                            setCapturingHotkey(true);
                          }}
                          className="icon-btn h-7 w-7"
                          title=
                            {!inTauri
                              ? 'Доступно в приложении для ПК'
                              : 'Изменить горячую клавишу'}
                          aria-label="Изменить горячую клавишу"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="v2-row-card">
                    <div className="text-[13px] font-medium">Режим клавиши</div>
                    <div className="v2-seg">
                      <button
                        type="button"
                        disabled={dictationBusy || !inTauri}
                        title={!inTauri ? 'Доступно в приложении для ПК' : undefined}
                        data-active={dictation.mode === 'hold' ? 'true' : 'false'}
                        onClick={() => handleChangeDictationMode('hold')}
                      >
                        Держать
                      </button>
                      <button
                        type="button"
                        disabled={dictationBusy || !inTauri}
                        title={!inTauri ? 'Доступно в приложении для ПК' : undefined}
                        data-active={dictation.mode === 'toggle' ? 'true' : 'false'}
                        onClick={() => handleChangeDictationMode('toggle')}
                      >
                        Нажать
                      </button>
                    </div>
                  </div>

                  <div className="v2-row-card">
                    <div>
                      <div className="text-[13px] font-medium">Автовставка (Ctrl+V)</div>
                      <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                        {inTauri
                          ? 'Вставлять текст в активное окно сразу после распознавания'
                          : 'Доступно в приложении для ПК'}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={inTauri && Boolean(dictation.autoPaste)}
                      data-checked={inTauri && dictation.autoPaste ? 'true' : 'false'}
                      disabled={dictationBusy || !inTauri}
                      title={!inTauri ? 'Доступно в приложении для ПК' : undefined}
                      onClick={handleToggleAutoPaste}
                      className="v2-toggle"
                      aria-label="Автовставка Ctrl+V"
                    />
                  </div>

                  <div className="v2-row-card">
                    <div>
                      <div className="text-[13px] font-medium">Звук старта/стопа</div>
                      <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                        Тихий сигнал начала и завершения записи
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={chimesEnabled}
                      data-checked={chimesEnabled ? 'true' : 'false'}
                      onClick={() => onSetChimesEnabled(!chimesEnabled)}
                      className="v2-toggle"
                      aria-label="Звук старта и стопа диктовки"
                    />
                  </div>

                  <div
                    className="mt-1 flex flex-col gap-2.5 border-t pt-3.5"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <div
                      className="flex items-center gap-1.5 text-[11.5px] font-medium"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <Layers className="h-3.5 w-3.5" />
                      Плавающий Dynamic Island
                    </div>

                    <div className="v2-row-card">
                      <div>
                        <div className="text-[13px] font-medium">Dynamic Island поверх окон</div>
                        <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                          {inTauri
                            ? 'Компактная пилюля ботов и диктовки у верхнего края экрана'
                            : 'Доступно в приложении для ПК'}
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={inTauri && islandState.visible}
                        data-checked={inTauri && islandState.visible ? 'true' : 'false'}
                        disabled={islandBusy || !inTauri}
                        title={!inTauri ? 'Доступно в приложении для ПК' : undefined}
                        onClick={() => void handleToggleIslandVisible()}
                        className="v2-toggle"
                        aria-label="Dynamic Island поверх окон"
                      />
                    </div>

                    <div className="v2-row-card">
                      <div className="flex items-start gap-2">
                        <EyeOff
                          className="mt-0.5 h-3.5 w-3.5 shrink-0"
                          style={{ color: 'var(--text-secondary)' }}
                        />
                        <div>
                          <div className="text-[13px] font-medium">Скрывать от шаринга экрана</div>
                          <div
                            className="mt-0.5 text-[11.5px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {!inTauri
                              ? 'Доступно в приложении для ПК'
                              : !islandState.capture_exclusion_supported
                                ? 'Не поддерживается текущей ОС'
                                : 'Исключает окно острова из демонстрации экрана и записи'}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={inTauri && islandState.exclude_from_capture}
                        data-checked={inTauri && islandState.exclude_from_capture ? 'true' : 'false'}
                        disabled={
                          islandBusy || !inTauri || !islandState.capture_exclusion_supported
                        }
                        title={!inTauri ? 'Доступно в приложении для ПК' : undefined}
                        onClick={() => void handleToggleIslandExcludeCapture()}
                        className="v2-toggle"
                        aria-label="Скрывать остров от шаринга экрана"
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 px-0.5 pt-1">
                    {dictationFeedback ? (
                      <span
                        className="text-[11.5px]"
                        style={{
                          color:
                            dictationFeedback.kind === 'ok'
                              ? 'var(--status-live-text)'
                              : 'var(--status-danger-text)',
                        }}
                      >
                        {dictationFeedback.text}
                      </span>
                    ) : (
                      <span className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                        {inTauri
                          ? 'Проверка микрофона и буфера'
                          : 'Доступно в приложении для ПК'}
                      </span>
                    )}
                    <button
                      type="button"
                      disabled={!inTauri}
                      title={!inTauri ? 'Доступно в приложении для ПК' : undefined}
                      onClick={onTryDictation}
                      className="btn-secondary inline-flex h-8 items-center gap-1.5 px-3 text-[12px]"
                    >
                      <Play className="h-3 w-3" />
                      Попробовать
                    </button>
                  </div>
                </div>
              )}

              {activeTab === 'remote' && (
                <div className="flex flex-col gap-3.5">
                  <div
                    className="flex flex-col gap-3 rounded-[12px] p-4"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      boxShadow: 'var(--ring-subtle), var(--inset-top)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5">
                        <Smartphone
                          className="h-4 w-4 shrink-0"
                          style={{ color: 'var(--text-secondary)' }}
                        />
                        <div>
                          <div className="text-[13px] font-medium">
                            Доступ с телефона (Tailscale)
                          </div>
                          <div
                            className="mt-0.5 text-[11.5px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            Приватный HTTPS для Phone PWA и Telegram WebApp в 1 клик
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void loadTailscaleStatus()}
                          disabled={tailscaleLoading || tailscaleBusy}
                          className="icon-btn h-7 w-7"
                          title="Проверить Tailscale"
                          aria-label="Проверить Tailscale"
                        >
                          <RefreshCw
                            className={`h-3.5 w-3.5 ${tailscaleLoading ? 'animate-spin' : ''}`}
                          />
                        </button>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={tailscaleActive}
                          data-checked={tailscaleActive ? 'true' : 'false'}
                          disabled={tailscaleBusy || tailscaleUnavailable || connectionMode !== 'connected'}
                          onClick={() => void handleToggleTailscale()}
                          className="v2-toggle"
                          aria-label="Доступ с телефона (Tailscale)"
                        />
                      </div>
                    </div>

                    {tailscaleActive && tailscaleStatus?.https_url && (
                      <div
                        className="flex flex-col gap-3 rounded-[10px] p-3.5"
                        style={{
                          backgroundColor: 'var(--bg-panel)',
                          boxShadow: 'var(--ring-subtle)',
                        }}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div
                            className="font-mono-tabular flex items-center gap-2 text-[12px]"
                            style={{ color: 'var(--status-live-text)' }}
                          >
                            <span
                              className="v2-dot"
                              style={{ backgroundColor: 'var(--status-live-dot)' }}
                            />
                            <span className="truncate">{tailscaleStatus.https_url}</span>
                          </div>
                          {!tailscaleEnableInfo && (
                            <button
                              type="button"
                              disabled={tailscaleBusy}
                              onClick={() => void handleRefreshTailscaleToken()}
                              className="btn-secondary inline-flex h-7 items-center gap-1.5 px-2.5 text-[11px]"
                            >
                              <QrCode className="h-3 w-3" />
                              Показать QR-код
                            </button>
                          )}
                        </div>

                        {tailscaleShareUrl && (
                          <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
                            {tailscaleQrMatrix && (
                              <div
                                className="shrink-0 rounded-[10px] bg-white p-2.5"
                                style={{ boxShadow: 'var(--ring-std)' }}
                              >
                                <svg
                                  xmlns="http://www.w3.org/2000/svg"
                                  viewBox={`0 0 ${tailscaleQrMatrix.size} ${tailscaleQrMatrix.size}`}
                                  width={136}
                                  height={136}
                                  shapeRendering="crispEdges"
                                  role="img"
                                  aria-label="QR-код Tailscale для телефона"
                                >
                                  <rect width="100%" height="100%" fill="#FFFFFF" />
                                  <path d={tailscaleQrPath} fill="#0A0B0D" />
                                </svg>
                              </div>
                            )}

                            <div className="flex min-w-0 flex-1 flex-col gap-2">
                              <div
                                className="text-[11.5px] leading-relaxed"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                Отсканируйте QR камерой телефона или вставьте ссылку в Telegram
                                WebApp / браузер. Доступ работает только внутри вашего Tailnet.
                              </div>
                              <div className="flex w-full items-center gap-1.5">
                                <input
                                  type="text"
                                  readOnly
                                  value={tailscaleShareUrl}
                                  aria-label="Ссылка Tailscale"
                                  className="font-mono-tabular input-field h-8 min-w-0 flex-1 px-2.5 text-[11px]"
                                />
                                <button
                                  type="button"
                                  onClick={() => void handleCopyTailscaleUrl()}
                                  className="btn-secondary inline-flex h-8 shrink-0 items-center gap-1.5 px-2.5 text-[11.5px]"
                                  title="Копировать ссылку"
                                >
                                  {copiedTailscale ? (
                                    <>
                                      <Check
                                        className="h-3.5 w-3.5"
                                        style={{ color: 'var(--status-live-dot)' }}
                                      />
                                      Скопировано
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="h-3.5 w-3.5" />
                                      Копировать
                                    </>
                                  )}
                                </button>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {(tailscaleUnavailable || tailscaleError) && (
                      <div
                        className="rounded-[9px] px-3 py-2 text-[11.5px]"
                        style={{
                          backgroundColor: 'var(--status-warn-bg)',
                          color: 'var(--status-warn-text)',
                          boxShadow: '0 0 0 1px var(--status-warn-border)',
                        }}
                      >
                        {tailscaleError ||
                          (!tailscaleStatus?.installed
                            ? 'Tailscale CLI не установлен на этом ПК. Используйте ручное подключение по локальной сети ниже.'
                            : !tailscaleStatus?.logged_in
                              ? 'Tailscale не авторизован или остановлен. Войдите в Tailscale или используйте локальную сеть ниже.'
                              : tailscaleStatus?.error)}
                      </div>
                    )}
                  </div>

                  <div
                    className="flex flex-col gap-3 rounded-[12px] p-4"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      boxShadow: 'var(--ring-subtle), var(--inset-top)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-[13px] font-medium">
                          Локальная сеть (Wi-Fi) · QR-код
                        </div>
                        <div
                          className="mt-0.5 text-[11.5px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          Работает в одной Wi-Fi сети без Tailscale
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleGeneratePairing()}
                        disabled={pairingBusy}
                        className="btn-secondary inline-flex h-8 shrink-0 items-center gap-1.5 px-2.5 text-[11.5px]"
                      >
                        <QrCode className="h-3.5 w-3.5" />
                        {pairingBusy ? 'Создаём…' : pairingUrl ? 'Обновить' : 'Показать QR-код'}
                      </button>
                    </div>

                    {pairingError && (
                      <p className="text-[11.5px]" style={{ color: 'var(--status-warn-text)' }}>
                        {pairingError}
                      </p>
                    )}

                    {pairingUrl && (
                      <div className="flex flex-col items-center gap-2.5 pt-1">
                        {lanQrMatrix && (
                          <div
                            className="rounded-[10px] bg-white p-2.5"
                            style={{ boxShadow: 'var(--ring-std)' }}
                          >
                            <svg
                              xmlns="http://www.w3.org/2000/svg"
                              viewBox={`0 0 ${lanQrMatrix.size} ${lanQrMatrix.size}`}
                              width={140}
                              height={140}
                              shapeRendering="crispEdges"
                              role="img"
                              aria-label="QR-код для подключения по LAN"
                            >
                              <rect width="100%" height="100%" fill="#FFFFFF" />
                              <path d={lanQrPath} fill="#0A0B0D" />
                            </svg>
                          </div>
                        )}
                        <div className="flex w-full items-center gap-1.5">
                          <input
                            type="text"
                            readOnly
                            value={pairingUrl}
                            aria-label="Ссылка LAN подключения"
                            className="font-mono-tabular input-field h-8 min-w-0 flex-1 px-2.5 text-[11px]"
                          />
                          <button
                            type="button"
                            onClick={() => void handleCopyPairing()}
                            className="icon-btn h-8 w-8"
                            title="Копировать ссылку"
                            aria-label="Копировать ссылку"
                          >
                            {copiedPairing ? (
                              <Check
                                className="h-3.5 w-3.5"
                                style={{ color: 'var(--status-live-dot)' }}
                              />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                        {pairingResult?.telegram_url && (
                          <a
                            href={pairingResult.telegram_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-[11.5px] underline underline-offset-4"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            Открыть в Telegram Mini App
                          </a>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {activeTab === 'system' && (
                <div className="flex flex-col gap-3">
                  {/* AI-сводка и LLM — видимая настройка с пресетами */}
                  <div
                    className="flex flex-col gap-3 rounded-[12px] p-4"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      boxShadow: 'var(--ring-subtle), var(--inset-top)',
                    }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Sparkles
                          className="h-4 w-4 shrink-0"
                          style={{ color: 'var(--text-primary)' }}
                        />
                        <div>
                          <div className="text-[13px] font-semibold">
                            AI-брифинг и LLM API
                          </div>
                          <div
                            className="mt-0.5 text-[11.5px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            Вставьте ключ один раз — для автоматических AI-сводок по созвонам
                          </div>
                        </div>
                      </div>
                      <span
                        className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px]"
                        style={{
                          backgroundColor: 'var(--bg-panel)',
                          boxShadow: 'var(--ring-subtle)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        <span
                          className="v2-dot"
                          style={{
                            backgroundColor:
                              Boolean(draft.llm.api_key?.trim()) ||
                              (draft.llm.endpoint || '').includes('11434') ||
                              (draft.llm.endpoint || '').includes('127.0.0.1')
                                ? 'var(--status-live-dot)'
                                : 'var(--status-warn-dot)',
                          }}
                        />
                        {draft.llm.api_key?.trim()
                          ? 'Ключ задан'
                          : (draft.llm.endpoint || '').includes('11434')
                            ? 'Local Ollama'
                            : 'Без ключа (локально)'}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className="mr-1 text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        Пресет:
                      </span>
                      {LLM_BRIEFING_PRESETS.map((preset) => {
                        const isActive =
                          (draft.llm.endpoint || '').replace(/\/+$/, '') === preset.endpoint;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => {
                              const currentEp = (draft.llm.endpoint || '').replace(/\/+$/, '');
                              const currentKey = draft.llm.api_key ?? '';
                              if (currentEp) {
                                setLlmKeysByEndpoint((map) => ({ ...map, [currentEp]: currentKey }));
                              }
                              const targetEp = preset.endpoint.replace(/\/+$/, '');
                              const nextKey = !preset.needsKey
                                ? null
                                : targetEp === currentEp
                                  ? currentKey || null
                                  : llmKeysByEndpoint[targetEp] || null;
                              setDraft((prev) => ({
                                ...prev,
                                llm: {
                                  ...prev.llm,
                                  endpoint: preset.endpoint,
                                  model: preset.model,
                                  api_key: nextKey,
                                },
                              }));
                            }}
                            className="rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-colors"
                            style={{
                              backgroundColor: isActive
                                ? 'var(--bg-elevated)'
                                : 'var(--bg-panel)',
                              color: isActive ? 'var(--text-primary)' : 'var(--text-secondary)',
                              boxShadow: isActive ? 'var(--ring-strong)' : 'var(--ring-subtle)',
                            }}
                          >
                            {preset.label}
                          </button>
                        );
                      })}
                    </div>

                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <label className="flex flex-col gap-1 sm:col-span-2">
                        <span
                          className="text-[11.5px]"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          Endpoint URL
                        </span>
                        <input
                          type="text"
                          value={draft.llm.endpoint ?? ''}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              llm: { ...prev.llm, endpoint: e.target.value.trim() || null },
                            }))
                          }
                          placeholder="https://api.openai.com/v1"
                          className="font-mono-tabular input-field h-8 px-2.5 text-xs"
                        />
                      </label>

                      <label className="flex flex-col gap-1">
                        <span
                          className="text-[11.5px]"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          Модель
                        </span>
                        <input
                          type="text"
                          value={draft.llm.model ?? ''}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              llm: { ...prev.llm, model: e.target.value.trim() || null },
                            }))
                          }
                          placeholder="gpt-4o-mini"
                          className="font-mono-tabular input-field h-8 px-2.5 text-xs"
                        />
                      </label>

                      <label className="flex flex-col gap-1">
                        <span
                          className="text-[11.5px]"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          API-ключ
                        </span>
                        <div className="relative flex items-center">
                          <input
                            type={showLlmApiKey ? 'text' : 'password'}
                            value={draft.llm.api_key ?? ''}
                            onChange={(e) => {
                              const val = e.target.value.trim();
                              const ep = (draft.llm.endpoint || '').replace(/\/+$/, '');
                              if (ep) {
                                setLlmKeysByEndpoint((map) => ({ ...map, [ep]: val }));
                              }
                              setDraft((prev) => ({
                                ...prev,
                                llm: { ...prev.llm, api_key: val || null },
                              }));
                            }}
                            placeholder="sk-... (для Ollama не нужен)"
                            autoComplete="off"
                            className="font-mono-tabular input-field h-8 w-full pr-8 pl-2.5 text-xs"
                          />
                          <button
                            type="button"
                            onClick={() => setShowLlmApiKey((v) => !v)}
                            className="absolute right-1.5 inline-grid h-6 w-6 place-items-center rounded border-0 bg-transparent"
                            style={{ color: 'var(--text-muted)' }}
                            title={showLlmApiKey ? 'Скрыть ключ' : 'Показать ключ'}
                            aria-label={showLlmApiKey ? 'Скрыть ключ' : 'Показать ключ'}
                          >
                            {showLlmApiKey ? (
                              <EyeOff className="h-3.5 w-3.5" />
                            ) : (
                              <Eye className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </label>
                    </div>
                  </div>

                  <div className="v2-row-card">
                    <div className="text-[13px] font-medium">Тема оформления</div>
                    <div className="v2-seg">
                      <button
                        type="button"
                        data-active={theme === 'dark' ? 'true' : 'false'}
                        onClick={() => onSetTheme('dark')}
                      >
                        Тёмная
                      </button>
                      <button
                        type="button"
                        data-active={theme === 'light' ? 'true' : 'false'}
                        onClick={() => onSetTheme('light')}
                      >
                        Светлая
                      </button>
                    </div>
                  </div>

                  <div
                    className="flex flex-col gap-2.5 rounded-[12px] p-3.5"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      boxShadow: 'var(--ring-subtle), var(--inset-top)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span
                          className="v2-dot"
                          style={{
                            backgroundColor:
                              hermesStatus.discovery.status === 'ready'
                                ? 'var(--status-live-dot)'
                                : 'var(--text-muted)',
                          }}
                        />
                        <span className="text-[13px] font-medium">Hermes MCP</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void onRefreshHermesStatus()}
                        className="icon-btn h-7 w-7"
                        title="Обновить статус Hermes"
                        aria-label="Обновить статус Hermes"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                      {hermesStatus.discovery.detail ||
                        (hermesStatus.discovery.status === 'ready'
                          ? `Hermes готов · привязок: ${activeBindings.length}`
                          : 'Hermes CLI не обнаружен')}
                    </div>

                    {activeBindings.length > 0 && (
                      <div className="flex flex-col gap-1.5 pt-1">
                        {activeBindings.map((b) => (
                          <div
                            key={b.id}
                            className="flex items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5"
                            style={{ backgroundColor: 'var(--bg-input)' }}
                          >
                            <span className="font-mono-tabular min-w-0 truncate text-[11px]">
                              {b.server_name} ({b.status})
                            </span>
                            {confirmRevokeHermesId === b.id ? (
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConfirmRevokeHermesId(null);
                                    void onRevokeHermesBinding(b.id);
                                  }}
                                  className="btn-danger h-6 px-2 text-[10.5px]"
                                >
                                  Отозвать?
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmRevokeHermesId(null)}
                                  className="btn-ghost h-6 px-1.5 text-[10.5px]"
                                >
                                  Отмена
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmRevokeHermesId(b.id)}
                                className="danger-icon h-6 w-6"
                                title="Отозвать привязку"
                                aria-label="Отозвать привязку"
                              >
                                <Unlink className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="v2-row-card">
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium">Папка данных и логи</div>
                      <div
                        className="font-mono-tabular mt-0.5 truncate text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {inTauri ? `Служба: ${daemonUrl}` : 'Доступно в приложении для ПК'}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {connectionMode !== 'connected' && (
                        <button
                          type="button"
                          onClick={onReconnect}
                          className="btn-secondary h-8 px-2.5 text-[11.5px]"
                        >
                          Повторить
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={!inTauri}
                        title={!inTauri ? 'Доступно в приложении для ПК' : undefined}
                        onClick={() => void handleOpenDataDir()}
                        className="btn-secondary inline-flex h-8 items-center gap-1.5 px-2.5 text-[11.5px]"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                        Открыть
                      </button>
                    </div>
                  </div>

                  <div
                    className="overflow-hidden rounded-[12px]"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      boxShadow: 'var(--ring-subtle), var(--inset-top)',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setAdvancedOpen((v) => !v)}
                      aria-expanded={advancedOpen}
                      className="flex w-full cursor-pointer items-center justify-between border-0 bg-transparent px-4 py-3 text-left text-[12px]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <span>Расширенные (свои порты STT/TTS, Docker-стек)</span>
                      {advancedOpen ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                    </button>

                    {advancedOpen && (
                      <div
                        className="flex flex-col gap-3 border-t p-4 text-xs"
                        style={{ borderColor: 'var(--border-subtle)' }}
                      >
                        <label className="flex flex-col gap-1">
                          <span style={{ color: 'var(--text-muted)' }}>STT Endpoint (ручной)</span>
                          <input
                            type="text"
                            value={draft.stt.endpoint ?? ''}
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                stt: { ...prev.stt, endpoint: e.target.value || null },
                              }))
                            }
                            placeholder="http://127.0.0.1:8765"
                            className="font-mono-tabular input-field h-8 px-2.5 text-xs"
                          />
                        </label>

                        <label className="flex flex-col gap-1">
                          <span style={{ color: 'var(--text-muted)' }}>TTS Endpoint</span>
                          <input
                            type="text"
                            value={draft.tts.endpoint ?? ''}
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                tts: { ...prev.tts, endpoint: e.target.value || null },
                              }))
                            }
                            placeholder="http://127.0.0.1:8774"
                            className="font-mono-tabular input-field h-8 px-2.5 text-xs"
                          />
                        </label>

                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                          <span className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                            Поднять локальный Docker-стек STT + TTS
                          </span>
                          <button
                            type="button"
                            disabled={installing}
                            onClick={() => void handleInstallSpeech(true)}
                            className="btn-secondary inline-flex h-8 items-center gap-1.5 px-3 text-[11.5px]"
                          >
                            <Download className="h-3.5 w-3.5" />
                            {installing ? 'Запуск…' : 'Запустить Docker-стек'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {notice && (
                <div
                  role="status"
                  className="rounded-[8px] px-3 py-2 text-xs"
                  style={{
                    backgroundColor:
                      notice.kind === 'ok' ? 'var(--status-live-bg)' : 'var(--status-danger-bg)',
                    color:
                      notice.kind === 'ok'
                        ? 'var(--status-live-text)'
                        : 'var(--status-danger-text)',
                  }}
                >
                  {notice.text}
                </div>
              )}
            </div>

            {isConfigDirty && (
              <div
                className="flex items-center justify-end gap-2 px-6 py-3"
                style={{ boxShadow: '0 -1px 0 var(--border-subtle)' }}
              >
                <button
                  type="button"
                  onClick={() => setDraft(serviceConfig)}
                  className="btn-ghost h-8 px-3 text-xs"
                >
                  Сбросить
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="btn-primary inline-flex h-8 items-center gap-1.5 px-3.5 text-xs"
                >
                  <Save className="h-3.5 w-3.5" />
                  {saving ? 'Применение…' : 'Применить'}
                </button>
              </div>
            )}
          </form>
        </div>
      </div>
    </div>
  );
}
