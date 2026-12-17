export type PlatformId =
  | 'google_meet'
  | 'yandex_telemost'
  | 'zoom_web'
  | 'teams_web'
  | 'jitsi';

export type MeetingStatus =
  | 'joining'
  | 'lobby'
  | 'in_call'
  | 'leaving'
  | 'ended'
  | 'error';

export type DialogueState =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'barge_in'
  | 'standby';

export type UtteranceSource =
  | 'webrtc_stt'
  | 'dom_caption'
  | 'bot_say'
  | 'bot_dialogue';

export type Transport =
  | 'mcp_stdio'
  | 'mcp_http'
  | 'rest_ui'
  | 'hermes_plugin';

// ── Voice Mode v1 & Floor Control (crates/callega-protocol/src/voice.rs) ──

export const VOICE_SCHEMA_VERSION = 1 as const;

export type VoicePresetId =
  | 'quiet_secretary'
  | 'on_call'
  | 'open_dialogue'
  | 'custom';

export type VoiceActivationMode = 'off' | 'wake_phrase' | 'open';
export type EotMode = 'semantic' | 'silence';
export type BackchannelPolicy = 'balanced' | 'strong' | 'off';
export type BargeInSensitivity = 'low' | 'balanced' | 'high';
export type CrossTalkPolicy = 'strict';
export type ThinkingPolicy = 'off' | 'provider_default';
export type SourceKind = 'self_bot' | 'peer_bot' | 'human' | 'unknown' | 'mixed';

export type VoiceStage =
  | 'idle'
  | 'standby'
  | 'listening'
  | 'collecting'
  | 'waiting_floor'
  | 'generating'
  | 'speaking'
  | 'interrupted'
  | 'degraded';

export type VoiceReason =
  | 'voice_disabled'
  | 'paused'
  | 'waiting_wake'
  | 'window_expired'
  | 'unknown_source'
  | 'peer_bot'
  | 'echo'
  | 'backchannel'
  | 'incomplete_turn'
  | 'floor_busy'
  | 'floor_lost'
  | 'cancelled'
  | 'voice_backpressure'
  | 'voice_dependency_unavailable'
  | 'thinking_off_unavailable'
  | 'none';

export type FloorState = 'free' | 'granted' | 'speaking' | 'cooldown';

export interface EotConfig {
  mode: EotMode;
  short_silence_ms: number;
  long_silence_ms: number;
  max_turn_ms: number;
}

export interface BargeInConfig {
  enabled: boolean;
  sensitivity: BargeInSensitivity;
}

export interface SpeechConfig {
  style: ResponseStyle;
  max_sentences: number;
  max_words: number;
  thinking: ThinkingPolicy;
  stream_tts: boolean;
}

export interface TalkativenessPolicy {
  dialogue_max_ms: number;
  reply_budget_tokens: number;
  reply_budget_refill_ms: number;
  min_reply_gap_ms: number;
  max_talk_ratio: number;
  entry_quiet_ms: number;
}

export interface FieldValidationError {
  path: string;
  code: string;
  message: string;
}

export interface VoiceModeConfig {
  schema_version: number;
  preset_id: VoicePresetId;
  output_enabled: boolean;
  activation: VoiceActivationMode;
  wake_phrases: string[];
  active_window_ms: number;
  eot: EotConfig;
  backchannel: BackchannelPolicy;
  barge_in: BargeInConfig;
  cross_talk: CrossTalkPolicy;
  speech: SpeechConfig;
  talkativeness: TalkativenessPolicy;
}

export interface VoicePresetDescriptor {
  id: VoicePresetId;
  label: string;
  description: string;
  template: VoiceModeConfig;
}

export interface VoicePresetsResponse {
  schema_version: number;
  presets: VoicePresetDescriptor[];
}

export interface VoiceDefaultsV1 {
  default_preset_id: VoicePresetId;
  revision: number;
}

export interface UpdateVoiceDefaultsRequest {
  expected_revision: number;
  default_preset_id: VoicePresetId;
}

export interface EffectiveVoice {
  config: VoiceModeConfig;
  profile_revision: number;
  voice_revision: number;
  suspended: boolean;
}

