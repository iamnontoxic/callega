import type {
  AgentAuditEntry,
  BotFarmStatus,
  BotProfileItem,
  DialogueState,
  HermesStatusResponse,
  McpSnippetsResponse,
  MeetingSession,
  MeetingSummary,
  MeetingVoiceSnapshot,
  ScreenFrame,
  ServiceConfig,
  ServiceHealthStatus,
  SttModelsCatalogResponse,
  Utterance,
  VoiceDefaultsV1,
} from '../api/types';
import {
  createOnCallConfig,
  createQuietSecretaryConfig,
} from '../utils/voicePresets';

const nowIso = new Date().toISOString();
const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
const oneHourAgo = new Date(Date.now() - 62 * 60_000).toISOString();
const twoHoursAgo = new Date(Date.now() - 125 * 60_000).toISOString();

export const DEMO_VOICE_DEFAULTS: VoiceDefaultsV1 = {
  default_preset_id: 'quiet_secretary',
  revision: 1,
};

export const OFFLINE_HERMES_STATUS: HermesStatusResponse = {
  discovery: {
    status: 'daemon_offline',
    cli_version: null,
    mcp_binary_available: false,
    targets: [],
    detail: 'Демон callega-daemon не подключён — реальный статус Hermes Agent недоступен.',
  },
  daemon_epoch: '',
  count: 0,
  bindings: [],
};

export const DEMO_BOT_PROFILES: BotProfileItem[] = [
  {
    profile: {
      id: 'bot_hermes_default',
      name: 'hermes-secretary',
      mode: 'hermes_connected',
      display_name: 'Callega (Hermes MCP)',
      instructions:
        'Передавай чистый транскрипт и кадры шаринга агенту Hermes. Озвучивай только подтверждённые команды.',
      response_style: 'concise_dialogue',
      voice_enabled: true,
      barge_in_enabled: false,
      sandbox: {
        isolated_to_config_dir: true,
        allowed_tools: ['meeting_read', 'meeting_say', 'screen_read', 'summary_create'],
        allow_host_fs: false,
        allow_shell: false,
      },
      llm_endpoint: null,
      tts_voice: 'ru_m5',
      voice_config: createQuietSecretaryConfig(),
      profile_revision: 1,
    },
    sandbox_verification: {
      bot_id: 'bot_hermes_default',
      enforced: true,
      strict: true,
      allowed_tools: ['meeting_read', 'meeting_say', 'screen_read', 'summary_create'],
      reason: 'Внешний MCP-агент управляет вызовами; локальный профиль ограничен конфиг-папкой.',
    },
    etag: '"1"',
  },
  {
    profile: {
      id: 'bot_ce_colleague',
      name: 'callega-voice-colleague',
      mode: 'callega_built_in',
      display_name: 'Callega Коллега',
      instructions:
        'Ты проактивный коллега на созвоне: отвечай кратко (1–2 фразы) естественной речью без списков и фиксируй договорённости.',
      response_style: 'concise_dialogue',
      voice_enabled: true,
      barge_in_enabled: true,
      sandbox: {
        isolated_to_config_dir: true,
        allowed_tools: ['meeting_read', 'meeting_say', 'screen_read', 'summary_create'],
        allow_host_fs: false,
        allow_shell: false,
      },
      llm_endpoint: 'http://127.0.0.1:8000/v1',
      tts_voice: 'ru_m5',
      voice_config: createOnCallConfig(['Callega Коллега']),
      profile_revision: 1,
    },
    sandbox_verification: {
      bot_id: 'bot_ce_colleague',
      enforced: true,
      strict: true,
      allowed_tools: ['meeting_read', 'meeting_say', 'screen_read', 'summary_create'],
      reason: 'CE Sandbox Strict проверен: только папка конфига, без доступа к файлам хоста и shell.',
    },
    etag: '"1"',
  },
];

export const DEMO_VOICE_SNAPSHOTS: Record<string, MeetingVoiceSnapshot> = {
  gm_demo_arch_sync: {
    effective_voice: {
      config: createOnCallConfig(['Callega Коллега']),
      profile_revision: 1,
      voice_revision: 1,
      suspended: false,
    },
    stage: 'standby',
    reason: 'waiting_wake',
    room_busy: false,
    emergency_muted: false,
    room_bots: [
      {
        session_id: 'gm_demo_arch_sync',
        bot_profile_id: 'bot_ce_colleague',
        display_name: 'Callega Коллега',
        aliases: [],
        wake_phrases: ['Callega Коллега'],
      },
    ],
  },
  yt_demo_product_review: {
    effective_voice: {
      config: createQuietSecretaryConfig(),
      profile_revision: 1,
      voice_revision: 1,
      suspended: false,
    },
    stage: 'idle',
    reason: 'none',
    room_busy: false,
    emergency_muted: false,
    room_bots: [],
  },
};

