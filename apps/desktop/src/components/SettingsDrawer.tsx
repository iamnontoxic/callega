import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  Keyboard,
  Layers,
  Lock,
  Mic,
  Pencil,
  Play,
  QrCode,
  RefreshCw,
  Save,
  Settings,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Terminal,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import { callegaClient } from '../api/client';
import type {
  AgentAuditEntry,
  AuditResultStatus,
  BotProfileItem,
  ConnectionMode,
  DictationConfigureRequest,
  DictationMode,
  DictationPrereqsReport,
  DictationSnapshot,
  HermesStatusResponse,
  InstallProvisionStatus,
  IslandState,
  McpSnippetsResponse,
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
import { DEMO_AUDIT, DEMO_STT_MODELS_CATALOG } from '../data/demoData';
import { captureShortcutFromKeyboardEvent } from '../utils/dictationHotkeys';
import { encodeQrMatrix, qrMatrixToSvgPath } from '../utils/qrSvg';
import { useFocusTrap } from '../utils/useFocusTrap';
import { hermesBindingStatusVisual } from '../utils/voicePresets';

export type SettingsTabId = 'speech' | 'dictation' | 'remote' | 'system';

export interface SettingsDrawerProps {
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
  demoPreviewActive?: boolean;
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
  onLoadMcpSnippets?: () => Promise<McpSnippetsResponse>;
  onListAudit?: () => Promise<AgentAuditEntry[]>;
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

function isLoopbackUrl(url?: string | null): boolean {
  const trimmed = (url ?? '').trim();
  if (!trimmed) return true;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return /127\.0\.0\.1|localhost|::1/i.test(trimmed);
  }
}

function extractEndpointHost(url?: string | null): string | null {
  const trimmed = (url ?? '').trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).host;
  } catch {
    return trimmed.slice(0, 36);
  }
}

function formatAuditTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  try {
    return new Date(ts).toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function auditDotColor(status: AuditResultStatus): string {
  switch (status) {
    case 'ok':
      return 'var(--status-live-dot)';
    case 'error':
      return 'var(--status-danger-dot)';
    default:
      return 'var(--status-warn-dot)';
  }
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
  demoPreviewActive = false,
  daemonUrl,
  dictation,
  dictationPrereqs,
  chimesEnabled,
  onSetChimesEnabled,
  onConfigureDictation,
  onTryDictation,
  onCheckDictationPrereqs,
  onOpenMicSettings,
  onSaveServiceConfig,
  onRefreshHermesStatus,
  onRevokeHermesBinding,
  onProbeHealth,
  onInstallLocalStt,
  onCreateRemotePairing,
  onReconnect,
  onOpenProfiles: _onOpenProfiles,
  onLoadMcpSnippets,
  onListAudit,
}: SettingsDrawerProps) {
  void _profiles;
  void _onOpenProfiles;

  const isDemoMode = Boolean(demoPreviewActive || isOfflineDemo);
  const isDisconnectedLive = connectionMode !== 'connected' && !isDemoMode;

  const panelRef = useRef<HTMLDivElement | null>(null);
  const hotkeyBoxRef = useRef<HTMLDivElement | null>(null);
  const tabButtonRefs = useRef<Partial<Record<SettingsTabId, HTMLButtonElement | null>>>({});

  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab ?? 'speech');
  const [draft, setDraft] = useState<ServiceConfig>(serviceConfig);
  const [externalConfigChanged, setExternalConfigChanged] = useState(false);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [devToolsOpen, setDevToolsOpen] = useState(false);
  const [devSubTab, setDevSubTab] = useState<'mcp' | 'audit'>('mcp');
  const [showLlmApiKey, setShowLlmApiKey] = useState(false);
  const [showSttApiKey, setShowSttApiKey] = useState(false);
  const [probing, setProbing] = useState(false);
  const [installingTarget, setInstallingTarget] = useState<'stt' | 'tts' | null>(null);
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
  const [hermesBusy, setHermesBusy] = useState(false);
  const [hermesError, setHermesError] = useState<string | null>(null);

  const [mcpSnippets, setMcpSnippets] = useState<McpSnippetsResponse | null>(null);
  const [mcpLoading, setMcpLoading] = useState(false);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [copiedMcpKey, setCopiedMcpKey] = useState<string | null>(null);
  const [auditEntries, setAuditEntries] = useState<AgentAuditEntry[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);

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
  const [checkingPrereqs, setCheckingPrereqs] = useState(false);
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
  const [tailscaleQrVisible, setTailscaleQrVisible] = useState(false);
  const [tailscaleError, setTailscaleError] = useState<string | null>(null);
  const [copiedTailscale, setCopiedTailscale] = useState(false);

  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingResult, setPairingResult] = useState<RemotePairingResponse | null>(null);
  const [lanQrVisible, setLanQrVisible] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [copiedPairing, setCopiedPairing] = useState(false);

  const capturingHotkeyRef = useRef(false);
  useEffect(() => {
    capturingHotkeyRef.current = capturingHotkey;
    if (capturingHotkey) {
      window.setTimeout(() => hotkeyBoxRef.current?.focus(), 0);
    }
  }, [capturingHotkey]);

  const isConfigDirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(serviceConfig),
    [draft, serviceConfig],
  );
  const isConfigDirtyRef = useRef(isConfigDirty);
  useEffect(() => {
    isConfigDirtyRef.current = isConfigDirty;
    if (!isConfigDirty) {
      setConfirmCloseOpen(false);
      setExternalConfigChanged(false);
    }
  }, [isConfigDirty]);

  // FE-009: Never clobber unsaved user draft on background serviceConfig resyncs
  const prevServiceConfigRef = useRef<ServiceConfig>(serviceConfig);
  const prevServiceConfigJsonRef = useRef<string>(JSON.stringify(serviceConfig));
  const expectedSelfSttJsonRef = useRef<string | null>(null);
  useEffect(() => {
    const prevConfig = prevServiceConfigRef.current;
    const incomingJson = JSON.stringify(serviceConfig);
    const changed = incomingJson !== prevServiceConfigJsonRef.current;
    prevServiceConfigRef.current = serviceConfig;
    prevServiceConfigJsonRef.current = incomingJson;

    const ep = (serviceConfig.llm.endpoint || '').replace(/\/+$/, '');
    if (ep && serviceConfig.llm.api_key) {
      setLlmKeysByEndpoint((prev) => ({ ...prev, [ep]: serviceConfig.llm.api_key ?? '' }));
    }
    if (serviceConfig.stt.mode === 'cloud_api' && serviceConfig.stt.api_key) {
      const prov = serviceConfig.stt.provider || 'openai';
      setSttCloudKeysByProvider((prev) => ({ ...prev, [prov]: serviceConfig.stt.api_key ?? '' }));
    }

    if (!open || !isConfigDirtyRef.current) {
      expectedSelfSttJsonRef.current = null;
      setDraft(serviceConfig);
      setExternalConfigChanged(false);
    } else if (changed) {
      const expectedStt = expectedSelfSttJsonRef.current;
      const isSelfSttSave =
        expectedStt !== null &&
        JSON.stringify(serviceConfig.stt) === expectedStt &&
        JSON.stringify({ ...serviceConfig, stt: prevConfig.stt }) === JSON.stringify(prevConfig);
      if (isSelfSttSave) {
        expectedSelfSttJsonRef.current = null;
      } else {
        setExternalConfigChanged(true);
      }
    }
  }, [serviceConfig, open]);

  // Reset transient UI state on open/close transitions
  const wasOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open) {
      setCapturingHotkey(false);
      setShowLlmApiKey(false);
      setShowSttApiKey(false);
      setConfirmDeleteModelId(null);
      setConfirmRevokeHermesId(null);
      setConfirmCloseOpen(false);
      setExternalConfigChanged(false);
      return;
    }
    if (!wasOpen) {
      setDraft(serviceConfig);
      setExternalConfigChanged(false);
      setConfirmCloseOpen(false);
    }
    if (initialTab) {
      setActiveTab(initialTab);
      setNotice(null);
    }
  }, [open, initialTab, serviceConfig]);

  // Lock body scroll while drawer is open
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  const handleAttemptClose = useCallback(() => {
    if (capturingHotkeyRef.current) {
      setCapturingHotkey(false);
      setDictationFeedback(null);
      return;
    }
    if (isConfigDirtyRef.current) {
      setConfirmCloseOpen(true);
      return;
    }
    setConfirmCloseOpen(false);
    onClose();
  }, [onClose]);

  // Shared focus-trap hook (WAVE2_INTERFACE_CONTRACT 2.1): toggling theme/tabs never resets focus
  useFocusTrap(panelRef, open, {
    onClose: handleAttemptClose,
    returnFocusTo,
    initialFocusRef: panelRef,
  });

  // Independent effect #1: load STT catalog (FE-039)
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
      // keep current catalog
    }
  }, [connectionMode, serviceConfig.stt.model]);

  useEffect(() => {
    if (!open) return;
    void loadSttCatalog();
  }, [open, loadSttCatalog]);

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

  // Independent effect #2: load Tailscale lazily when 'remote' tab is opened (FE-039)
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
    if (!open || activeTab !== 'remote') return;
    void loadTailscaleStatus();
  }, [open, activeTab, loadTailscaleStatus]);

  // Independent effect #3: subscribe to Dynamic Island state once while open (FE-039)
  useEffect(() => {
    if (!open) return;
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
  }, [open]);

  // Lazy-load MCP snippets & Audit log inside System -> Advanced -> MCP & Audit
  const loadMcpData = useCallback(async () => {
    setMcpLoading(true);
    setMcpError(null);
    try {
      if (onLoadMcpSnippets) {
        const res = await onLoadMcpSnippets();
        setMcpSnippets(res);
      } else if (connectionMode === 'connected') {
        const res = await callegaClient.getMcpSnippets();
        setMcpSnippets(res);
      } else {
        setMcpSnippets(null);
        setMcpError(
          isDemoMode
            ? 'В демо-режиме конфиги MCP доступны после подключения службы Callega.'
            : 'Подключите службу Callega, чтобы загрузить MCP-конфиги.',
        );
      }
    } catch (err) {
      setMcpError(
        err instanceof Error ? err.message : 'Не удалось загрузить MCP-конфиги',
      );
    } finally {
      setMcpLoading(false);
    }
  }, [onLoadMcpSnippets, connectionMode, isDemoMode]);

  const loadAuditData = useCallback(async () => {
    setAuditLoading(true);
    setAuditError(null);
    try {
      if (onListAudit) {
        const entries = await onListAudit();
        setAuditEntries(entries);
      } else if (connectionMode === 'connected') {
        const res = await callegaClient.listAudit({ limit: 30 });
        setAuditEntries(res.entries);
      } else if (isDemoMode) {
        setAuditEntries(DEMO_AUDIT);
      } else {
        setAuditEntries([]);
        setAuditError('Нет связи со службой Callega.');
      }
    } catch (err) {
      setAuditError(err instanceof Error ? err.message : 'Не удалось загрузить журнал');
    } finally {
      setAuditLoading(false);
    }
  }, [onListAudit, connectionMode, isDemoMode]);

  useEffect(() => {
    if (!open || activeTab !== 'system' || !advancedOpen || !devToolsOpen) return;
    if (devSubTab === 'mcp' && !mcpSnippets && !mcpLoading) {
      void loadMcpData();
    } else if (devSubTab === 'audit' && auditEntries.length === 0 && !auditLoading) {
      void loadAuditData();
    }
  }, [
    open,
    activeTab,
    advancedOpen,
    devToolsOpen,
    devSubTab,
    mcpSnippets,
    mcpLoading,
    auditEntries.length,
    auditLoading,
    loadMcpData,
    loadAuditData,
  ]);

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
    connectionMode === 'connected' &&
    (sttHealth?.state === 'ready' ||
      (serviceConfig.stt.mode === 'cloud_api' &&
        Boolean(serviceConfig.stt.endpoint && serviceConfig.stt.api_key)));

  const activeBindings = hermesStatus.bindings.filter((b) => b.status !== 'revoked');
  const inTauri = isTauriRuntime();

  // Honest Privacy Status rows (Anarlog pattern)
  const activeSttModelName =
    sttCatalog.models.find((m) => m.id === (draft.stt.model || sttCatalog.selected_model_id))
      ?.name ||
    draft.stt.model ||
    'GigaAM v4';
  const sttHost = extractEndpointHost(draft.stt.endpoint);
  const llmHost = extractEndpointHost(draft.llm.endpoint);
  const ttsHost = extractEndpointHost(draft.tts.endpoint);
  const sttIsLocal =
    draft.stt.mode === 'local_one_click' ||
    (draft.stt.mode === 'manual' && isLoopbackUrl(draft.stt.endpoint));
  const llmConfigured = Boolean(draft.llm.endpoint?.trim());
  const llmIsLocal = !llmConfigured || isLoopbackUrl(draft.llm.endpoint);
  const ttsIsLocal = draft.tts.mode === 'local_one_click' || isLoopbackUrl(draft.tts.endpoint);

  const privacyRows: Array<{
    id: string;
    label: string;
    badge: string;
    detail: string;
    tone: 'local' | 'cloud' | 'neutral';
  }> = [
    {
      id: 'audio',
      label: 'Аудио захват',
      badge: 'Локально',
      detail: 'Только на этом ПК (WebRTC / микрофон)',
      tone: 'local',
    },
    {
      id: 'stt',
      label: 'Распознавание речи',
      badge: sttIsLocal ? 'Локально' : 'Облако',
      detail:
        draft.stt.mode === 'local_one_click'
          ? `${activeSttModelName} · прямо на ПК`
          : draft.stt.mode === 'manual'
            ? sttIsLocal
              ? `Свой локальный сервер (${sttHost || '127.0.0.1'})`
              : `Внешний сервер (${sttHost || 'сеть'})`
            : `Аудио уходит в API (${sttHost || draft.stt.provider || 'cloud'})`,
      tone: sttIsLocal ? 'local' : 'cloud',
    },
    {
      id: 'llm',
      label: 'LLM брифинг',
      badge: !llmConfigured ? 'Не настроен' : llmIsLocal ? 'Локально' : 'Облако',
      detail: !llmConfigured
        ? 'Текст не покидает ПК'
        : llmIsLocal
          ? `Локальный адрес (${llmHost || 'Ollama'})`
          : `Транскрипт уходит в ${llmHost || 'облачный API'}`,
      tone: !llmConfigured ? 'neutral' : llmIsLocal ? 'local' : 'cloud',
    },
    {
      id: 'tts',
      label: 'Синтез голоса',
      badge: ttsIsLocal ? 'Локально' : 'Сеть',
      detail: ttsIsLocal
        ? 'Локальный движок на этом ПК'
        : `Внешний сервер (${ttsHost || 'endpoint'})`,
      tone: ttsIsLocal ? 'local' : 'cloud',
    },
  ];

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

  // FE-011: Targeted STT-only config update — NEVER commits dirty edits from other tabs
  const handleSelectSttModel = async (modelId: string) => {
    if (isDisconnectedLive) {
      setNotice({
        kind: 'err',
        text: 'Нет связи со службой Callega — переключение модели недоступно.',
      });
      return;
    }
    setSelectingModelId(modelId);
    setConfirmDeleteModelId(null);
    setNotice(null);
    try {
      const nextStt: ServiceConfig['stt'] = {
        ...serviceConfig.stt,
        mode: 'local_one_click',
        provider: null,
        endpoint: null,
        api_key: null,
        model: modelId,
      };
      const targetedConfig: ServiceConfig = {
        ...serviceConfig,
        stt: nextStt,
      };
      const modelName = sttCatalog.models.find((m) => m.id === modelId)?.name ?? modelId;

      if (connectionMode === 'connected' && !isDemoMode) {
        const updated = await callegaClient.selectSttModel(modelId);
        setSttCatalog(updated);
        wasSttBusyRef.current = isSttCatalogBusy(updated);
        setDraft((prev) => ({ ...prev, stt: nextStt }));
        expectedSelfSttJsonRef.current = JSON.stringify(nextStt);
        await onSaveServiceConfig(targetedConfig).catch(() => {
          expectedSelfSttJsonRef.current = null;
        });
        if (!isSttCatalogBusy(updated)) {
          await onProbeHealth().catch(() => {});
        }
        setNotice({ kind: 'ok', text: `Активная модель STT: ${modelName}.` });
      } else {
        setSttCatalog((prev) => ({ ...prev, selected_model_id: modelId }));
        setDraft((prev) => ({ ...prev, stt: nextStt }));
        setNotice({
          kind: 'ok',
          text: `Демо-предпросмотр: выбрана модель ${modelName} (служба не изменена).`,
        });
      }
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
    if (isDisconnectedLive) {
      setNotice({
        kind: 'err',
        text: 'Нет связи со службой Callega — загрузка моделей недоступна.',
      });
      return;
    }
    setDownloadingModelId(modelId);
    setConfirmDeleteModelId(null);
    setNotice(null);
    try {
      if (connectionMode === 'connected' && !isDemoMode) {
        const updated = await callegaClient.downloadSttModel(modelId);
        setSttCatalog(updated);
        const busy = isSttCatalogBusy(updated);
        wasSttBusyRef.current = busy;
        if (
          !busy &&
          (updated.engine_state === 'ready' ||
            updated.models.find((m) => m.id === modelId)?.installed)
        ) {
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
        setNotice({
          kind: 'ok',
          text: `Демо-предпросмотр: модель ${modelName} отмечена готовой (без реальной загрузки).`,
        });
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
    if (isDisconnectedLive) {
      setNotice({
        kind: 'err',
        text: 'Нет связи со службой Callega — удаление недоступно.',
      });
      return;
    }
    setDeletingModelId(modelId);
    setConfirmDeleteModelId(null);
    setNotice(null);
    try {
      const modelName = sttCatalog.models.find((m) => m.id === modelId)?.name ?? modelId;
      if (connectionMode === 'connected' && !isDemoMode) {
        const updated = await callegaClient.deleteSttModel(modelId);
        setSttCatalog(updated);
        await onProbeHealth().catch(() => {});
        setNotice({ kind: 'ok', text: `Файл модели ${modelName} удалён.` });
      } else {
        setSttCatalog((prev) => ({
          ...prev,
          models: prev.models.map((m) =>
            m.id === modelId
              ? { ...m, installed: false, downloading: false, download_progress_pct: 0, error: null }
              : m,
          ),
        }));
        setNotice({
          kind: 'ok',
          text: `Демо-предпросмотр: модель ${modelName} скрыта (файлы на ПК не затронуты).`,
        });
      }
    } catch (err) {
      setNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Не удалось удалить файл модели',
      });
    } finally {
      setDeletingModelId(null);
    }
  };

  const saveDraftConfig = async (): Promise<boolean> => {
    setSaving(true);
    setNotice(null);
    try {
      if (isDemoMode || connectionMode !== 'connected') {
        await onSaveServiceConfig(draft);
        setNotice({
          kind: 'ok',
          text: isDemoMode
            ? 'Демо-режим: изменения применены только для предпросмотра (служба не затронута).'
            : 'Нет связи со службой — изменения сохранены только локально в окне.',
        });
        return true;
      }
      await onSaveServiceConfig(draft);
      setNotice({ kind: 'ok', text: 'Параметры применены к службе Callega.' });
      return true;
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : 'Ошибка сохранения' });
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveConfig = async (e?: React.FormEvent) => {
    e?.preventDefault();
    await saveDraftConfig();
  };

  const handleSaveAndClose = async () => {
    const ok = await saveDraftConfig();
    if (ok) {
      setConfirmCloseOpen(false);
      onClose();
    }
  };

  const handleDiscardAndClose = () => {
    setDraft(serviceConfig);
    setConfirmCloseOpen(false);
    setExternalConfigChanged(false);
    onClose();
  };

  const handleProbe = async () => {
    setProbing(true);
    setNotice(null);
    try {
      await onProbeHealth();
      await loadSttCatalog();
      setNotice({
        kind: 'ok',
        text:
          connectionMode === 'connected' && !isDemoMode
            ? 'Статус служб обновлён.'
            : 'Проверка выполнена (служба не подключена или включён демо-режим).',
      });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : 'Ошибка проверки' });
    } finally {
      setProbing(false);
    }
  };

  const handleInstallSpeech = async (includeTts: boolean) => {
    if (isDemoMode || connectionMode !== 'connected') {
      setNotice({
        kind: 'err',
        text: 'Подключите службу Callega вне демо-режима для установки локального стека.',
      });
      return;
    }
    setInstallingTarget(includeTts ? 'tts' : 'stt');
    setNotice(null);
    try {
      const res = await onInstallLocalStt(includeTts);
      if (res.ok) await onProbeHealth().catch(() => {});
      setNotice({ kind: res.ok ? 'ok' : 'err', text: res.message });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : 'Ошибка установки' });
    } finally {
      setInstallingTarget(null);
    }
  };

  const handleRefreshHermes = async () => {
    setHermesBusy(true);
    setHermesError(null);
    try {
      await onRefreshHermesStatus();
    } catch (err) {
      setHermesError(
        err instanceof Error ? err.message : 'Не удалось обновить статус Hermes MCP',
      );
    } finally {
      setHermesBusy(false);
    }
  };

  const handleRevokeHermes = async (bindingId: string) => {
    setConfirmRevokeHermesId(null);
    setHermesBusy(true);
    setHermesError(null);
    try {
      await onRevokeHermesBinding(bindingId);
    } catch (err) {
      setHermesError(
        err instanceof Error ? err.message : 'Не удалось отозвать привязку Hermes',
      );
    } finally {
      setHermesBusy(false);
    }
  };

  const handleCopyMcpSnippet = async (key: string, text: string) => {
    const ok = await copyTextUniversal(text);
    if (ok) {
      setCopiedMcpKey(key);
      window.setTimeout(() => setCopiedMcpKey((prev) => (prev === key ? null : prev)), 1500);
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

  const handleRecheckPrereqs = async () => {
    setCheckingPrereqs(true);
    try {
      await onCheckDictationPrereqs();
    } finally {
      setCheckingPrereqs(false);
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
    if (connectionMode !== 'connected' || isDemoMode) {
      setTailscaleError('Подключите службу Callega вне демо-режима для управления Tailscale.');
      return;
    }
    const isActive = Boolean(tailscaleStatus?.serve_active);
    setTailscaleBusy(true);
    setTailscaleError(null);
    try {
      if (isActive) {
        await callegaClient.disableTailscale();
        setTailscaleEnableInfo(null);
        setTailscaleQrVisible(false);
        setTailscaleStatus((prev) => (prev ? { ...prev, serve_active: false } : prev));
      } else {
        const enabled = await callegaClient.enableTailscale();
        setTailscaleEnableInfo(enabled);
        setTailscaleQrVisible(true);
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

  const handleToggleTailscaleQr = async () => {
    if (tailscaleQrVisible) {
      setTailscaleQrVisible(false);
      return;
    }
    setTailscaleQrVisible(true);
    if (!tailscaleEnableInfo && connectionMode === 'connected' && !isDemoMode) {
      await handleRefreshTailscaleToken();
    }
  };

  const handleRefreshTailscaleToken = async () => {
    if (connectionMode !== 'connected' || isDemoMode) return;
    setTailscaleBusy(true);
    setTailscaleError(null);
    try {
      const enabled = await callegaClient.enableTailscale();
      setTailscaleEnableInfo(enabled);
      setTailscaleQrVisible(true);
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
    if (isDemoMode || connectionMode !== 'connected') {
      setPairingResult(null);
      setPairingError(
        isDemoMode
          ? 'Выйдите из демо-режима и подключите службу Callega для создания QR-кода.'
          : 'Служба Callega не запущена — подключите её для создания QR-кода.',
      );
      return;
    }
    setPairingBusy(true);
    setPairingError(null);
    try {
      const res = await onCreateRemotePairing();
      setPairingResult(res);
      setLanQrVisible(true);
    } catch (err) {
      setPairingResult(null);
      setPairingError(
        err instanceof Error ? err.message : 'Не удалось создать ссылку подключения.',
      );
    } finally {
      setPairingBusy(false);
    }
  };

  const handleToggleLanQr = async () => {
    if (pairingUrl) {
      setLanQrVisible((v) => !v);
      return;
    }
    await handleGeneratePairing();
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
      label: 'Телефон и TG',
      dotColor: tailscaleActive ? 'var(--status-live-dot)' : undefined,
    },
    {
      id: 'system',
      label: 'Система и API',
    },
  ];

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let nextIdx: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIdx = (idx + 1) % navTabs.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIdx = (idx - 1 + navTabs.length) % navTabs.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = navTabs.length - 1;
    }
    if (nextIdx === null) return;
    event.preventDefault();
    const nextTab = navTabs[nextIdx];
    setActiveTab(nextTab.id);
    setNotice(null);
    tabButtonRefs.current[nextTab.id]?.focus();
  };

  const llmHasKey = Boolean(draft.llm.api_key?.trim());
  const llmStatusDot = llmHasKey
    ? 'var(--status-live-dot)'
    : llmConfigured && llmIsLocal
      ? 'var(--text-muted)'
      : 'var(--status-warn-dot)';
  const llmStatusLabel = llmHasKey
    ? 'Ключ задан'
    : llmConfigured && llmIsLocal
      ? 'Локальный адрес (не проверен)'
      : 'Не настроен';

  const prereqSttReady = dictationPrereqs ? dictationPrereqs.sttReady : sttReady;
  const prereqMicReady = dictationPrereqs ? dictationPrereqs.microphoneAvailable : null;
  const prereqHotkeyOk = dictation.enabled && dictation.registered;
  const prereqHotkeyConflict = dictation.enabled && !dictation.registered;

  return (
    <div
      className="fixed inset-0 z-50 flex items-stretch justify-center p-0 sm:items-center sm:p-4"
      style={{ backgroundColor: 'var(--backdrop-color)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleAttemptClose();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-drawer-title"
        className="v3-settings-shell outline-none max-sm:fixed max-sm:inset-0 max-sm:h-[100dvh] max-sm:max-h-none max-sm:w-full max-sm:max-w-none max-sm:rounded-none max-sm:border-0"
      >
        {/* Single close button shared across mobile & desktop */}
        <button
          type="button"
          onClick={handleAttemptClose}
          className="icon-btn absolute top-2.5 right-3 z-20 h-9 w-9 sm:top-3 sm:right-4 sm:h-8 sm:w-8"
          aria-label="Закрыть настройки"
        >
          <X className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
        </button>

        <aside className="v3-settings-nav" aria-label="Разделы настроек">
          <div className="flex items-center justify-between gap-2 px-1 pr-11 pb-1.5 sm:px-1.5 sm:pr-1.5 sm:pb-3">
            <div className="flex min-w-0 items-center gap-2">
              <h2
                id="settings-drawer-title"
                className="inline-flex items-center gap-2 text-[14px] font-semibold sm:text-[13.5px]"
                style={{ letterSpacing: '-0.015em' }}
              >
                <Settings className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
                Настройки
              </h2>
              {isDemoMode && (
                <span
                  className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                  style={{
                    backgroundColor: 'var(--status-warn-bg)',
                    color: 'var(--status-warn-text)',
                    boxShadow: '0 0 0 1px var(--status-warn-border)',
                  }}
                >
                  Демо
                </span>
              )}
            </div>
          </div>

          <div
            className="grid grid-cols-2 gap-1.5 sm:flex sm:flex-col sm:gap-1"
            role="tablist"
            aria-label="Разделы настроек"
          >
            {navTabs.map((tab, idx) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  ref={(el) => {
                    tabButtonRefs.current[tab.id] = el;
                  }}
                  id={`settings-tab-${tab.id}`}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-controls={`settings-panel-${tab.id}`}
                  tabIndex={active ? 0 : -1}
                  data-active={active ? 'true' : 'false'}
                  onKeyDown={(e) => handleTabKeyDown(e, idx)}
                  onClick={() => {
                    setActiveTab(tab.id);
                    setNotice(null);
                  }}
                  className="v3-settings-tab min-h-9 w-full justify-between px-2.5 py-2 text-[12px] sm:px-3 sm:py-2.5 sm:text-[12.5px]"
                >
                  <span className="truncate">{tab.label}</span>
                  {tab.dotColor && (
                    <span
                      className="v2-dot shrink-0"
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
            className="hidden items-center justify-between gap-3 py-3.5 pr-14 pl-6 sm:flex"
            style={{ boxShadow: '0 1px 0 var(--border-subtle)' }}
          >
            <div className="truncate text-[14px] font-semibold" style={{ letterSpacing: '-0.015em' }}>
              {navTabs.find((t) => t.id === activeTab)?.label}
            </div>
            {isDemoMode && (
              <span
                className="shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium"
                style={{
                  backgroundColor: 'var(--status-warn-bg)',
                  color: 'var(--status-warn-text)',
                  boxShadow: '0 0 0 1px var(--status-warn-border)',
                }}
              >
                Демо-предпросмотр · без записи в службу
              </span>
            )}
          </div>

          {/* FE-010: Inline confirmation banner when closing with unsaved changes */}
          {confirmCloseOpen && isConfigDirty && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs sm:px-6"
              style={{
                backgroundColor: 'var(--status-warn-bg)',
                color: 'var(--status-warn-text)',
                boxShadow: '0 1px 0 var(--status-warn-border)',
              }}
            >
              <div className="flex items-center gap-2 font-medium">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>Есть несохранённые изменения</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveAndClose()}
                  className="btn-primary h-7 px-2.5 text-[11.5px]"
                >
                  {saving ? 'Сохранение…' : 'Сохранить'}
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleDiscardAndClose}
                  className="btn-danger h-7 px-2.5 text-[11.5px]"
                >
                  Сбросить
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setConfirmCloseOpen(false)}
                  className="btn-ghost h-7 px-2 text-[11.5px]"
                >
                  Остаться
                </button>
              </div>
            </div>
          )}

          {/* FE-009: Non-destructive banner if daemon config changed while user has unsaved edits */}
          {externalConfigChanged && isConfigDirty && !confirmCloseOpen && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-[11.5px] sm:px-6"
              style={{
                backgroundColor: 'var(--bg-surface)',
                color: 'var(--text-secondary)',
                boxShadow: '0 1px 0 var(--border-subtle)',
              }}
            >
              <span>Конфигурация службы обновилась в фоне. Ваши несохранённые правки сохранены.</span>
              <button
                type="button"
                onClick={() => {
                  setDraft(serviceConfig);
                  setExternalConfigChanged(false);
                }}
                className="btn-secondary h-7 px-2.5 text-[11px]"
              >
                Обновить поля
              </button>
            </div>
          )}

          <form
            onSubmit={handleSaveConfig}
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            <div
              id={`settings-panel-${activeTab}`}
              role="tabpanel"
              aria-labelledby={`settings-tab-${activeTab}`}
              className="flex min-w-0 flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto px-3.5 py-3.5 sm:px-6 sm:py-5"
            >
              {activeTab === 'speech' && (
                <>
                  {/* Honest Privacy Status Card (Anarlog pattern) */}
                  <section
                    aria-label="Статус приватности"
                    className="flex flex-col gap-2.5 rounded-[12px] p-3.5"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      boxShadow: 'var(--ring-subtle), var(--inset-top)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <ShieldCheck
                          className="h-4 w-4 shrink-0"
                          style={{ color: 'var(--status-live-dot)' }}
                        />
                        <span className="text-[13px] font-semibold">Статус приватности</span>
                      </div>
                      <span
                        className="text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {sttIsLocal && llmIsLocal && ttsIsLocal
                          ? 'Всё остаётся на этом ПК'
                          : 'Часть шагов использует внешний API'}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {privacyRows.map((row) => (
                        <div
                          key={row.id}
                          className="flex min-w-0 items-center justify-between gap-2 rounded-[9px] px-2.5 py-2"
                          style={{
                            backgroundColor: 'var(--bg-panel)',
                            boxShadow: 'var(--ring-subtle)',
                          }}
                        >
                          <div className="min-w-0">
                            <div className="text-[12px] font-medium">{row.label}</div>
                            <div
                              className="truncate text-[10.5px]"
                              style={{ color: 'var(--text-muted)' }}
                              title={row.detail}
                            >
                              {row.detail}
                            </div>
                          </div>
                          <span
                            className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                            style={{
                              backgroundColor:
                                row.tone === 'local'
                                  ? 'var(--status-live-bg)'
                                  : row.tone === 'cloud'
                                    ? 'var(--status-warn-bg)'
                                    : 'var(--bg-surface)',
                              color:
                                row.tone === 'local'
                                  ? 'var(--status-live-text)'
                                  : row.tone === 'cloud'
                                    ? 'var(--status-warn-text)'
                                    : 'var(--text-secondary)',
                              boxShadow:
                                row.tone === 'local'
                                  ? '0 0 0 1px var(--status-live-border)'
                                  : row.tone === 'cloud'
                                    ? '0 0 0 1px var(--status-warn-border)'
                                    : 'var(--ring-subtle)',
                            }}
                          >
                            {row.tone === 'local' ? (
                              <Lock className="h-2.5 w-2.5" />
                            ) : row.tone === 'cloud' ? (
                              <Cloud className="h-2.5 w-2.5" />
                            ) : null}
                            {row.badge}
                          </span>
                        </div>
                      ))}
                    </div>
                  </section>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <span className="text-[13.5px] font-semibold">Распознавание речи</span>
                      <button
                        type="button"
                        onClick={() => void handleProbe()}
                        disabled={probing}
                        className="icon-btn h-8 w-8"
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
                    const backendLabel = isDisconnectedLive
                      ? null
                      : formatBackendLabel(sttCatalog.active_backend);
                    const runtimePct = Math.max(
                      0,
                      Math.min(100, Math.round(sttCatalog.runtime_progress_pct ?? 0)),
                    );
                    return (
                      <div className="flex flex-col gap-2.5">
                        {isDisconnectedLive && (
                          <div
                            className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] px-3 py-2.5 text-[12px]"
                            style={{
                              backgroundColor: 'var(--status-warn-bg)',
                              color: 'var(--status-warn-text)',
                              boxShadow: '0 0 0 1px var(--status-warn-border)',
                            }}
                          >
                            <span>
                              Нет связи со службой Callega — статус локальных моделей неизвестен.
                            </span>
                            <button
                              type="button"
                              onClick={onReconnect}
                              className="btn-secondary h-7 px-2.5 text-[11px]"
                            >
                              Подключить
                            </button>
                          </div>
                        )}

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
                            {!isDisconnectedLive && sttCatalog.engine_state === 'loading' && (
                              <span
                                className="font-mono-tabular text-[11px]"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                Загрузка модели в память…
                              </span>
                            )}
                          </div>

                          {!isDisconnectedLive && sttCatalog.runtime_downloading && (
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

                          {!isDisconnectedLive && sttCatalog.engine_error && (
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
                          const isSelected =
                            !isDisconnectedLive && sttCatalog.selected_model_id === model.id;
                          const isSelecting = selectingModelId === model.id;
                          const isDownloading =
                            !isDisconnectedLive &&
                            (Boolean(model.downloading) || downloadingModelId === model.id);
                          const isDeleting = deletingModelId === model.id;
                          const isInstalled = isDisconnectedLive
                            ? false
                            : model.installed !== undefined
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
                                {isDisconnectedLive ? (
                                  <span
                                    className="rounded-[8px] px-2.5 py-1 text-[11.5px]"
                                    style={{
                                      color: 'var(--text-muted)',
                                      boxShadow: 'var(--ring-subtle)',
                                    }}
                                  >
                                    Офлайн
                                  </span>
                                ) : isDownloading ? (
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
                                        className="btn-danger h-8 px-2.5 text-[11.5px]"
                                      >
                                        {isDeleting ? 'Удаляем…' : 'Удалить?'}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={isDeleting}
                                        onClick={() => setConfirmDeleteModelId(null)}
                                        className="btn-ghost h-8 px-2 text-[11.5px]"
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

                              {!isDisconnectedLive && model.error && (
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
                              stt: { ...prev.stt, endpoint: e.target.value.trim() || null },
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
                              stt: { ...prev.stt, model: e.target.value.trim() || null },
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
                              className="rounded-full px-3 py-1.5 text-[11.5px] font-medium transition-colors"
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
                              stt: { ...prev.stt, endpoint: e.target.value.trim() || null },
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
                                stt: { ...prev.stt, model: e.target.value.trim() || null },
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
                          <div className="relative flex items-center">
                            <input
                              type={showSttApiKey ? 'text' : 'password'}
                              value={draft.stt.api_key ?? ''}
                              onChange={(e) => {
                                const val = e.target.value.trim();
                                const prov = draft.stt.provider || 'openai';
                                setSttCloudKeysByProvider((map) => ({ ...map, [prov]: val }));
                                setDraft((prev) => ({
                                  ...prev,
                                  stt: { ...prev.stt, api_key: val || null },
                                }));
                              }}
                              placeholder="sk-…"
                              autoComplete="off"
                              className="font-mono-tabular input-field h-9 w-full pr-9 pl-3 text-xs"
                            />
                            <button
                              type="button"
                              onClick={() => setShowSttApiKey((v) => !v)}
                              className="absolute right-1.5 inline-grid h-7 w-7 place-items-center rounded border-0 bg-transparent"
                              style={{ color: 'var(--text-muted)' }}
                              title={showSttApiKey ? 'Скрыть ключ' : 'Показать ключ'}
                              aria-label={showSttApiKey ? 'Скрыть ключ' : 'Показать ключ'}
                            >
                              {showSttApiKey ? (
                                <EyeOff className="h-3.5 w-3.5" />
                              ) : (
                                <Eye className="h-3.5 w-3.5" />
                              )}
                            </button>
                          </div>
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
                      Глобальная диктовка и Dynamic Island работают только в настольном приложении
                      Callega (Tauri).
                    </div>
                  )}

                  {/* FE-067: Dictation readiness checklist wired to dictationPrereqs & onOpenMicSettings */}
                  <section
                    aria-label="Готовность к диктовке"
                    className="flex flex-col gap-2 rounded-[12px] p-3.5"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      boxShadow: 'var(--ring-subtle), var(--inset-top)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12.5px] font-semibold">Готовность к диктовке</span>
                      <button
                        type="button"
                        disabled={checkingPrereqs}
                        onClick={() => void handleRecheckPrereqs()}
                        className="icon-btn h-7 w-7"
                        title="Проверить готовность"
                        aria-label="Проверить готовность к диктовке"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${checkingPrereqs ? 'animate-spin' : ''}`}
                        />
                      </button>
                    </div>

                    <div className="flex flex-col gap-1.5 text-[11.5px]">
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5" style={{ backgroundColor: 'var(--bg-panel)' }}>
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className="v2-dot shrink-0"
                            style={{
                              backgroundColor: prereqSttReady
                                ? 'var(--status-live-dot)'
                                : 'var(--status-warn-dot)',
                            }}
                          />
                          <span className="font-medium">Модель STT</span>
                          <span className="truncate" style={{ color: 'var(--text-muted)' }}>
                            {prereqSttReady
                              ? activeSttModelName
                              : dictationPrereqs?.sttDetail || 'Не готова к работе'}
                          </span>
                        </div>
                        {!prereqSttReady && (
                          <button
                            type="button"
                            onClick={() => setActiveTab('speech')}
                            className="btn-secondary h-7 px-2 text-[11px]"
                          >
                            Настроить STT
                          </button>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5" style={{ backgroundColor: 'var(--bg-panel)' }}>
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className="v2-dot shrink-0"
                            style={{
                              backgroundColor:
                                prereqMicReady === true
                                  ? 'var(--status-live-dot)'
                                  : prereqMicReady === false
                                    ? 'var(--status-danger-dot)'
                                    : 'var(--text-muted)',
                            }}
                          />
                          <Mic className="h-3 w-3 shrink-0" style={{ color: 'var(--text-secondary)' }} />
                          <span className="font-medium">Микрофон</span>
                          <span className="truncate" style={{ color: 'var(--text-muted)' }}>
                            {prereqMicReady === true
                              ? dictationPrereqs?.microphoneName || 'Обнаружен'
                              : prereqMicReady === false
                                ? 'Нет доступа или устройство не найдено'
                                : 'Нажмите обновить для проверки'}
                          </span>
                        </div>
                        {(prereqMicReady === false || inTauri) && (
                          <button
                            type="button"
                            onClick={onOpenMicSettings}
                            className="btn-secondary h-7 px-2 text-[11px]"
                          >
                            Микрофон ОС
                          </button>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5" style={{ backgroundColor: 'var(--bg-panel)' }}>
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className="v2-dot shrink-0"
                            style={{
                              backgroundColor: prereqHotkeyOk
                                ? 'var(--status-live-dot)'
                                : prereqHotkeyConflict
                                  ? 'var(--status-danger-dot)'
                                  : 'var(--text-muted)',
                            }}
                          />
                          <span className="font-medium">Глобальная клавиша</span>
                          <span className="font-mono-tabular" style={{ color: 'var(--text-muted)' }}>
                            {dictation.accelerator}
                          </span>
                        </div>
                        <span
                          className="text-[11px]"
                          style={{
                            color: prereqHotkeyOk
                              ? 'var(--status-live-text)'
                              : prereqHotkeyConflict
                                ? 'var(--status-danger-text)'
                                : 'var(--text-muted)',
                          }}
                        >
                          {!inTauri
                            ? 'Только ПК'
                            : prereqHotkeyOk
                              ? 'Активна'
                              : prereqHotkeyConflict
                                ? 'Конфликт клавиши'
                                : 'Выключена'}
                        </span>
                      </div>
                    </div>
                  </section>

                  <div className={`flex flex-col gap-3 ${!inTauri ? 'opacity-60' : ''}`}>
                    <div className="v2-row-card">
                      <div>
                        <div className="text-[13px] font-medium">Диктовка в буфер</div>
                        <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                          Глобальная клавиша → распознавание → вставка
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
                        aria-label="Включить диктовку в буфер"
                      />
                    </div>

                    <div className="v2-row-card">
                      <div>
                        <div className="text-[13px] font-medium">Горячая клавиша</div>
                        <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                          Работает поверх любых окон в системе
                        </div>
                      </div>
                      {capturingHotkey && inTauri ? (
                        <div
                          ref={hotkeyBoxRef}
                          tabIndex={0}
                          role="textbox"
                          aria-label="Нажмите сочетание клавиш"
                          onKeyDown={handleHotkeyCaptureKeyDown}
                          onBlur={() => setCapturingHotkey(false)}
                          className="inline-flex items-center gap-1.5 rounded-[6px] px-2.5 py-1.5 text-[11.5px]"
                          style={{
                            backgroundColor: 'var(--bg-elevated)',
                            boxShadow: 'var(--ring-strong)',
                          }}
                        >
                          <Keyboard className="h-3.5 w-3.5 animate-pulse" />
                          <span>Нажмите сочетание…</span>
                        </div>
                      ) : (
                        <div className="flex items-center gap-1.5">
                          <span
                            className="font-mono-tabular rounded-[6px] px-2.5 py-1 text-[11.5px] font-medium"
                            style={{
                              backgroundColor: 'var(--bg-input)',
                              color: 'var(--text-primary)',
                              boxShadow: 'var(--ring-std)',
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
                            className="icon-btn h-8 w-8"
                            title="Изменить горячую клавишу"
                            aria-label="Изменить горячую клавишу"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="v2-row-card">
                      <div>
                        <div className="text-[13px] font-medium">Режим клавиши</div>
                        <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                          Удерживать во время речи или нажать для старта/стопа
                        </div>
                      </div>
                      <div className="v2-seg">
                        <button
                          type="button"
                          disabled={dictationBusy || !inTauri}
                          data-active={dictation.mode === 'hold' ? 'true' : 'false'}
                          onClick={() => handleChangeDictationMode('hold')}
                        >
                          Держать
                        </button>
                        <button
                          type="button"
                          disabled={dictationBusy || !inTauri}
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
                          Вставлять текст в активное окно сразу после распознавания
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={inTauri && Boolean(dictation.autoPaste)}
                        data-checked={inTauri && dictation.autoPaste ? 'true' : 'false'}
                        disabled={dictationBusy || !inTauri}
                        onClick={handleToggleAutoPaste}
                        className="v2-toggle"
                        aria-label="Автовставка Ctrl+V"
                      />
                    </div>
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
                    className={`mt-1 flex flex-col gap-2.5 border-t pt-3.5 ${!inTauri ? 'opacity-60' : ''}`}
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
                          Компактная пилюля ботов и диктовки у верхнего края экрана
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={inTauri && islandState.visible}
                        data-checked={inTauri && islandState.visible ? 'true' : 'false'}
                        disabled={islandBusy || !inTauri}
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
                            {inTauri && !islandState.capture_exclusion_supported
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
                        Проверка микрофона и буфера обмена
                      </span>
                    )}
                    <button
                      type="button"
                      disabled={!inTauri}
                      onClick={onTryDictation}
                      className="btn-secondary inline-flex h-9 shrink-0 items-center gap-1.5 px-3 text-[12px]"
                    >
                      <Play className="h-3 w-3" />
                      Попробовать
                    </button>
                  </div>
                </div>
              )}

              {activeTab === 'remote' && (
                <div className="flex min-w-0 flex-col gap-3.5">
                  <div
                    className="flex min-w-0 flex-col gap-3 overflow-hidden rounded-[12px] p-4"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      boxShadow: 'var(--ring-subtle), var(--inset-top)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <Smartphone
                          className="h-4 w-4 shrink-0"
                          style={{ color: 'var(--text-secondary)' }}
                        />
                        <div className="min-w-0">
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

                      <div className="flex shrink-0 items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void loadTailscaleStatus()}
                          disabled={tailscaleLoading || tailscaleBusy}
                          className="icon-btn h-8 w-8"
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
                          disabled={
                            tailscaleBusy ||
                            tailscaleUnavailable ||
                            connectionMode !== 'connected' ||
                            isDemoMode
                          }
                          onClick={() => void handleToggleTailscale()}
                          className="v2-toggle"
                          aria-label="Доступ с телефона (Tailscale)"
                        />
                      </div>
                    </div>

                    {tailscaleActive && tailscaleStatus?.https_url && (
                      <div
                        className="flex min-w-0 flex-col gap-3 overflow-hidden rounded-[10px] p-3.5"
                        style={{
                          backgroundColor: 'var(--bg-panel)',
                          boxShadow: 'var(--ring-subtle)',
                        }}
                      >
                        {/* P0-04: min-w-0 + overflow-hidden + truncate so HTTPS URL never breaks out */}
                        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                          <div
                            className="font-mono-tabular flex min-w-0 flex-1 items-center gap-2 overflow-hidden text-[12px]"
                            style={{ color: 'var(--status-live-text)' }}
                          >
                            <span
                              className="v2-dot shrink-0"
                              style={{ backgroundColor: 'var(--status-live-dot)' }}
                            />
                            <span
                              className="min-w-0 flex-1 truncate"
                              title={tailscaleStatus.https_url}
                            >
                              {tailscaleStatus.https_url}
                            </span>
                          </div>
                          <button
                            type="button"
                            disabled={tailscaleBusy}
                            onClick={() => void handleToggleTailscaleQr()}
                            aria-expanded={tailscaleQrVisible}
                            className="btn-secondary inline-flex h-8 shrink-0 items-center gap-1.5 px-2.5 text-[11.5px]"
                          >
                            <QrCode className="h-3.5 w-3.5" />
                            {tailscaleQrVisible ? 'Скрыть QR-код' : 'Показать QR-код'}
                          </button>
                        </div>

                        {tailscaleQrVisible && tailscaleShareUrl && (
                          <div className="flex min-w-0 flex-col items-center gap-3 sm:flex-row sm:items-start">
                            {tailscaleQrMatrix ? (
                              <div
                                className="shrink-0 rounded-[10px] border bg-white p-2.5"
                                style={{
                                  borderColor: 'var(--border-strong)',
                                  boxShadow: 'var(--ring-std)',
                                }}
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
                            ) : (
                              <div
                                className="rounded-[10px] px-3 py-2 text-[11.5px]"
                                style={{
                                  backgroundColor: 'var(--status-warn-bg)',
                                  color: 'var(--status-warn-text)',
                                  boxShadow: '0 0 0 1px var(--status-warn-border)',
                                }}
                              >
                                Ссылка слишком длинная для QR-кода — скопируйте её кнопкой ниже.
                              </div>
                            )}

                            <div className="flex w-full min-w-0 flex-1 flex-col gap-2">
                              <div
                                className="text-[11.5px] leading-relaxed"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                Отсканируйте QR камерой телефона или вставьте ссылку в Telegram
                                WebApp / браузер. Доступ работает только внутри вашего Tailnet.
                              </div>
                              <div className="flex w-full min-w-0 items-center gap-1.5">
                                <input
                                  type="text"
                                  readOnly
                                  value={tailscaleShareUrl}
                                  title={tailscaleShareUrl}
                                  aria-label="Ссылка Tailscale"
                                  className="font-mono-tabular input-field h-8 min-w-0 flex-1 truncate px-2.5 text-[11px]"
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
                              <div className="flex justify-start">
                                <button
                                  type="button"
                                  disabled={tailscaleBusy}
                                  onClick={() => void handleRefreshTailscaleToken()}
                                  className="btn-ghost h-7 px-2 text-[11px]"
                                >
                                  Обновить QR-токен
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
                    className="flex min-w-0 flex-col gap-3 overflow-hidden rounded-[12px] p-4"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      boxShadow: 'var(--ring-subtle), var(--inset-top)',
                    }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium">
                          Локальная сеть (Wi-Fi) ·{' '}
                          <span className="whitespace-nowrap">QR&#8209;код</span>
                        </div>
                        <div
                          className="mt-0.5 text-[11.5px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          Работает в одной Wi-Fi сети без Tailscale
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {pairingUrl && lanQrVisible && (
                          <button
                            type="button"
                            onClick={() => void handleGeneratePairing()}
                            disabled={pairingBusy}
                            className="icon-btn h-8 w-8"
                            title="Обновить QR-токен"
                            aria-label="Обновить QR-токен"
                          >
                            <RefreshCw
                              className={`h-3.5 w-3.5 ${pairingBusy ? 'animate-spin' : ''}`}
                            />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleToggleLanQr()}
                          disabled={pairingBusy}
                          aria-expanded={Boolean(pairingUrl && lanQrVisible)}
                          className="btn-secondary inline-flex h-8 shrink-0 items-center gap-1.5 px-2.5 text-[11.5px]"
                        >
                          <QrCode className="h-3.5 w-3.5" />
                          {pairingBusy
                            ? 'Создаём…'
                            : pairingUrl && lanQrVisible
                              ? 'Скрыть QR-код'
                              : 'Показать QR-код'}
                        </button>
                      </div>
                    </div>

                    {pairingError && (
                      <p className="text-[11.5px]" style={{ color: 'var(--status-warn-text)' }}>
                        {pairingError}
                      </p>
                    )}

                    {pairingUrl && lanQrVisible && (
                      <div className="flex min-w-0 flex-col items-center gap-2.5 pt-1">
                        {lanQrMatrix ? (
                          <div
                            className="rounded-[10px] border bg-white p-2.5"
                            style={{
                              borderColor: 'var(--border-strong)',
                              boxShadow: 'var(--ring-std)',
                            }}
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
                        ) : (
                          <div
                            className="rounded-[10px] px-3 py-2 text-[11.5px]"
                            style={{
                              backgroundColor: 'var(--status-warn-bg)',
                              color: 'var(--status-warn-text)',
                              boxShadow: '0 0 0 1px var(--status-warn-border)',
                            }}
                          >
                            Ссылка слишком длинная для QR-кода — скопируйте её ниже.
                          </div>
                        )}
                        <div className="flex w-full min-w-0 items-center gap-1.5">
                          <input
                            type="text"
                            readOnly
                            value={pairingUrl}
                            title={pairingUrl}
                            aria-label="Ссылка LAN подключения"
                            className="font-mono-tabular input-field h-8 min-w-0 flex-1 truncate px-2.5 text-[11px]"
                          />
                          <button
                            type="button"
                            onClick={() => void handleCopyPairing()}
                            className="icon-btn h-8 w-8 shrink-0"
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
                <div className="flex min-w-0 flex-col gap-3">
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
                            AI-сводка и LLM API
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
                        <span className="v2-dot" style={{ backgroundColor: llmStatusDot }} />
                        {llmStatusLabel}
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
                          className="font-mono-tabular input-field h-9 px-2.5 text-xs"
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
                          className="font-mono-tabular input-field h-9 px-2.5 text-xs"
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
                            className="font-mono-tabular input-field h-9 w-full pr-9 pl-2.5 text-xs"
                          />
                          <button
                            type="button"
                            onClick={() => setShowLlmApiKey((v) => !v)}
                            className="absolute right-1.5 inline-grid h-7 w-7 place-items-center rounded border-0 bg-transparent"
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

                  {/* FE-042-SD: Hermes MCP with localized status badges + busy/error state */}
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
                        disabled={hermesBusy}
                        onClick={() => void handleRefreshHermes()}
                        className="icon-btn h-8 w-8"
                        title="Обновить статус Hermes"
                        aria-label="Обновить статус Hermes"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${hermesBusy ? 'animate-spin' : ''}`}
                        />
                      </button>
                    </div>

                    <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                      {hermesStatus.discovery.detail ||
                        (hermesStatus.discovery.status === 'ready'
                          ? `Hermes готов · привязок: ${activeBindings.length}`
                          : 'Hermes CLI не обнаружен')}
                    </div>

                    {hermesError && (
                      <div
                        className="rounded-[8px] px-2.5 py-1.5 text-[11.5px]"
                        style={{
                          backgroundColor: 'var(--status-danger-bg)',
                          color: 'var(--status-danger-text)',
                          boxShadow: '0 0 0 1px var(--status-danger-border)',
                        }}
                      >
                        {hermesError}
                      </div>
                    )}

                    {activeBindings.length > 0 && (
                      <div className="flex flex-col gap-1.5 pt-1">
                        {activeBindings.map((b) => {
                          const visual = hermesBindingStatusVisual(b.status);
                          return (
                            <div
                              key={b.id}
                              className="flex items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5"
                              style={{ backgroundColor: 'var(--bg-input)' }}
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="font-mono-tabular min-w-0 truncate text-[11px] font-medium">
                                  {b.server_name}
                                </span>
                                <span
                                  className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
                                  style={{
                                    backgroundColor: visual.bg,
                                    color: visual.text,
                                    boxShadow: `0 0 0 1px ${visual.border}`,
                                  }}
                                >
                                  <span
                                    className="v2-dot"
                                    style={{ width: 5, height: 5, backgroundColor: visual.dot }}
                                  />
                                  {visual.label}
                                </span>
                              </div>
                              {confirmRevokeHermesId === b.id ? (
                                <div className="flex shrink-0 items-center gap-1">
                                  <button
                                    type="button"
                                    disabled={hermesBusy}
                                    onClick={() => void handleRevokeHermes(b.id)}
                                    className="btn-danger h-7 px-2 text-[10.5px]"
                                  >
                                    Отозвать?
                                  </button>
                                  <button
                                    type="button"
                                    disabled={hermesBusy}
                                    onClick={() => setConfirmRevokeHermesId(null)}
                                    className="btn-ghost h-7 px-1.5 text-[10.5px]"
                                  >
                                    Отмена
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  disabled={hermesBusy}
                                  onClick={() => setConfirmRevokeHermesId(b.id)}
                                  className="danger-icon h-7 w-7 shrink-0"
                                  title="Отозвать привязку"
                                  aria-label="Отозвать привязку"
                                >
                                  <Unlink className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="v2-row-card">
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium">Папка данных и логи</div>
                      <div
                        className="font-mono-tabular mt-0.5 truncate text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                        title={daemonUrl}
                      >
                        {inTauri ? `Служба: ${daemonUrl}` : 'Открытие папки доступно в приложении для ПК'}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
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
                      className="flex min-h-10 w-full cursor-pointer items-center justify-between border-0 bg-transparent px-4 py-2.5 text-left text-[12.5px] font-medium"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <span>Расширенные (TTS, локальный стек, MCP и журнал)</span>
                      {advancedOpen ? (
                        <ChevronDown className="h-4 w-4 shrink-0" />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0" />
                      )}
                    </button>

                    {advancedOpen && (
                      <div
                        className="flex flex-col gap-3.5 border-t p-4 text-xs"
                        style={{ borderColor: 'var(--border-subtle)' }}
                      >
                        {/* FE-012: Duplicate STT Endpoint removed — configured exclusively in Speech -> Свой сервер */}
                        <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                          Свой STT-сервер настраивается во вкладке{' '}
                          <button
                            type="button"
                            onClick={() => setActiveTab('speech')}
                            className="underline underline-offset-2"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            «Речь и модели → Свой сервер»
                          </button>
                          .
                        </div>

                        <label className="flex flex-col gap-1">
                          <span style={{ color: 'var(--text-muted)' }}>TTS Endpoint</span>
                          <input
                            type="text"
                            value={draft.tts.endpoint ?? ''}
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                tts: { ...prev.tts, endpoint: e.target.value.trim() || null },
                              }))
                            }
                            placeholder="http://127.0.0.1:8774"
                            className="font-mono-tabular input-field h-9 px-2.5 text-xs"
                          />
                        </label>

                        {/* FE-012: Split local speech install: STT-only (includeTts=false) vs optional +TTS (includeTts=true) */}
                        <div
                          className="flex flex-col gap-2 rounded-[10px] p-3"
                          style={{
                            backgroundColor: 'var(--bg-panel)',
                            boxShadow: 'var(--ring-subtle)',
                          }}
                        >
                          <span className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                            Локальный Docker-стек речи (опционально для голосовых ботов)
                          </span>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={installingTarget !== null || isDemoMode || connectionMode !== 'connected'}
                              onClick={() => void handleInstallSpeech(false)}
                              className="btn-secondary inline-flex h-8 items-center gap-1.5 px-3 text-[11.5px]"
                            >
                              <Download className="h-3.5 w-3.5" />
                              {installingTarget === 'stt'
                                ? 'Подготовка…'
                                : 'Подготовить распознавание'}
                            </button>
                            <button
                              type="button"
                              disabled={installingTarget !== null || isDemoMode || connectionMode !== 'connected'}
                              onClick={() => void handleInstallSpeech(true)}
                              className="btn-ghost inline-flex h-8 items-center gap-1.5 px-3 text-[11.5px]"
                            >
                              <Download className="h-3.5 w-3.5" />
                              {installingTarget === 'tts'
                                ? 'Установка…'
                                : '+ Голос бота (TTS)'}
                            </button>
                          </div>
                        </div>

                        {/* Collapsible MCP snippets & Audit log (replaces deleted orphan HistoryAuditView.tsx) */}
                        <div
                          className="overflow-hidden rounded-[10px]"
                          style={{
                            backgroundColor: 'var(--bg-panel)',
                            boxShadow: 'var(--ring-subtle)',
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => setDevToolsOpen((v) => !v)}
                            aria-expanded={devToolsOpen}
                            className="flex min-h-9 w-full cursor-pointer items-center justify-between border-0 bg-transparent px-3 py-2 text-left text-[12px] font-medium"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            <span className="inline-flex items-center gap-1.5">
                              <Terminal className="h-3.5 w-3.5" style={{ color: 'var(--text-secondary)' }} />
                              Подключение MCP и журнал
                            </span>
                            {devToolsOpen ? (
                              <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                            )}
                          </button>

                          {devToolsOpen && (
                            <div
                              className="flex flex-col gap-3 border-t p-3"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="v2-seg">
                                  <button
                                    type="button"
                                    data-active={devSubTab === 'mcp' ? 'true' : 'false'}
                                    onClick={() => setDevSubTab('mcp')}
                                  >
                                    MCP-конфиги
                                  </button>
                                  <button
                                    type="button"
                                    data-active={devSubTab === 'audit' ? 'true' : 'false'}
                                    onClick={() => setDevSubTab('audit')}
                                  >
                                    Журнал ({auditEntries.length})
                                  </button>
                                </div>
                                <button
                                  type="button"
                                  disabled={devSubTab === 'mcp' ? mcpLoading : auditLoading}
                                  onClick={() =>
                                    void (devSubTab === 'mcp' ? loadMcpData() : loadAuditData())
                                  }
                                  className="icon-btn h-7 w-7"
                                  title="Обновить"
                                  aria-label="Обновить данные разработчика"
                                >
                                  <RefreshCw
                                    className={`h-3.5 w-3.5 ${
                                      (devSubTab === 'mcp' ? mcpLoading : auditLoading)
                                        ? 'animate-spin'
                                        : ''
                                    }`}
                                  />
                                </button>
                              </div>

                              {devSubTab === 'mcp' && (
                                <div className="flex flex-col gap-2.5">
                                  {mcpError && (
                                    <div
                                      className="rounded-[8px] px-2.5 py-2 text-[11.5px]"
                                      style={{
                                        backgroundColor: 'var(--status-warn-bg)',
                                        color: 'var(--status-warn-text)',
                                      }}
                                    >
                                      {mcpError}
                                    </div>
                                  )}
                                  {mcpLoading && !mcpSnippets && (
                                    <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                                      Загрузка MCP-конфигов…
                                    </div>
                                  )}
                                  {mcpSnippets && (
                                    <>
                                      <div
                                        className="font-mono-tabular truncate text-[11px]"
                                        style={{ color: 'var(--text-muted)' }}
                                        title={mcpSnippets.mcp_http_url}
                                      >
                                        HTTP MCP: {mcpSnippets.mcp_http_url}
                                      </div>
                                      {(
                                        [
                                          {
                                            key: 'hermes',
                                            title: 'Hermes Agent',
                                            entry: mcpSnippets.hermes,
                                          },
                                          {
                                            key: 'claude_desktop',
                                            title: 'Claude Desktop',
                                            entry: mcpSnippets.claude_desktop,
                                          },
                                          {
                                            key: 'cursor',
                                            title: 'Cursor',
                                            entry: mcpSnippets.cursor,
                                          },
                                        ] as const
                                      ).map(({ key, title, entry }) => (
                                        <div
                                          key={key}
                                          className="flex flex-col gap-1.5 rounded-[8px] p-2.5"
                                          style={{
                                            backgroundColor: 'var(--bg-surface)',
                                            boxShadow: 'var(--ring-subtle)',
                                          }}
                                        >
                                          <div className="flex items-center justify-between gap-2">
                                            <div className="min-w-0">
                                              <div className="text-[12px] font-semibold">{title}</div>
                                              <div
                                                className="font-mono-tabular truncate text-[10.5px]"
                                                style={{ color: 'var(--text-muted)' }}
                                                title={entry.target_file}
                                              >
                                                {entry.target_file}
                                              </div>
                                            </div>
                                            <button
                                              type="button"
                                              onClick={() =>
                                                void handleCopyMcpSnippet(key, entry.snippet)
                                              }
                                              className="btn-secondary inline-flex h-7 shrink-0 items-center gap-1 px-2 text-[11px]"
                                            >
                                              {copiedMcpKey === key ? (
                                                <>
                                                  <Check
                                                    className="h-3 w-3"
                                                    style={{ color: 'var(--status-live-dot)' }}
                                                  />
                                                  Скопировано
                                                </>
                                              ) : (
                                                <>
                                                  <Copy className="h-3 w-3" />
                                                  Копировать
                                                </>
                                              )}
                                            </button>
                                          </div>
                                          <pre
                                            className="font-mono-tabular max-h-32 overflow-auto rounded-[6px] p-2 text-[10.5px] leading-relaxed"
                                            style={{
                                              backgroundColor: 'var(--bg-input)',
                                              color: 'var(--text-secondary)',
                                            }}
                                          >
                                            <code>{entry.snippet}</code>
                                          </pre>
                                        </div>
                                      ))}
                                    </>
                                  )}
                                </div>
                              )}

                              {devSubTab === 'audit' && (
                                <div className="flex flex-col gap-1.5">
                                  {auditError && (
                                    <div
                                      className="rounded-[8px] px-2.5 py-2 text-[11.5px]"
                                      style={{
                                        backgroundColor: 'var(--status-warn-bg)',
                                        color: 'var(--status-warn-text)',
                                      }}
                                    >
                                      {auditError}
                                    </div>
                                  )}
                                  {auditLoading && auditEntries.length === 0 ? (
                                    <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                                      Загрузка журнала…
                                    </div>
                                  ) : auditEntries.length === 0 ? (
                                    <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                                      Записей пока нет.
                                    </div>
                                  ) : (
                                    <div className="flex max-h-56 flex-col gap-1.5 overflow-y-auto">
                                      {auditEntries.slice(0, 20).map((entry) => (
                                        <div
                                          key={entry.id}
                                          className="flex flex-col gap-0.5 rounded-[8px] px-2.5 py-1.5"
                                          style={{
                                            backgroundColor: 'var(--bg-surface)',
                                            boxShadow: 'var(--ring-subtle)',
                                          }}
                                        >
                                          <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                                            <div className="flex min-w-0 items-center gap-1.5">
                                              <span
                                                className="v2-dot shrink-0"
                                                style={{
                                                  backgroundColor: auditDotColor(
                                                    entry.result_status,
                                                  ),
                                                }}
                                              />
                                              <span className="font-mono-tabular truncate font-medium">
                                                {entry.action_name || entry.event_type}
                                              </span>
                                            </div>
                                            <span
                                              className="font-mono-tabular shrink-0 text-[10.5px]"
                                              style={{ color: 'var(--text-muted)' }}
                                            >
                                              {formatAuditTime(entry.created_at)}
                                            </span>
                                          </div>
                                          {(entry.error_message || entry.args_summary_json) && (
                                            <div
                                              className="truncate text-[10.5px]"
                                              style={{
                                                color: entry.error_message
                                                  ? 'var(--status-danger-text)'
                                                  : 'var(--text-muted)',
                                              }}
                                              title={entry.error_message || entry.args_summary_json}
                                            >
                                              {entry.error_message || entry.args_summary_json}
                                            </div>
                                          )}
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* FE-043-SD: Notice pinned outside scroll area so it is always visible */}
            {notice && (
              <div
                role="status"
                className="flex items-center justify-between gap-2 px-3.5 py-2 text-xs sm:px-6"
                style={{
                  backgroundColor:
                    notice.kind === 'ok' ? 'var(--status-live-bg)' : 'var(--status-danger-bg)',
                  color:
                    notice.kind === 'ok'
                      ? 'var(--status-live-text)'
                      : 'var(--status-danger-text)',
                  boxShadow: '0 -1px 0 var(--border-subtle)',
                }}
              >
                <span className="min-w-0 flex-1">{notice.text}</span>
                <button
                  type="button"
                  onClick={() => setNotice(null)}
                  className="inline-grid h-6 w-6 shrink-0 place-items-center rounded-full border-0 bg-transparent"
                  style={{ color: 'inherit' }}
                  aria-label="Скрыть уведомление"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {isConfigDirty && (
              <div
                className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-3 sm:px-6"
                style={{ boxShadow: '0 -1px 0 var(--border-subtle)' }}
              >
                <span className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                  {isDemoMode
                    ? 'Демо-режим: сохранение не изменяет службу'
                    : 'Есть несохранённые изменения'}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setDraft(serviceConfig);
                      setConfirmCloseOpen(false);
                      setExternalConfigChanged(false);
                    }}
                    className="btn-ghost h-9 px-3 text-xs sm:h-8"
                  >
                    Сбросить
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="btn-primary inline-flex h-9 items-center gap-1.5 px-3.5 text-xs sm:h-8"
                  >
                    <Save className="h-3.5 w-3.5" />
                    {saving ? 'Применение…' : isDemoMode ? 'Применить (демо)' : 'Применить'}
                  </button>
                </div>
              </div>
            )}
          </form>
        </div>
      </div>
    </div>
  );
}