export interface RoomBotEntry {
  session_id: string;
  bot_profile_id: string;
  display_name: string;
  aliases: string[];
  platform_peer_id?: string | null;
  wake_phrases: string[];
}

export interface MeetingVoiceSnapshot {
  effective_voice: EffectiveVoice;
  stage: VoiceStage;
  reason?: VoiceReason | null;
  room_busy: boolean;
  emergency_muted: boolean;
  room_bots: RoomBotEntry[];
}

export interface UpdateMeetingVoiceRequest {
  expected_voice_revision: number;
  config: VoiceModeConfig;
  suspended?: boolean;
}

export interface VoiceStopResponse {
  ok: boolean;
  meeting_id: string;
  request_id: string;
  emergency_muted: boolean;
}

export interface FloorLiveStatus {
  owner_meeting_id?: string | null;
  state: FloorState;
  reason?: string | null;
}

// ── 1-Click Hermes Agent Integration ────────────────────────────

export type HermesBindingStatus =
  | 'pending'
  | 'configured'
  | 'connected'
  | 'offline'
  | 'revoked'
  | 'error';

export type HermesScope = 'read' | 'join' | 'speak' | 'screen' | 'summary';

export interface HermesTarget {
  install_id: string;
  hermes_profile_id: string;
  label: string;
}

export interface HermesBinding {
  id: string;
  callega_profile_id: string;
  target: HermesTarget;
  server_name: string;
  scopes: string[];
  status: HermesBindingStatus;
  reason?: string | null;
  last_checked_at?: string | null;
  last_seen_at?: string | null;
  created_at: string;
  updated_at: string;
}

export type HermesDiscoveryStatus =
  | 'ready'
  | 'not_installed'
  | 'unsupported_target'
  | 'managed_config'
  | 'daemon_offline';

export interface HermesDiscoveryResult {
  status: HermesDiscoveryStatus | string;
  cli_version?: string | null;
  mcp_binary_available: boolean;
  targets: HermesTarget[];
  detail?: string | null;
}

export interface HermesStatusResponse {
  discovery: HermesDiscoveryResult;
  daemon_epoch: string;
  count: number;
  bindings: HermesBinding[];
}

export interface CreateHermesBindingRequest {
  callega_profile_id: string;
  target?: HermesTarget;
  operation_id?: string;
  requested_scopes?: HermesScope[];
  pending_only?: boolean;
}

export interface CommitHermesBindingRequest {
  operation_id: string;
  server_name: string;
  expected_config_digest: string;
}

export interface ProbeHermesBindingRequest {
  ok: boolean;
  reason?: string;
}

export interface Participant {
  display_name: string;
  platform_peer_id?: string | null;
  is_bot: boolean;
  audio_seconds: number;
  utterance_count: number;
  first_seen_at: string;
  last_seen_at: string;
}

export interface Utterance {
  id: number;
  seq: number;
  meeting_id: string;
  speaker: string;
  text: string;
  start_ms: number;
  end_ms: number;
  is_bot: boolean;
  source: UtteranceSource;
  stt_backend?: string | null;
  confidence?: number | null;
  agent_session_id?: string | null;
  source_kind?: SourceKind | null;
  platform_peer_id?: string | null;
  dialogue_filter_reason?: VoiceReason | null;
  interrupted?: boolean;
  played_ms?: number | null;
  created_at: string;
}

export interface ScreenFrame {
  frame_id: string;
  dhash: string;
  presenter: string;
  file_path: string;
  width: number;
  height: number;
  size_bytes: number;
  digest_text: string;
  is_revisit: boolean;
  revisit_of_frame?: string | null;
  captured_at: string;
}

export interface SpeakerLevel {
  speaker: string;
  rms: number;
  speaking: boolean;
}

export interface AgentAttribution {
  agent_session_id: string;
  client_name: string;
  client_version?: string | null;
  transport: Transport;
  external_session?: string | null;
  token_id?: string | null;
}