export const DEMO_FARM_BOTS: BotFarmStatus[] = [
  {
    id: 'gm_demo_arch_sync',
    url: 'https://meet.google.com/abc-defg-hij',
    platform: 'google_meet',
    bot_profile_id: 'bot_ce_colleague',
    status: 'in_call',
    title: 'Архитектурный синк Callega',
    participants: [
      {
        display_name: 'Никита',
        is_bot: false,
        audio_seconds: 148.2,
        utterance_count: 14,
        first_seen_at: tenMinAgo,
        last_seen_at: nowIso,
      },
      {
        display_name: 'Мария',
        is_bot: false,
        audio_seconds: 112.6,
        utterance_count: 11,
        first_seen_at: tenMinAgo,
        last_seen_at: nowIso,
      },
      {
        display_name: 'Callega Коллега',
        is_bot: true,
        audio_seconds: 9.4,
        utterance_count: 2,
        first_seen_at: tenMinAgo,
        last_seen_at: nowIso,
      },
    ],
    utterance_count: 4,
    screen_count: 2,
    started_at: tenMinAgo,
    ended_at: null,
    worker_pid: null,
    agent_attribution: null,
  },
  {
    id: 'yt_demo_product_review',
    url: 'https://telemost.yandex.ru/j/4829104721',
    platform: 'yandex_telemost',
    bot_profile_id: 'bot_hermes_default',
    status: 'lobby',
    title: 'Дизайн-ревью продукта',
    participants: [],
    utterance_count: 0,
    screen_count: 0,
    started_at: nowIso,
    ended_at: null,
    worker_pid: null,
    agent_attribution: {
      agent_session_id: 'ags_demo_hermes_01',
      client_name: 'hermes-agent',
      transport: 'mcp_http',
    },
  },
];

export const DEMO_MEETINGS_HISTORY: MeetingSession[] = [
  {
    id: 'gm_demo_arch_sync',
    url: 'https://meet.google.com/abc-defg-hij',
    platform: 'google_meet',
    bot_profile_id: 'bot_ce_colleague',
    status: 'in_call',
    title: 'Архитектурный синк Callega (Demo Preview)',
    participants: DEMO_FARM_BOTS[0].participants,
    utterance_count: 4,
    screen_count: 2,
    started_at: tenMinAgo,
    ended_at: null,
    artifacts_dir: '',
    stt_backend: 'gigaam-v4',
    tts_backend: 'teratts-v2',
  },
  {
    id: 'yt_demo_release_plan',
    url: 'https://telemost.yandex.ru/j/9930128451',
    platform: 'yandex_telemost',
    bot_profile_id: 'bot_hermes_default',
    status: 'ended',
    title: 'Планирование релиза Q4 (Demo Preview)',
    participants: [
      {
        display_name: 'Алексей',
        is_bot: false,
        audio_seconds: 310.0,
        utterance_count: 24,
        first_seen_at: twoHoursAgo,
        last_seen_at: oneHourAgo,
      },
    ],
    utterance_count: 3,
    screen_count: 1,
    started_at: twoHoursAgo,
    ended_at: oneHourAgo,
    artifacts_dir: '',
    leave_reason: 'Встреча завершена пользователем',
    stt_backend: 'gigaam-v4',
    tts_backend: 'teratts-v2',
  },
];

export const DEMO_UTTERANCES: Record<string, Utterance[]> = {
  gm_demo_arch_sync: [
    {
      id: 101,
      seq: 1,
      meeting_id: 'gm_demo_arch_sync',
      speaker: 'Никита',
      text: 'Проверяем запуск фермы ботов: каждая команда должна адресоваться строго по meeting_id.',
      start_ms: 12_000,
      end_ms: 17_400,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.96,
      created_at: tenMinAgo,
    },
    {
      id: 102,
      seq: 2,
      meeting_id: 'gm_demo_arch_sync',
      speaker: 'Мария',
      text: 'Да, и встроенный бот работает только внутри CE Sandbox — без хостовой файловой системы и shell.',
      start_ms: 21_500,
      end_ms: 28_100,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.94,
      created_at: tenMinAgo,
    },
    {
      id: 103,
      seq: 3,
      meeting_id: 'gm_demo_arch_sync',
      speaker: 'Callega Коллега',
      text: 'Принял. Зафиксировал требование по явной адресации meeting_id и строгой изоляции CE Sandbox.',
      start_ms: 29_000,
      end_ms: 33_800,
      is_bot: true,
      source: 'bot_dialogue',
      created_at: nowIso,
    },
    {
      id: 104,
      seq: 4,
      meeting_id: 'gm_demo_arch_sync',
      speaker: 'Никита',
      text: 'Отлично, Мария подготовит тест-план регресса до пятницы, а я закрою упаковку инсталлера.',
      start_ms: 38_000,
      end_ms: 43_200,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.95,
      created_at: nowIso,
    },
  ],
  yt_demo_release_plan: [
    {
      id: 201,
      seq: 1,
      meeting_id: 'yt_demo_release_plan',
      speaker: 'Алексей',
      text: 'Локальный стек GigaAM-v4 и TeraTTS v2 ставится в один клик через Docker или настраивается вручную.',
      start_ms: 15_000,
      end_ms: 22_000,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.95,
      created_at: twoHoursAgo,
    },
  ],
};

