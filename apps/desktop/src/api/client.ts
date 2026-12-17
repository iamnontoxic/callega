import type {
  AgentAuditEntry,
  AgentAuditEventType,
  BotFarmStatus,
  BotProfile,
  BotProfileItem,
  CommitHermesBindingRequest,
  ConnectionMode,
  CreateHermesBindingRequest,
  DaemonEvent,
  DaemonHealthResponse,
  DaemonHelloFrame,
  DialogueControlRequest,
  DictationTranscribeResponse,
  DialogueState,
  FieldValidationError,
  HermesBinding,
  HermesStatusResponse,
  InstallLocalSttRequest,
  InstallProvisionStatus,
  JoinMeetingRequest,
  McpSnippetsResponse,
  MeetingSession,
  MeetingStatus,
  MeetingSummary,
  MeetingVoiceSnapshot,
  PlatformId,
  ProbeHermesBindingRequest,
  RemotePairingResponse,
  ScreenFrame,
  ServiceConfig,
  ServiceHealthStatus,
  SttModelsCatalogResponse,
  TailscaleDisableResponse,
  TailscaleEnableResponse,
  TailscaleStatus,
  TranscriptSearchHit,
  UpdateMeetingVoiceRequest,
  UpdateVoiceDefaultsRequest,
  Utterance,
  VoiceDefaultsV1,
  VoicePresetsResponse,
  VoiceStopResponse,
} from './types';

const DEFAULT_DAEMON_URL = 'http://127.0.0.1:47821';
const AUTH_TOKEN_STORAGE_KEY = 'callega_remote_token_v1';
const DAEMON_URL_STORAGE_KEY = 'callega_remote_daemon_url_v1';

export function getRemoteAuthToken(): string | null {
  try {
    const raw = localStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function setRemoteAuthToken(token: string): void {
  try {
    const trimmed = token.trim();
    if (trimmed) {
      localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, trimmed);
    }
  } catch {
    // ignore storage errors
  }
}

function isPrivateOrCgnatIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
    nums.push(n);
  }
  const [a, b] = nums;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 Tailscale CGNAT
  return false;
}

function canonicalizeDaemonUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${path}`;
  } catch {
    return null;
  }
}

function isTrustedDaemonOverrideUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    if (typeof window !== 'undefined' && parsed.origin === window.location.origin) return true;
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.(ts\.net|local)$/.test(host)) return true;
    return isPrivateOrCgnatIpv4(host);
  } catch {
    return false;
  }
}

/**
 * Считывает `?token=<bearer>` (и опционально `?daemon=<url>`) при открытии PWA / Telegram WebApp,
 * сохраняет в `localStorage` и сразу удаляет из адресной строки через `history.replaceState`.
 */
export function consumeAuthParamsFromUrl(): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    const token = url.searchParams.get('token');
    const daemon = url.searchParams.get('daemon');
    const hasIncomingToken = Boolean(token && token.trim());
    let mutated = false;
    if (daemon !== null) {
      const normalized = canonicalizeDaemonUrl(daemon);
      if (normalized && (hasIncomingToken || isTrustedDaemonOverrideUrl(normalized))) {
        const prevEffectiveRaw = localStorage.getItem(DAEMON_URL_STORAGE_KEY) ?? getDaemonBaseUrl();
        const prevEffective = canonicalizeDaemonUrl(prevEffectiveRaw) ?? prevEffectiveRaw.trim().replace(/\/+$/, '');
        if (!hasIncomingToken && normalized !== prevEffective) {
          localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
        }
        localStorage.setItem(DAEMON_URL_STORAGE_KEY, normalized);
      }
      url.searchParams.delete('daemon');
      mutated = true;
    }
    if (hasIncomingToken && token) {
      setRemoteAuthToken(token.trim());
      url.searchParams.delete('token');
      mutated = true;
    }
    if (mutated) {
      const clean = `${url.pathname}${url.searchParams.toString() ? `?${url.searchParams.toString()}` : ''}${url.hash}`;
      window.history.replaceState(null, '', clean);
    }
  } catch {
    // ignore malformed URLs
  }
}

export function getDaemonBaseUrl(): string {
  const envUrl = import.meta.env.VITE_CALLEGA_DAEMON_URL as string | undefined;
  if (envUrl && envUrl.trim()) {
    return envUrl.trim().replace(/\/+$/, '');
  }
  if (typeof window !== 'undefined') {
    try {
      const stored = localStorage.getItem(DAEMON_URL_STORAGE_KEY);
      if (stored && /^https?:\/\//i.test(stored)) {
        return stored.replace(/\/+$/, '');
      }
    } catch {
      // ignore
    }
    const isTauri = '__TAURI_INTERNALS__' in window;
    if (isTauri || import.meta.env.DEV) {
      return DEFAULT_DAEMON_URL;
    }
    const loc = window.location;
    if ((loc.protocol === 'http:' || loc.protocol === 'https:') && loc.hostname !== '') {
      const host = loc.hostname.toLowerCase();
      const isLoopback =
        host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
      const servedByDaemon =
        Boolean(
          (window as unknown as { __CALLEGA_SERVED_BY_DAEMON__?: boolean })
            .__CALLEGA_SERVED_BY_DAEMON__,
        ) ||
        (typeof document !== 'undefined' &&
          document.querySelector('meta[name="callega-served-by-daemon"]') !== null);
      if (!isLoopback || loc.port === '47821' || servedByDaemon) {
        return loc.origin.replace(/\/+$/, '');
      }
    }
  }
  return DEFAULT_DAEMON_URL;
}

export class CallegaApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fieldErrors?: FieldValidationError[];

  constructor(
    status: number,
    code: string,
    message: string,
    fieldErrors?: FieldValidationError[],
  ) {
    super(message);
    this.name = 'CallegaApiError';
    this.status = status;
    this.code = code;
    this.fieldErrors = fieldErrors;
  }
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function formatIfMatch(rev: number | string): string {
  const raw = String(rev).trim().replace(/^W\//, '').replace(/^"|"$/g, '');
  return `"${raw}"`;
}

function requireMeetingId(meetingId: string, action: string): string {
  const trimmed = meetingId.trim();
  if (!trimmed) {
    throw new CallegaApiError(
      400,
      'missing_meeting_id',
      `Команда «${action}» требует явного meeting_id (выбор последней встречи запрещён).`,
    );
  }
  return trimmed;
}

export class CallegaClient {
  readonly baseUrl: string;

  constructor(baseUrl: string = getDaemonBaseUrl()) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async requestWithHeaders<T>(
    path: string,
    init: RequestInit = {},
    timeoutMs = 20_000,
  ): Promise<{ data: T; headers: Headers }> {
    const headers = new Headers(init.headers);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    headers.set('X-Callega-Agent-Name', 'desktop-ui');
    const authToken = getRemoteAuthToken();
    if (authToken && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${authToken}`);
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers,
        signal: init.signal ?? controller.signal,
      });

      const text = await response.text();
      let parsed: Record<string, unknown> | null = null;
      if (text.trim()) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
      }

      if (!response.ok) {
        const fallbackMsg = text.trim()
          ? text.trim().slice(0, 300)
          : `HTTP ${response.status} ${response.statusText}`;
        const msg =
          parsed && typeof parsed.error === 'string' && parsed.error ? parsed.error : fallbackMsg;
        const code =
          parsed && typeof parsed.code === 'string' && parsed.code ? parsed.code : 'http_error';
        const fieldErrors = Array.isArray(parsed?.field_errors)
          ? (parsed.field_errors as FieldValidationError[])
          : undefined;
        throw new CallegaApiError(response.status, code, msg, fieldErrors);
      }
      return { data: (parsed ?? {}) as T, headers: response.headers };
    } catch (err) {
      if (err instanceof CallegaApiError) {
        throw err;
      }
      throw new CallegaApiError(
        0,
        'network_unreachable',
        err instanceof Error ? err.message : 'Демон Callega недоступен',
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async request<T>(path: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<T> {
    const { data } = await this.requestWithHeaders<T>(path, init, timeoutMs);
    return data;
  }

  // ── Health & Farm ──────────────────────────────────────────────
  getHealth(): Promise<DaemonHealthResponse> {
    return this.request<DaemonHealthResponse>('/api/v1/health');
  }

  getFarmStatus(): Promise<{ active_count: number; bots: BotFarmStatus[] }> {
    return this.request<{ active_count: number; bots: BotFarmStatus[] }>('/api/v1/farm');
  }

  // ── Meetings (строго с явным meeting_id) ───────────────────────
  listMeetings(params?: {
    status?: MeetingStatus;
    platform?: PlatformId;
    limit?: number;
    offset?: number;
  }): Promise<{ count: number; meetings: MeetingSession[] }> {
    const q = new URLSearchParams();
    if (params?.status) q.set('status', params.status);
    if (params?.platform) q.set('platform', params.platform);
    if (params?.limit) q.set('limit', String(params.limit));
    if (params?.offset) q.set('offset', String(params.offset));
    const qs = q.toString();
    return this.request(`/api/v1/meetings${qs ? `?${qs}` : ''}`);
  }

  joinMeeting(req: JoinMeetingRequest): Promise<MeetingSession> {
    return this.request<MeetingSession>('/api/v1/meetings/join', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  }

  getMeeting(meetingId: string): Promise<{
    meeting: MeetingSession;
    dialogue_state: DialogueState | null;
  }> {
    const id = requireMeetingId(meetingId, 'get_meeting');
    return this.request(`/api/v1/meetings/${encodeURIComponent(id)}`);
  }

  leaveMeeting(meetingId: string, reason?: string): Promise<MeetingSession> {
    const id = requireMeetingId(meetingId, 'leave_meeting');
    return this.request<MeetingSession>(`/api/v1/meetings/${encodeURIComponent(id)}/leave`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  sayInMeeting(
    meetingId: string,
    payload: { text: string; voice?: string; wait_finish?: boolean; idempotencyKey?: string },
  ): Promise<{
    ok: boolean;
    meeting_id: string;
    request_id: string;
    phase?: 'started' | 'completed';
  }> {
    const id = requireMeetingId(meetingId, 'say');
    const idemKey = payload.idempotencyKey?.trim() || generateIdempotencyKey();
    return this.request(`/api/v1/meetings/${encodeURIComponent(id)}/say`, {
      method: 'POST',
      headers: { 'Idempotency-Key': idemKey },
      body: JSON.stringify({
        text: payload.text,
        voice: payload.voice,
        wait_finish: payload.wait_finish ?? false,
      }),
    });
  }

  setDialogue(
    meetingId: string,
    payload: DialogueControlRequest,
  ): Promise<{ ok: boolean; meeting_id: string; request_id: string }> {
    const id = requireMeetingId(meetingId, 'dialogue');
    return this.request(`/api/v1/meetings/${encodeURIComponent(id)}/dialogue`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // ── Voice Mode v1 (presets, defaults, live voice & emergency stop) ─
  getVoicePresets(): Promise<VoicePresetsResponse> {
    return this.request<VoicePresetsResponse>('/api/v1/voice/presets');
  }

  getVoiceDefaults(): Promise<VoiceDefaultsV1> {
    return this.request<VoiceDefaultsV1>('/api/v1/voice/defaults');
  }

  putVoiceDefaults(body: UpdateVoiceDefaultsRequest): Promise<VoiceDefaultsV1> {
    return this.request<VoiceDefaultsV1>('/api/v1/voice/defaults', {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  getMeetingVoice(meetingId: string): Promise<MeetingVoiceSnapshot> {
    const id = requireMeetingId(meetingId, 'get_meeting_voice');
    return this.request<MeetingVoiceSnapshot>(`/api/v1/meetings/${encodeURIComponent(id)}/voice`);
  }

  putMeetingVoice(
    meetingId: string,
    body: UpdateMeetingVoiceRequest,
  ): Promise<MeetingVoiceSnapshot> {
    const id = requireMeetingId(meetingId, 'put_meeting_voice');
    return this.request<MeetingVoiceSnapshot>(`/api/v1/meetings/${encodeURIComponent(id)}/voice`, {
      method: 'PUT',
      body: JSON.stringify({
        expected_voice_revision: body.expected_voice_revision,
        config: body.config,
        suspended: body.suspended ?? false,
      }),
    });
  }

  voiceStop(meetingId: string): Promise<VoiceStopResponse> {
    const id = requireMeetingId(meetingId, 'voice_stop');
    return this.request<VoiceStopResponse>(`/api/v1/meetings/${encodeURIComponent(id)}/voice/stop`, {
      method: 'POST',
    });
  }

  voiceResumeOutput(meetingId: string): Promise<MeetingVoiceSnapshot> {
    const id = requireMeetingId(meetingId, 'voice_resume_output');
    return this.request<MeetingVoiceSnapshot>(
      `/api/v1/meetings/${encodeURIComponent(id)}/voice/resume-output`,
      {
        method: 'POST',
      },
    );
  }

  captureScreen(
    meetingId: string,
  ): Promise<{ ok: boolean; meeting_id: string; request_id: string }> {
    const id = requireMeetingId(meetingId, 'screen_capture');
    return this.request(`/api/v1/meetings/${encodeURIComponent(id)}/screen-capture`, {
      method: 'POST',
    });
  }

  getTranscript(
    meetingId: string,
    params?: { since_seq?: number; speaker?: string; limit?: number },
  ): Promise<{ meeting_id: string; count: number; utterances: Utterance[] }> {
    const id = requireMeetingId(meetingId, 'transcript');
    const q = new URLSearchParams();
    if (params?.since_seq !== undefined) q.set('since_seq', String(params.since_seq));
    if (params?.speaker) q.set('speaker', params.speaker);
    if (params?.limit) q.set('limit', String(params.limit));
    const qs = q.toString();
    return this.request(`/api/v1/meetings/${encodeURIComponent(id)}/transcript${qs ? `?${qs}` : ''}`);
  }

  getScreens(
    meetingId: string,
    limit = 60,
  ): Promise<{ meeting_id: string; count: number; screens: ScreenFrame[] }> {
    const id = requireMeetingId(meetingId, 'screens');
    return this.request(`/api/v1/meetings/${encodeURIComponent(id)}/screens?limit=${limit}`);
  }

  getSummary(meetingId: string): Promise<MeetingSummary> {
    const id = requireMeetingId(meetingId, 'get_summary');
    return this.request<MeetingSummary>(`/api/v1/meetings/${encodeURIComponent(id)}/summary`);
  }

  generateSummary(meetingId: string): Promise<MeetingSummary> {
    const id = requireMeetingId(meetingId, 'generate_summary');
    return this.request<MeetingSummary>(
      `/api/v1/meetings/${encodeURIComponent(id)}/summary`,
      {
        method: 'POST',
      },
      120_000,
    );
  }

  searchTranscripts(
    query: string,
    meetingId?: string,
    limit = 40,
  ): Promise<{ query: string; count: number; hits: TranscriptSearchHit[] }> {
    const q = new URLSearchParams({ q: query, limit: String(limit) });
    if (meetingId) q.set('meeting_id', meetingId);
    return this.request(`/api/v1/search?${q.toString()}`);
  }

  // ── 1-Click Hermes Agent Integration ───────────────────────────
  getHermesStatus(): Promise<HermesStatusResponse> {
    return this.request<HermesStatusResponse>('/api/v1/hermes/status');
  }

  listHermesBindings(
    botProfileId?: string,
  ): Promise<{ count: number; bindings: HermesBinding[] }> {
    const q = new URLSearchParams();
    if (botProfileId) q.set('bot_profile_id', botProfileId);
    const qs = q.toString();
    return this.request(`/api/v1/hermes/bindings${qs ? `?${qs}` : ''}`);
  }

  getHermesBinding(bindingId: string): Promise<{ binding: HermesBinding }> {
    return this.request(`/api/v1/hermes/bindings/${encodeURIComponent(bindingId)}`);
  }

  async createHermesBinding(
    body: CreateHermesBindingRequest,
  ): Promise<{ binding: HermesBinding }> {
    const raw = await this.request<{ binding: HermesBinding }>('/api/v1/hermes/bindings', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return { binding: raw.binding };
  }

  commitHermesBinding(
    bindingId: string,
    body: CommitHermesBindingRequest,
  ): Promise<{ binding: HermesBinding }> {
    return this.request(`/api/v1/hermes/bindings/${encodeURIComponent(bindingId)}/commit`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  probeHermesBinding(
    bindingId: string,
    body: ProbeHermesBindingRequest,
  ): Promise<{ binding: HermesBinding }> {
    return this.request(`/api/v1/hermes/bindings/${encodeURIComponent(bindingId)}/probe-result`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  revokeHermesBinding(bindingId: string): Promise<{ binding: HermesBinding }> {
    return this.request(`/api/v1/hermes/bindings/${encodeURIComponent(bindingId)}`, {
      method: 'DELETE',
    });
  }

  // ── Bot Profiles & CE Sandbox (с ETag / If-Match) ──────────────
  listBots(): Promise<{ count: number; bots: BotProfileItem[] }> {
    return this.request('/api/v1/bots');
  }

  async getBot(botId: string): Promise<BotProfileItem> {
    const { data, headers } = await this.requestWithHeaders<BotProfileItem>(
      `/api/v1/bots/${encodeURIComponent(botId)}`,
    );
    return { ...data, etag: headers.get('etag') };
  }

  async createBot(profile: BotProfile): Promise<BotProfileItem> {
    const { data, headers } = await this.requestWithHeaders<BotProfileItem>('/api/v1/bots', {
      method: 'POST',
      body: JSON.stringify(profile),
    });
    return { ...data, etag: headers.get('etag') };
  }

  async updateBot(
    profile: BotProfile,
    ifMatchRevision?: number | string | null,
  ): Promise<BotProfileItem> {
    const rev = ifMatchRevision ?? profile.profile_revision;
    const headersInit: Record<string, string> = {};
    if (rev !== undefined && rev !== null && String(rev).trim() !== '') {
      headersInit['If-Match'] = formatIfMatch(rev);
    }
    const { data, headers } = await this.requestWithHeaders<BotProfileItem>(
      `/api/v1/bots/${encodeURIComponent(profile.id)}`,
      {
        method: 'PUT',
        headers: headersInit,
        body: JSON.stringify(profile),
      },
    );
    return { ...data, etag: headers.get('etag') };
  }

  deleteBot(botId: string): Promise<{ ok: boolean; deleted_id: string }> {
    return this.request(`/api/v1/bots/${encodeURIComponent(botId)}`, {
      method: 'DELETE',
    });
  }

  // ── Services (1-click local STT/TTS & manual config) ───────────
  getServiceConfig(): Promise<ServiceConfig> {
    return this.request('/api/v1/services/config');
  }

  putServiceConfig(cfg: ServiceConfig): Promise<ServiceConfig> {
    return this.request('/api/v1/services/config', {
      method: 'PUT',
      body: JSON.stringify(cfg),
    });
  }

  getServicesHealth(): Promise<{ count: number; services: ServiceHealthStatus[] }> {
    return this.request('/api/v1/services/health');
  }

  installLocalStt(req?: InstallLocalSttRequest): Promise<InstallProvisionStatus> {
    return this.request(
      '/api/v1/services/install-local-stt',
      {
        method: 'POST',
        body: JSON.stringify({
          dry_run: req?.dry_run ?? false,
          include_tts: req?.include_tts ?? true,
        }),
      },
      300_000,
    );
  }

  getSttModels(): Promise<SttModelsCatalogResponse> {
    return this.request<SttModelsCatalogResponse>('/api/v1/services/stt/models');
  }

  selectSttModel(modelId: string): Promise<SttModelsCatalogResponse> {
    return this.request<SttModelsCatalogResponse>('/api/v1/services/stt/models/select', {
      method: 'POST',
      body: JSON.stringify({ model_id: modelId }),
    });
  }

  downloadSttModel(modelId: string): Promise<SttModelsCatalogResponse> {
    return this.request<SttModelsCatalogResponse>(
      '/api/v1/services/stt/models/download',
      {
        method: 'POST',
        body: JSON.stringify({ model_id: modelId }),
      },
      300_000,
    );
  }

  deleteSttModel(modelId: string): Promise<SttModelsCatalogResponse> {
    return this.request<SttModelsCatalogResponse>(
      `/api/v1/services/stt/models/${encodeURIComponent(modelId)}`,
      {
        method: 'DELETE',
      },
    );
  }

  // ── Audit & MCP Snippets ───────────────────────────────────────
  listAudit(params?: {
    meeting_id?: string;
    event_type?: AgentAuditEventType;
    limit?: number;
  }): Promise<{ count: number; entries: AgentAuditEntry[] }> {
    const q = new URLSearchParams();
    if (params?.meeting_id) q.set('meeting_id', params.meeting_id);
    if (params?.event_type) q.set('event_type', params.event_type);
    if (params?.limit) q.set('limit', String(params.limit));
    const qs = q.toString();
    return this.request(`/api/v1/audit${qs ? `?${qs}` : ''}`);
  }

  getMcpSnippets(): Promise<McpSnippetsResponse> {
    return this.request('/api/v1/mcp/snippets');
  }

  // ── Remote Pairing (Phone PWA / Telegram WebApp) ───────────────
  createRemotePairing(): Promise<RemotePairingResponse> {
    return this.request<RemotePairingResponse>('/api/v1/remote/pairing', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  getTailscaleStatus(): Promise<TailscaleStatus> {
    return this.request<TailscaleStatus>('/api/v1/remote/tailscale/status');
  }

  enableTailscale(): Promise<TailscaleEnableResponse> {
    return this.request<TailscaleEnableResponse>('/api/v1/remote/tailscale/enable', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  disableTailscale(): Promise<TailscaleDisableResponse> {
    return this.request<TailscaleDisableResponse>('/api/v1/remote/tailscale/disable', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  // ── Quick Dictation (trusted local UI -> loopback GigaAM-v4) ───
  transcribeDictationWav(
    wav: Blob | ArrayBuffer,
    postprocess = true,
  ): Promise<DictationTranscribeResponse> {
    return this.request<DictationTranscribeResponse>(
      `/api/v1/dictation/transcribe?postprocess=${postprocess ? 'true' : 'false'}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: wav,
      },
    );
  }
}

export interface EventStreamCallbacks {
  onEvent: (event: DaemonEvent) => void;
  onStateChange: (state: ConnectionMode) => void;
  /**
   * История событий недоступна инкрементально (перезапуск демона — смена
   * `daemon_epoch`, или пропуск кадра `lagged`): клиент должен выполнить
   * полную пересинхронизацию состояния по REST (P1-05).
   */
  onResyncNeeded?: (reason: 'epoch_change' | 'lagged') => void;
}

/**
 * WebSocket клиент к `ws://127.0.0.1:47821/ws/v1/events` с replay по `since_seq`,
 * отслеживанием `daemon_epoch` (перезапуск демона) и экспоненциальным автореконнектом.
 */
export class CallegaEventStream {
  private readonly wsBaseUrl: string;
  private readonly callbacks: EventStreamCallbacks;
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private attempt = 0;
  private lastSeq = 0;
  /** Идентификатор эпохи демона: null = ещё не зафиксирован. */
  private daemonEpoch: string | null = null;

  constructor(baseUrl: string, callbacks: EventStreamCallbacks) {
    this.wsBaseUrl = baseUrl
      .replace(/^http:\/\//i, 'ws://')
      .replace(/^https:\/\//i, 'wss://')
      .replace(/\/+$/, '');
    this.callbacks = callbacks;
  }

  start(): void {
    this.closed = false;
    this.connect();
  }

  private detachAndCloseSocket(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    const old = this.socket;
    this.socket = null;
    if (old) {
      old.onopen = null;
      old.onmessage = null;
      old.onerror = null;
      old.onclose = null;
      try {
        old.close();
      } catch {
        // ignore close errors
      }
    }
  }

  stop(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.detachAndCloseSocket();
  }

  reconnectNow(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.detachAndCloseSocket();
    this.attempt = 0;
    if (!this.closed) {
      this.connect();
    }
  }

  /**
   * Сообщает потоку текущую эпоху демона из REST `/api/v1/health`.
   * Возвращает true, если эпоха сменилась (перезапуск демона) —
   * тогда курсор `lastSeq` уже сброшен и запрошена пересинхронизация.
   */
  noteDaemonEpoch(epoch: string | null | undefined): boolean {
    if (typeof epoch !== 'string' || !epoch) return false;
    return this.applyDaemonEpoch(epoch);
  }

  /**
   * Фиксирует эпоху демона. Первое наблюдение — только база; смена эпохи
   * означает перезапуск демона: seq нового процесса несовместим со старым
   * курсором, поэтому сбрасываем lastSeq в 0 и требуем полного ресинка.
   */
  private applyDaemonEpoch(epoch: string): boolean {
    if (this.daemonEpoch === epoch) return false;
    const previous = this.daemonEpoch;
    this.daemonEpoch = epoch;
    if (previous === null) return false;
    this.handleHistoryGap('epoch_change');
    return true;
  }

  /** Полный ресинк: сброс курсора, REST-снимок состояния и replay с нуля. */
  private handleHistoryGap(reason: 'epoch_change' | 'lagged'): void {
    this.lastSeq = 0;
    this.callbacks.onResyncNeeded?.(reason);
    this.reconnectNow();
  }

  private connect(): void {
    if (this.closed) return;
    if (this.socket) {
      this.detachAndCloseSocket();
    }
    this.callbacks.onStateChange('connecting');
    const authToken = getRemoteAuthToken();
    const tokenParam = authToken ? `&token=${encodeURIComponent(authToken)}` : '';
    const url = `${this.wsBaseUrl}/ws/v1/events?since_seq=${this.lastSeq}&include_audio_levels=true${tokenParam}`;

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = ws;

    ws.onopen = () => {
      if (this.closed || this.socket !== ws) return;
      this.attempt = 0;
      this.callbacks.onStateChange('connected');
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
      }
      this.pingTimer = setInterval(() => {
        if (this.socket === ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ cmd: 'ping' }));
        }
      }, 20_000);
    };

    ws.onmessage = (msg) => {
      if (this.closed || this.socket !== ws) return;
      try {
        const parsed = JSON.parse(String(msg.data)) as Record<string, unknown>;
        if (parsed.type === 'pong') {
          return;
        }
        if (parsed.type === 'lagged') {
          // Пропущены события broadcast-канала: инкрементальный курсор невалиден —
          // полный replay с нуля и REST-пересинхронизация (P1-05).
          this.handleHistoryGap('lagged');
          return;
        }
        if (parsed.type === 'hello') {
          // Приветственный кадр может нести эпоху демона.
          const hello = parsed as unknown as DaemonHelloFrame;
          if (typeof hello.daemon_epoch === 'string') {
            this.applyDaemonEpoch(hello.daemon_epoch);
          }
          return;
        }
        // События тоже могут нести daemon_epoch (опционально, по контракту).
        if (typeof parsed.daemon_epoch === 'string') {
          const changed = this.applyDaemonEpoch(parsed.daemon_epoch);
          if (changed) return;
        }
        if (typeof parsed.seq === 'number' && parsed.payload) {
          this.lastSeq = Math.max(this.lastSeq, parsed.seq);
          this.callbacks.onEvent(parsed as unknown as DaemonEvent);
        }
      } catch {
        // игнорируем повреждённые кадры
      }
    };

    ws.onerror = () => {
      if (this.socket !== ws) return;
      // onclose обработает реконнект
    };

    ws.onclose = () => {
      if (this.socket !== ws) return;
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this.socket = null;
      if (!this.closed) {
        this.callbacks.onStateChange('offline');
        this.scheduleReconnect();
      }
    };
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.attempt += 1;
    const delayMs = Math.min(15_000, 1200 * Math.pow(1.6, Math.min(this.attempt - 1, 5)));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }
}

export const callegaClient = new CallegaClient();