export interface MeetingSession {
  id: string;
  url: string;
  platform: PlatformId;
  bot_profile_id: string;
  status: MeetingStatus;
  title?: string | null;
  participants: Participant[];
  utterance_count: number;
  screen_count: number;
  started_at: string;
  ended_at?: string | null;
  worker_pid?: number | null;
  agent_attribution?: AgentAttribution | null;
  artifacts_dir: string;
  leave_reason?: string | null;
  stt_backend?: string | null;
  tts_backend?: string | null;
  owner_binding_id?: string | null;
  voice?: EffectiveVoice | null;
}

export interface BotFarmStatus {
  id: string;
  url: string;
  platform: PlatformId;
  bot_profile_id: string;
  status: MeetingStatus;
  title?: string | null;
  participants: Participant[];
  utterance_count: number;
  screen_count: number;
  started_at: string;
  ended_at?: string | null;
  worker_pid?: number | null;
  agent_attribution?: AgentAttribution | null;
  camera_avatar_active?: boolean;
}

export type BotMode = 'hermes_connected' | 'callega_built_in';

export type ResponseStyle = 'concise_dialogue' | 'structured_notes' | 'detailed';

export interface SandboxPolicy {
  isolated_to_config_dir: boolean;
  allowed_tools: string[];
  allow_host_fs: boolean;
  allow_shell: boolean;
}

export interface BotProfile {
  id: string;
  name: string;
  mode: BotMode;
  display_name: string;
  instructions: string;
  response_style: ResponseStyle;
  voice_enabled: boolean;
  barge_in_enabled: boolean;
  sandbox: SandboxPolicy;
  llm_endpoint?: string | null;
  tts_voice?: string | null;
  voice_config: VoiceModeConfig;
  profile_revision: number;
  virtual_camera_avatar?: boolean;
}

export interface SandboxVerification {
  bot_id: string;
  enforced: boolean;
  strict: boolean;
  allowed_tools: string[];
  reason: string;
}

export interface BotProfileItem {
  profile: BotProfile;
  sandbox_verification?: SandboxVerification | null;
  etag?: string | null;
}

export type Priority = 'low' | 'medium' | 'high' | 'critical';

export interface ActionItem {
  owner: string;
  task: string;
  priority: Priority;
  due_hint?: string | null;
  source_utterance_id?: number | null;
}

export interface SummaryChapter {
  title: string;
  summary?: string;
  start_ms: number;
  source_utterance_id?: number | null;
}

export interface DecisionItem {
  text: string;
  owner?: string | null;
  source_utterance_id?: number | null;
}

export interface SummaryQuote {
  speaker: string;
  text: string;
  start_ms: number;
  source_utterance_id?: number | null;
}

export interface MeetingSummary {
  meeting_id: string;
  executive_summary: string;
  key_topics?: string[];
  completed_work?: string[];
  key_decisions: string[];
  action_plan: ActionItem[];
  open_questions: string[];
  chapters?: SummaryChapter[];
  decisions_detailed?: DecisionItem[];
  notable_quotes?: SummaryQuote[];
  generated_at: string;
  source?: string | null;
  model?: string | null;
}

export type SttMode = 'local_one_click' | 'manual' | 'cloud_api';
export type TtsMode = 'local_one_click' | 'manual';

export interface SttConfig {
  mode: SttMode;
  endpoint?: string | null;
  model?: string | null;
  api_key?: string | null;
  provider?: string | null;
  language_omitted_for_gigaam: boolean;
}

export interface RemotePairingResponse {
  url?: string;
  pairing_url?: string;
  webapp_url?: string;
  telegram_url?: string;
  token?: string;
  expires_at?: string | null;
  expires_in_secs?: number | null;
  lan_ip?: string | null;
}

export interface TtsConfig {
  mode: TtsMode;
  endpoint?: string | null;
  voice: string;
}

export interface LlmConfig {
  endpoint?: string | null;
  model?: string | null;
  api_key?: string | null;
  stream: boolean;
}

export interface ServiceConfig {
  stt: SttConfig;
  tts: TtsConfig;
  llm: LlmConfig;
}

export type ServiceKind = 'stt' | 'tts' | 'llm' | 'docker' | 'auth';
export type ServiceState = 'unknown' | 'starting' | 'ready' | 'degraded' | 'stopped' | 'error';