export const DEMO_SCREENS: Record<string, ScreenFrame[]> = {
  gm_demo_arch_sync: [
    {
      frame_id: 'f_0001',
      dhash: '9f8a7b6c5d4e3f21',
      presenter: 'Мария',
      file_path: 'screens/f_0001.webp',
      width: 1920,
      height: 1080,
      size_bytes: 148_320,
      digest_text: 'Схема Bot Farm: callega-daemon ↔ WebRTC Worker ↔ CE Sandbox (Strict)',
      is_revisit: false,
      captured_at: tenMinAgo,
    },
    {
      frame_id: 'f_0002',
      dhash: '4c2a119f88e0b312',
      presenter: 'Никита',
      file_path: 'screens/f_0002.webp',
      width: 1920,
      height: 1080,
      size_bytes: 162_400,
      digest_text: 'Таблица чек-листа релиза: Tauri v2, FTS5-поиск, Agent Audit Trail',
      is_revisit: false,
      captured_at: nowIso,
    },
  ],
};

export const DEMO_SUMMARIES: Record<string, MeetingSummary> = {
  gm_demo_arch_sync: {
    meeting_id: 'gm_demo_arch_sync',
    executive_summary:
      'Команда согласовала работу фермы ботов с обязательной адресацией команд по meeting_id и подтвердила fail-closed режим CE Sandbox для встроенного бота Callega.',
    key_topics: [
      'Адресация команд Bot Farm по meeting_id',
      'Изоляция встроенного бота в CE Sandbox Strict',
      'Подготовка релизного инсталлера Tauri v2',
    ],
    completed_work: [
      'Проверен контракт явного meeting_id для команд управления встречей',
      'Подтверждена блокировка доступа к файловой системе хоста и shell',
    ],
    key_decisions: [
      'Любая команда управления встречей (say, dialogue, leave) принимает явный meeting_id.',
      'Профили Callega Built-in запускаются только в CE Sandbox Strict без доступа к ФС хоста и shell.',
    ],
    action_plan: [
      {
        owner: 'Мария',
        task: 'Подготовить чек-лист регресс-тестирования Bot Farm и CE Sandbox',
        priority: 'high',
        due_hint: 'до пятницы',
        source_utterance_id: 104,
      },
      {
        owner: 'Никита',
        task: 'Собрать Tauri v2 десктопную оболочку и проверить системный трей',
        priority: 'medium',
        due_hint: 'в текущем спринте',
        source_utterance_id: 104,
      },
    ],
    open_questions: [
      'Нужно ли включать автоматическое сохранение слайдов при повторном показе того же кадра?',
    ],
    generated_at: nowIso,
    source: 'llm',
    model: 'gpt-4o-mini',
  },
};

export const DEMO_DIALOGUE_STATES: Record<string, DialogueState> = {
  gm_demo_arch_sync: 'listening',
  yt_demo_product_review: 'idle',
  yt_demo_release_plan: 'idle',
};

export const DEMO_SERVICE_CONFIG: ServiceConfig = {
  stt: {
    mode: 'local_one_click',
    endpoint: 'http://127.0.0.1:8765',
    model: 'gigaam-v4',
    language_omitted_for_gigaam: true,
  },
  tts: {
    mode: 'local_one_click',
    endpoint: 'http://127.0.0.1:8774',
    voice: 'ru_m5',
  },
  llm: {
    endpoint: 'http://127.0.0.1:8000/v1',
    model: 'qwen3-8b-instruct',
    api_key: null,
    stream: true,
  },
};

export const DEMO_STT_MODELS_CATALOG: SttModelsCatalogResponse = {
  selected_model_id: 'gigaam-v4',
  runtime_ready: true,
  runtime_downloading: false,
  runtime_progress_pct: 100,
  active_backend: 'Vulkan0',
  engine_state: 'ready',
  engine_error: null,
  models: [
    {
      id: 'gigaam-v4',
      name: 'GigaAM v4',
      ru_quality: 'Отлично (SOTA RU)',
      speed_tier: 'Очень быстро',
      size_mb: 243,
      languages: 'RU',
      runtime: 'transcribe_cpp',
      default: true,
      recommended: true,
      installed: true,
      downloading: false,
      download_progress_pct: 100,
      error: null,
    },
    {
      id: 'parakeet-tdt-v3',
      name: 'Parakeet TDT v3',
      ru_quality: 'Хорошо',
      speed_tier: 'Молниеносно',
      size_mb: 620,
      languages: 'EN / EU / RU',
      runtime: 'transcribe_cpp',
      default: false,
      recommended: false,
      installed: false,
      downloading: false,
      error: null,
    },
    {
      id: 'whisper-large-v3-turbo',
      name: 'Whisper Large v3 Turbo',
      ru_quality: 'Очень хорошо',
      speed_tier: 'Средне',
      size_mb: 820,
      languages: '99 языков',
      runtime: 'transcribe_cpp',
      default: false,
      recommended: false,
      installed: false,
      downloading: false,
      error: null,
    },
    {
      id: 'whisper-small',
      name: 'Whisper Small',
      ru_quality: 'Базово',
      speed_tier: 'Быстро',
      size_mb: 244,
      languages: '99 языков',
      runtime: 'transcribe_cpp',
      default: false,
      recommended: false,
      installed: false,
      downloading: false,
      error: null,
    },
  ],
};

export const DEMO_SERVICE_HEALTH: ServiceHealthStatus[] = [
  {
    service_id: 'stt-gigaam',
    kind: 'stt',
    state: 'ready',
    endpoint: 'local://gigaam-v4',
    detail: 'GigaAM v4 · Без Docker (Демо)',
    checked_at: nowIso,
  },
  {
    service_id: 'stt-postprocess',
    kind: 'stt',
    state: 'unknown',
    endpoint: 'http://127.0.0.1:8767',
    detail: 'Демон не подключён (Offline Preview)',
    checked_at: nowIso,
  },
  {
    service_id: 'tts-teratts',
    kind: 'tts',
    state: 'unknown',
    endpoint: 'http://127.0.0.1:8774',
    detail: 'Демон не подключён (Offline Preview)',
    checked_at: nowIso,
  },
];

export const DEMO_AUDIT: AgentAuditEntry[] = [
  {
    id: 1,
    agent_session_id: 'ags_demo_hermes_01',
    meeting_id: 'gm_demo_arch_sync',
    event_type: 'resource_read',
    action_name: 'meeting://gm_demo_arch_sync/transcript',
    args_summary_json: '{"limit":50}',
    result_status: 'ok',
    latency_ms: 14,
    created_at: tenMinAgo,
  },
  {
    id: 2,
    agent_session_id: 'ags_demo_desktop_ui',
    meeting_id: 'gm_demo_arch_sync',
    event_type: 'bot_speak',
    action_name: 'rest:meetings.say',
    args_summary_json: '{"text_len":89}',
    result_status: 'ok',
    latency_ms: 410,
    created_at: nowIso,
  },
  {
    id: 3,
    agent_session_id: 'ags_demo_external',
    meeting_id: 'gm_demo_arch_sync',
    event_type: 'tool_call',
    action_name: 'callega_say',
    args_summary_json: '{"meeting_id":"gm_demo_arch_sync"}',
    result_status: 'denied',
    error_message: 'missing scope: speak',
    latency_ms: 3,
    created_at: nowIso,
  },
];

export const DEMO_MCP_SNIPPETS: McpSnippetsResponse = {
  mcp_http_url: 'http://127.0.0.1:47821/mcp',
  hermes: {
    target_file: '~/.hermes/config.yaml',
    format: 'yaml',
    snippet: [
      'mcp_servers:',
      '  callega:',
      '    url: http://127.0.0.1:47821/mcp',
      '    headers:',
      '      Authorization: "Bearer ${CALLEGA_MCP_TOKEN}"',
      '      X-Callega-Agent-Name: hermes-agent',
    ].join('\n'),
  },
  claude_desktop: {
    target_file: '%APPDATA%/Claude/claude_desktop_config.json',
    format: 'json',
    snippet: JSON.stringify(
      {
        mcpServers: {
          callega: {
            command: 'callega-mcp',
            args: ['--transport', 'stdio'],
            env: { CALLEGA_DAEMON_URL: 'http://127.0.0.1:47821' },
          },
        },
      },
      null,
      2,
    ),
  },
  cursor: {
    target_file: '.cursor/mcp.json',
    format: 'json',
    snippet: JSON.stringify(
      {
        mcpServers: {
          callega: {
            url: 'http://127.0.0.1:47821/mcp',
            headers: {
              Authorization: 'Bearer ${CALLEGA_MCP_TOKEN}',
              'X-Callega-Agent-Name': 'cursor',
            },
          },
        },
      },
      null,
      2,
    ),
  },
};