export interface ServiceHealthStatus {
  service_id: string;
  kind: ServiceKind;
  state: ServiceState;
  endpoint?: string | null;
  detail?: string | null;
  checked_at: string;
}

export interface InstallLocalSttRequest {
  dry_run?: boolean;
  include_tts?: boolean;
}

export interface ProvisionStep {
  name: string;
  status: string;
  detail: string;
}

export interface InstallProvisionStatus {
  ok: boolean;
  state: string;
  docker_cli_found: boolean;
  docker_daemon_running: boolean;
  compose_file: string;
  message: string;
  steps: ProvisionStep[];
  updated_at: string;
}

export type AgentAuditEventType =
  | 'tool_call'
  | 'resource_read'
  | 'prompt_get'
  | 'bot_speak'
  | 'dialogue_toggle'
  | 'artifact_created'
  | 'auth_flow'
  | 'hermes_bind'
  | 'hermes_revoke'
  | 'voice_config_change';

export type AuditResultStatus = 'ok' | 'error' | 'denied';

export interface AgentAuditEntry {
  id: number;
  agent_session_id: string;
  meeting_id?: string | null;
  event_type: AgentAuditEventType;
  action_name: string;
  args_summary_json: string;
  result_status: AuditResultStatus;
  error_message?: string | null;
  latency_ms?: number | null;
  created_at: string;
}

export type AuditEntry = AgentAuditEntry;

export type DaemonEventPayload =
  | {
      type: 'meeting_status';
      status: MeetingStatus;
      in_call: boolean;
      lobby_waiting: boolean;
      participants: Participant[];
    }
  | {
      type: 'transcript_utterance';
      utterance: Utterance;
    }
  | {
      type: 'audio_levels';
      levels: SpeakerLevel[];
    }
  | {
      type: 'screen_frame';
      frame: ScreenFrame;
    }
  | {
      type: 'dialogue_state';
      state: DialogueState;
      speech_end_to_first_audio_ms?: number | null;
      barge_in_stop_latency_ms?: number | null;
    }
  | {
      type: 'agent_event';
      entry: AgentAuditEntry;
    }
  | {
      type: 'service_health';
      service: ServiceHealthStatus;
    }
  | {
      type: 'voice_state';
      voice_revision: number;
      stage: VoiceStage;
      reason?: VoiceReason | null;
      turn_id?: string | null;
      speech_end_to_first_audio_ms?: number | null;
      barge_in_stop_latency_ms?: number | null;
    }
  | {
      type: 'floor_changed';
      owner_meeting_id?: string | null;
      state: FloorState;
      reason?: string | null;
    }
  | {
      type: 'hermes_binding_status';
      binding_id: string;
      bot_profile_id: string;
      status: HermesBindingStatus;
      reason?: string | null;
      last_seen_at?: string | null;
    };

export interface DaemonEvent {
  v: number;
  seq: number;
  timestamp: string;
  /** Идентификатор эпохи демона (опционально): смена = перезапуск демона. */
  daemon_epoch?: string | null;
  meeting_id?: string | null;
  payload: DaemonEventPayload;
}

/**
 * Приветственный кадр WS-потока `/ws/v1/events` (опционально).
 * Несёт идентификатор эпохи демона для детекта перезапуска (P1-05).
 */
export interface DaemonHelloFrame {
  type: 'hello';
  daemon_epoch?: string;
  latest_seq?: number;
}

export interface TranscriptSearchHit {
  utterance: Utterance;
  snippet: string;
  rank: number;
}

export interface McpSnippetEntry {
  target_file: string;
  format: string;
  snippet: string;
  config?: Record<string, unknown>;
}

export interface McpSnippetsResponse {
  mcp_http_url: string;
  hermes: McpSnippetEntry;
  claude_desktop: McpSnippetEntry;
  cursor: McpSnippetEntry;
}

export interface DaemonHealthResponse {
  status: string;
  service: string;
  version: string;
  /** Идентификатор эпохи демона (опционально): смена = перезапуск демона. */
  daemon_epoch?: string;
  pid: number;
  uptime_secs: number;
  active_meetings: number;
  ws_clients: number;
  latest_event_seq: number;
}

export interface JoinMeetingRequest {
  url: string;
  bot_profile_id?: string;
  guest_name?: string;
  title?: string;
  use_saved_auth?: boolean;
  headed?: boolean;
  save_participant_wavs?: boolean;
  language?: string;
  duration_secs?: number;
  auto_reply?: boolean;
  dialogue_prompt?: string;
  force?: boolean;
  activation_override?: VoiceActivationMode;
  hermes_binding_id?: string;
  virtual_camera_avatar?: boolean;
}

export interface DialogueControlRequest {
  enabled: boolean;
  system_prompt?: string;
  voice?: string;
  model?: string;
  standby?: boolean;
}

export type ConnectionMode = 'connected' | 'connecting' | 'offline';

// ── Quick Local Dictation (global hotkey -> local GigaAM-v4 -> clipboard) ──

export type DictationMode = 'hold' | 'toggle';

export type DictationPhase =
  | 'disabled'
  | 'idle'
  | 'starting'
  | 'recording'
  | 'transcribing'
  | 'copying'
  | 'copied'
  | 'cancelled'
  | 'error';

export interface DictationSnapshot {
  enabled: boolean;
  accelerator: string;
  mode: DictationMode;
  autoPaste?: boolean;
  registered: boolean;
  state: DictationPhase;
  sessionId?: string | null;
  seq: number;
  elapsedMs: number;
  level?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  canRetryCopy: boolean;
  warningSecondsLeft?: number | null;
}

export interface DictationStateEvent {
  sessionId?: string | null;
  seq: number;
  state: DictationPhase;
  elapsedMs: number;
  level?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  canRetryCopy: boolean;
  warningSecondsLeft?: number | null;
}

export interface DictationConfigureRequest {
  enabled: boolean;
  accelerator: string;
  mode: DictationMode;
  autoPaste?: boolean;
}

export interface DictationPrereqsReport {
  microphoneAvailable: boolean;
  microphoneName?: string | null;
  sttReady: boolean;
  sttDetail?: string | null;
}

export interface DictationTranscribeResponse {
  text: string;
  model: string;
  postprocessed: boolean;
  duration_ms: number;
}

// ── Local STT Model Catalog (crates/callega-protocol/src/services.rs) ──

export interface SttModelDescriptor {
  id: string;
  name: string;
  ru_quality: string;
  speed_tier: string;
  size_mb: number;
  languages: string;
  runtime: string;
  default: boolean;
  recommended: boolean;
  installed?: boolean;
  downloading?: boolean;
  download_progress_pct?: number;
  downloaded_bytes?: number;
  total_bytes?: number;
  error?: string | null;
}

export interface SttModelsCatalogResponse {
  models: SttModelDescriptor[];
  selected_model_id: string;
  runtime_ready?: boolean;
  runtime_downloading?: boolean;
  runtime_progress_pct?: number;
  active_backend?: string | null;
  engine_state?: 'not_installed' | 'downloading' | 'loading' | 'ready' | 'error' | string;
  engine_error?: string | null;
}

export interface SelectSttModelRequest {
  model_id: string;
}

// ── Tailscale Remote Access (crates/callega-daemon/src/api/remote/tailscale.rs) ──

export interface TailscaleStatus {
  installed: boolean;
  logged_in: boolean;
  dns_name: string | null;
  serve_active: boolean;
  https_url: string | null;
  port: number;
  error: string | null;
}

export interface TailscaleEnableResponse {
  https_url: string;
  pairing_url: string;
  token: string;
  token_id: string;
  dns_name?: string | null;
}

export interface TailscaleDisableResponse {
  serve_active: boolean;
}

// ── Dynamic Island (Tauri v2 floating widget) ───────────────────

export type IslandMode = 'collapsed' | 'dictating' | 'expanded';

export interface IslandState {
  visible: boolean;
  mode: IslandMode;
  exclude_from_capture: boolean;
  capture_exclusion_supported: boolean;
}
