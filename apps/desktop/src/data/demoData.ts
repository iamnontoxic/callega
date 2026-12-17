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
  SpeakerLevel,
  SttModelsCatalogResponse,
  Utterance,
} from '../api/types';
import {
  createOnCallConfig,
  createQuietSecretaryConfig,
} from '../utils/voicePresets';

const nowMs = Date.now();
const nowIso = new Date(nowMs).toISOString();
const twelveMinAgo = new Date(nowMs - 12 * 60_000).toISOString();
const eightMinAgo = new Date(nowMs - 8 * 60_000).toISOString();
const fourMinAgo = new Date(nowMs - 4 * 60_000).toISOString();
const twoHoursAgo = new Date(nowMs - 130 * 60_000).toISOString();
const oneHourAgo = new Date(nowMs - 82 * 60_000).toISOString();
const yesterdayStart = new Date(nowMs - 22 * 3600_000).toISOString();
const yesterdayEnd = new Date(nowMs - 21.3 * 3600_000).toISOString();
const twoDaysStart = new Date(nowMs - 47 * 3600_000).toISOString();
const twoDaysEnd = new Date(nowMs - 46.2 * 3600_000).toISOString();
const threeDaysStart = new Date(nowMs - 71 * 3600_000).toISOString();
const threeDaysEnd = new Date(nowMs - 70.5 * 3600_000).toISOString();

function svgToDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.trim())}`;
}

/**
 * Слайд 1: Dark Graphite схема потоков аудио, виртуальной камеры 640×360 @ 22 FPS и изоляции CE Sandbox.
 */
export const DEMO_SVG_ARCH_FLOW = svgToDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720" fill="none">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1280" y2="720" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#14171E"/>
      <stop offset="100%" stop-color="#0B0D11"/>
    </linearGradient>
    <pattern id="grid" width="32" height="32" patternUnits="userSpaceOnUse">
      <path d="M 32 0 L 0 0 0 32" fill="none" stroke="#FFFFFF" stroke-opacity="0.035" stroke-width="1"/>
    </pattern>
  </defs>
  <rect width="1280" height="720" fill="url(#bg)"/>
  <rect width="1280" height="720" fill="url(#grid)"/>

  <rect x="48" y="40" width="1184" height="64" rx="14" fill="#151821" stroke="#2A2F3D"/>
  <circle cx="80" cy="72" r="6" fill="#34D399"/>
  <text x="100" y="78" fill="#F3F4F6" font-family="Inter, system-ui, sans-serif" font-size="18" font-weight="600">Слайд 3 — Схема потоков аудио, Virtual Camera Avatar и Bot Farm</text>
  <rect x="986" y="55" width="224" height="34" rx="8" fill="#10271F" stroke="#1F513F"/>
  <text x="1098" y="77" text-anchor="middle" fill="#6EE7B7" font-family="JetBrains Mono, monospace" font-size="13" font-weight="600">WEBRTC 48kHz · 22 FPS</text>

  <rect x="56" y="176" width="256" height="280" rx="16" fill="#141821" stroke="#2D3343" stroke-width="1.5"/>
  <text x="80" y="214" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="12">01 · CALL ROOM</text>
  <text x="80" y="244" fill="#F9FAFB" font-family="Inter, system-ui, sans-serif" font-size="20" font-weight="700">Meet / Телемост</text>
  <rect x="80" y="268" width="208" height="56" rx="10" fill="#1B202C" stroke="#31384A"/>
  <text x="96" y="292" fill="#E5E7EB" font-family="Inter, system-ui, sans-serif" font-size="13" font-weight="600">Callega Virtual Camera</text>
  <text x="96" y="312" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="11">Canvas 640×360 · Без драйверов</text>
  <rect x="80" y="338" width="208" height="56" rx="10" fill="#1B202C" stroke="#31384A"/>
  <text x="96" y="362" fill="#E5E7EB" font-family="Inter, system-ui, sans-serif" font-size="13" font-weight="600">WebAudio micBus</text>
  <text x="96" y="382" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="11">AnalyserNode FFT · TTS Gain</text>
  <text x="80" y="428" fill="#6EE7B7" font-family="JetBrains Mono, monospace" font-size="12">isSelfVideo() -&gt; skip capture</text>

  <path d="M 316 316 L 364 316" stroke="#60A5FA" stroke-width="2.5"/>
  <polygon points="364,310 376,316 364,322" fill="#60A5FA"/>

  <rect x="380" y="176" width="256" height="280" rx="16" fill="#141821" stroke="#3B82F6" stroke-opacity="0.55" stroke-width="1.5"/>
  <text x="404" y="214" fill="#93C5FD" font-family="JetBrains Mono, monospace" font-size="12">02 · PYTHON WORKER</text>
  <text x="404" y="244" fill="#F9FAFB" font-family="Inter, system-ui, sans-serif" font-size="20" font-weight="700">callega-core</text>
  <rect x="404" y="268" width="208" height="56" rx="10" fill="#1B202C" stroke="#31384A"/>
  <text x="420" y="292" fill="#E5E7EB" font-family="Inter, system-ui, sans-serif" font-size="13" font-weight="600">GigaAM v4 Local STT</text>
  <text x="420" y="312" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="11">16 kHz PCM · Vulkan0 GPU</text>
  <rect x="404" y="338" width="208" height="56" rx="10" fill="#1B202C" stroke="#31384A"/>
  <text x="420" y="362" fill="#E5E7EB" font-family="Inter, system-ui, sans-serif" font-size="13" font-weight="600">Floor &amp; Barge-in Engine</text>
  <text x="420" y="382" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="11">Stop TTS &lt; 165 мс · Wake Phrase</text>
  <text x="404" y="428" fill="#93C5FD" font-family="JetBrains Mono, monospace" font-size="12">IPC JSONL stdio &lt;-&gt; Supervisor</text>

  <path d="M 640 316 L 688 316" stroke="#A78BFA" stroke-width="2.5"/>
  <polygon points="688,310 700,316 688,322" fill="#A78BFA"/>

  <rect x="704" y="176" width="256" height="280" rx="16" fill="#141821" stroke="#8B5CF6" stroke-opacity="0.55" stroke-width="1.5"/>
  <text x="728" y="214" fill="#C4B5FD" font-family="JetBrains Mono, monospace" font-size="12">03 · RUST SUPERVISOR</text>
  <text x="728" y="244" fill="#F9FAFB" font-family="Inter, system-ui, sans-serif" font-size="20" font-weight="700">callega-daemon</text>
  <rect x="728" y="268" width="208" height="56" rx="10" fill="#1B202C" stroke="#31384A"/>
  <text x="744" y="292" fill="#E5E7EB" font-family="Inter, system-ui, sans-serif" font-size="13" font-weight="600">SQLite WAL + FTS5</text>
  <text x="744" y="312" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="11">Utterances · Chapters · Audit</text>
  <rect x="728" y="338" width="208" height="56" rx="10" fill="#1B202C" stroke="#31384A"/>
  <text x="744" y="362" fill="#E5E7EB" font-family="Inter, system-ui, sans-serif" font-size="13" font-weight="600">WS /ws/v1/events</text>
  <text x="744" y="382" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="11">Replay since_seq · audio_levels</text>
  <text x="728" y="428" fill="#C4B5FD" font-family="JetBrains Mono, monospace" font-size="12">Строгий meeting_id + ETag</text>

  <path d="M 964 316 L 1012 316" stroke="#34D399" stroke-width="2.5"/>
  <polygon points="1012,310 1024,316 1012,322" fill="#34D399"/>

  <rect x="1028" y="176" width="196" height="280" rx="16" fill="#141821" stroke="#10B981" stroke-opacity="0.55" stroke-width="1.5"/>
  <text x="1048" y="214" fill="#6EE7B7" font-family="JetBrains Mono, monospace" font-size="12">04 · ISOLATION</text>
  <text x="1048" y="244" fill="#F9FAFB" font-family="Inter, system-ui, sans-serif" font-size="19" font-weight="700">CE Sandbox</text>
  <rect x="1048" y="268" width="156" height="56" rx="10" fill="#10261E" stroke="#1E4E3D"/>
  <text x="1062" y="292" fill="#D1FAE5" font-family="Inter, system-ui, sans-serif" font-size="12.5" font-weight="600">Host FS: DENIED</text>
  <text x="1062" y="312" fill="#6EE7B7" font-family="JetBrains Mono, monospace" font-size="11">Shell: DENIED</text>
  <rect x="1048" y="338" width="156" height="56" rx="10" fill="#1B202C" stroke="#31384A"/>
  <text x="1062" y="362" fill="#E5E7EB" font-family="Inter, system-ui, sans-serif" font-size="12.5" font-weight="600">Hermes MCP</text>
  <text x="1062" y="382" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="11">Scoped Bearer</text>
  <text x="1048" y="428" fill="#6EE7B7" font-family="JetBrains Mono, monospace" font-size="11.5">Fail-closed policy</text>

  <rect x="56" y="520" width="1168" height="136" rx="16" fill="#13161E" stroke="#262B38"/>
  <text x="84" y="558" fill="#E5E7EB" font-family="Inter, system-ui, sans-serif" font-size="15" font-weight="600">Ключевые инварианты безопасности и производительности</text>
  <text x="84" y="592" fill="#9CA3AF" font-family="Inter, system-ui, sans-serif" font-size="14">• Нагрузка виртуальной камеры 640×360 (22 FPS / 11 FPS eco-mode): &lt; 3.2% одного ядра CPU без системных драйверов.</text>
  <text x="84" y="622" fill="#9CA3AF" font-family="Inter, system-ui, sans-serif" font-size="14">• Каждая команда (say, voice/stop, summary, leave) требует явного meeting_id и записывается в Agent Audit Trail.</text>
</svg>
`);

/**
 * Слайд 2: Сравнение локальных моделей распознавания русской речи (WER & RTFx на Vulkan GPU).
 */
export const DEMO_SVG_MODEL_BENCHMARK = svgToDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720" fill="none">
  <rect width="1280" height="720" fill="#0D0F14"/>
  <rect x="48" y="40" width="1184" height="64" rx="14" fill="#151922" stroke="#282E3D"/>
  <text x="80" y="78" fill="#F3F4F6" font-family="Inter, system-ui, sans-serif" font-size="18" font-weight="600">Слайд 5 — Сравнение локальных STT-моделей на русских созвонах (WER ↓ / Скорость ↑)</text>
  <rect x="1004" y="55" width="204" height="34" rx="8" fill="#1E2433" stroke="#343E57"/>
  <text x="1106" y="77" text-anchor="middle" fill="#93C5FD" font-family="JetBrains Mono, monospace" font-size="13" font-weight="600">transcribe_cpp · Vulkan</text>

  <rect x="48" y="136" width="1184" height="424" rx="16" fill="#131720" stroke="#252B39"/>
  <text x="84" y="180" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="12">МОДЕЛЬ / РАЗМЕР</text>
  <text x="420" y="180" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="12">ОШИБКА НА РУССКОЙ РЕЧИ (WER %, МЕНЬШЕ = ЛУЧШЕ)</text>
  <text x="980" y="180" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="12">СКОРОСТЬ (RTFx)</text>
  <line x1="84" y1="198" x2="1196" y2="198" stroke="#252B39"/>

  <rect x="72" y="216" width="1136" height="72" rx="12" fill="#11241E" stroke="#1F513F"/>
  <text x="92" y="248" fill="#F9FAFB" font-family="Inter, system-ui, sans-serif" font-size="17" font-weight="700">GigaAM v4 (SOTA RU)</text>
  <text x="92" y="271" fill="#6EE7B7" font-family="JetBrains Mono, monospace" font-size="12">243 МБ · Выбор по умолчанию</text>
  <rect x="420" y="238" width="186" height="26" rx="6" fill="#34D399"/>
  <text x="622" y="256" fill="#ECFDF5" font-family="JetBrains Mono, monospace" font-size="15" font-weight="700">6.2% WER</text>
  <text x="980" y="258" fill="#6EE7B7" font-family="JetBrains Mono, monospace" font-size="16" font-weight="700">42× real-time</text>

  <text x="92" y="332" fill="#E5E7EB" font-family="Inter, system-ui, sans-serif" font-size="16" font-weight="600">Whisper Large v3 Turbo</text>
  <text x="92" y="354" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="12">820 МБ · 99 языков (RU + EN)</text>
  <rect x="420" y="322" width="267" height="24" rx="6" fill="#60A5FA"/>
  <text x="702" y="339" fill="#E5E7EB" font-family="JetBrains Mono, monospace" font-size="14" font-weight="600">8.9% WER</text>
  <text x="980" y="340" fill="#D1D5DB" font-family="JetBrains Mono, monospace" font-size="15">18× real-time</text>

  <text x="92" y="412" fill="#E5E7EB" font-family="Inter, system-ui, sans-serif" font-size="16" font-weight="600">Parakeet TDT v3</text>
  <text x="92" y="434" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="12">620 МБ · RU / EN / EU</text>
  <rect x="420" y="402" width="312" height="24" rx="6" fill="#818CF8"/>
  <text x="748" y="419" fill="#E5E7EB" font-family="JetBrains Mono, monospace" font-size="14" font-weight="600">10.4% WER</text>
  <text x="980" y="420" fill="#D1D5DB" font-family="JetBrains Mono, monospace" font-size="15">55× real-time</text>

  <text x="92" y="492" fill="#E5E7EB" font-family="Inter, system-ui, sans-serif" font-size="16" font-weight="600">Whisper Small</text>
  <text x="92" y="514" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="12">244 МБ · Лёгкий CPU-фолбэк</text>
  <rect x="420" y="482" width="444" height="24" rx="6" fill="#4B5563"/>
  <text x="880" y="499" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="14">14.8% WER</text>
  <text x="980" y="500" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="15">34× real-time</text>

  <rect x="48" y="584" width="1184" height="92" rx="14" fill="#131720" stroke="#252B39"/>
  <text x="84" y="622" fill="#F3F4F6" font-family="Inter, system-ui, sans-serif" font-size="15" font-weight="600">Вывод для релиза 2.0:</text>
  <text x="84" y="650" fill="#9CA3AF" font-family="Inter, system-ui, sans-serif" font-size="14">GigaAM v4 работает локально без Docker за счёт нативного движка transcribe_cpp (Vulkan), обеспечивая задержку финализации реплики ~210 мс.</text>
</svg>
`);

/**
 * Слайд 3: Терминал проверки локального AI-стека, Docker/Native сервисов и строгого CE Sandbox.
 */
export const DEMO_SVG_DOCKER_TERMINAL = svgToDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720" fill="none">
  <rect width="1280" height="720" fill="#0A0C10"/>
  <rect x="56" y="44" width="1168" height="632" rx="16" fill="#10131A" stroke="#2A3040" stroke-width="1.5"/>
  <rect x="56" y="44" width="1168" height="48" rx="16" fill="#171B24"/>
  <circle cx="88" cy="68" r="6" fill="#EF4444"/>
  <circle cx="108" cy="68" r="6" fill="#F59E0B"/>
  <circle cx="128" cy="68" r="6" fill="#10B981"/>
  <text x="640" y="73" text-anchor="middle" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="13">Терминал — Конфигурация локального AI-стека и проверка CE Sandbox</text>

  <text x="92" y="136" fill="#60A5FA" font-family="JetBrains Mono, monospace" font-size="15">$ callega-daemon status --services --verify-sandbox</text>
  <text x="92" y="174" fill="#D1D5DB" font-family="JetBrains Mono, monospace" font-size="14">callega-daemon v2.0.0   127.0.0.1:47821   sqlite=WAL+FTS5   ws_clients=2</text>

  <text x="92" y="220" fill="#9CA3AF" font-family="JetBrains Mono, monospace" font-size="13">SERVICE             MODE              BACKEND              LATENCY     STATE</text>
  <line x1="92" y1="234" x2="1180" y2="234" stroke="#232938"/>
  <text x="92" y="264" fill="#E5E7EB" font-family="JetBrains Mono, monospace" font-size="14">stt-gigaam-v4       local_one_click   Vulkan0 (243 MB)     p95 210ms   </text>
  <text x="960" y="264" fill="#34D399" font-family="JetBrains Mono, monospace" font-size="14" font-weight="700">[READY]</text>
  <text x="92" y="298" fill="#E5E7EB" font-family="JetBrains Mono, monospace" font-size="14">tts-teratts-v2      local_one_click   ru_m5 (48 kHz)       p95 145ms   </text>
  <text x="960" y="298" fill="#34D399" font-family="JetBrains Mono, monospace" font-size="14" font-weight="700">[READY]</text>
  <text x="92" y="332" fill="#E5E7EB" font-family="JetBrains Mono, monospace" font-size="14">llm-qwen3-8b        openai_compat     127.0.0.1:8000/v1    stream=on   </text>
  <text x="960" y="332" fill="#34D399" font-family="JetBrains Mono, monospace" font-size="14" font-weight="700">[READY]</text>

  <text x="92" y="392" fill="#60A5FA" font-family="JetBrains Mono, monospace" font-size="15">$ callega-daemon audit --tail 3</text>
  <text x="92" y="428" fill="#A7F3D0" font-family="JetBrains Mono, monospace" font-size="13.5">[OK]     hermes_bind      profile=bot_hermes_default   scopes=[read,join,summary]</text>
  <text x="92" y="458" fill="#A7F3D0" font-family="JetBrains Mono, monospace" font-size="13.5">[OK]     sandbox_verify   profile=bot_ce_colleague     allow_host_fs=false allow_shell=false</text>
  <text x="92" y="488" fill="#FCD34D" font-family="JetBrains Mono, monospace" font-size="13.5">[DENIED] tool_call        action=callega_say           reason=&quot;missing scope: speak&quot;</text>

  <rect x="92" y="536" width="1088" height="98" rx="12" fill="#151A24" stroke="#273043"/>
  <text x="118" y="572" fill="#6EE7B7" font-family="JetBrains Mono, monospace" font-size="14" font-weight="600">✓ Проверка пройдена: 100% аудио обрабатывается локально · Barge-in stop p95 = 162 мс</text>
  <text x="118" y="604" fill="#9CA3AF" font-family="Inter, system-ui, sans-serif" font-size="13.5">Автономный режим работает без облачных ключей; при подключении OpenAI / OpenRouter включается глубокий LLM-брифинг.</text>
</svg>
`);

export const DEMO_SCREEN_MOCKUP_SVGS: readonly string[] = [
  DEMO_SVG_ARCH_FLOW,
  DEMO_SVG_MODEL_BENCHMARK,
  DEMO_SVG_DOCKER_TERMINAL,
];

export const OFFLINE_HERMES_STATUS: HermesStatusResponse = {
  discovery: {
    status: 'daemon_offline',
    cli_version: null,
    mcp_binary_available: false,
    targets: [],
    detail: 'Служба Callega не подключена — статус локального Hermes Agent недоступен.',
  },
  daemon_epoch: '',
  count: 0,
  bindings: [],
};

export const DEMO_HERMES_STATUS: HermesStatusResponse = {
  discovery: {
    status: 'ready',
    cli_version: '0.9.4',
    mcp_binary_available: true,
    targets: [
      {
        install_id: 'hermes_local_default',
        hermes_profile_id: 'default',
        label: 'Hermes Agent (профиль default)',
      },
    ],
    detail: 'Демо-режим: показан пример локальной интеграции Hermes MCP.',
  },
  daemon_epoch: 'demo_epoch_v2',
  count: 1,
  bindings: [
    {
      id: 'hb_demo_default_01',
      callega_profile_id: 'bot_hermes_default',
      target: {
        install_id: 'hermes_local_default',
        hermes_profile_id: 'default',
        label: 'Hermes Agent (профиль default)',
      },
      server_name: 'callega',
      scopes: ['read', 'join', 'screen', 'summary'],
      status: 'connected',
      reason: null,
      last_checked_at: fourMinAgo,
      last_seen_at: nowIso,
      created_at: yesterdayStart,
      updated_at: nowIso,
    },
  ],
};

export const DEMO_BOT_PROFILES: BotProfileItem[] = [
  {
    profile: {
      id: 'bot_hermes_default',
      name: 'hermes-secretary',
      mode: 'hermes_connected',
      display_name: 'Callega (Hermes MCP)',
      instructions:
        'Передавай чистый транскрипт и ключевые слайды агенту Hermes. В звонке соблюдай тихий режим без несанкционированных реплик.',
      response_style: 'structured_notes',
      voice_enabled: false,
      barge_in_enabled: false,
      sandbox: {
        isolated_to_config_dir: true,
        allowed_tools: ['meeting_read', 'screen_read', 'summary_create'],
        allow_host_fs: false,
        allow_shell: false,
      },
      llm_endpoint: null,
      tts_voice: 'ru_m5',
      voice_config: createQuietSecretaryConfig(),
      profile_revision: 1,
      virtual_camera_avatar: true,
    },
    sandbox_verification: {
      bot_id: 'bot_hermes_default',
      enforced: true,
      strict: true,
      allowed_tools: ['meeting_read', 'screen_read', 'summary_create'],
      reason: 'Внешний MCP-агент работает по выданным правам; профиль изолирован в папке конфигурации.',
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
        'Ты тактичный AI-коллега на созвоне: откликайся по имени кратко (1–2 фразы), уступай слово при перебивании и фиксируй решения с авторами.',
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
      virtual_camera_avatar: true,
    },
    sandbox_verification: {
      bot_id: 'bot_ce_colleague',
      enforced: true,
      strict: true,
      allowed_tools: ['meeting_read', 'meeting_say', 'screen_read', 'summary_create'],
      reason: 'Строгая изоляция проверена: доступ к файлам хоста и командной оболочке закрыт.',
    },
    etag: '"1"',
  },
];

export const DEMO_SPEAKER_LEVELS: Record<string, SpeakerLevel[]> = {
  gm_demo_arch_sync: [
    { speaker: 'Никита', rms: 0.38, speaking: true },
    { speaker: 'Мария', rms: 0.06, speaking: false },
    { speaker: 'Callega Коллега', rms: 0.02, speaking: false },
  ],
};

export const DEMO_VOICE_SNAPSHOTS: Record<string, MeetingVoiceSnapshot> = {
  gm_demo_arch_sync: {
    effective_voice: {
      config: createOnCallConfig(['Callega Коллега']),
      profile_revision: 1,
      voice_revision: 1,
      suspended: false,
    },
    stage: 'listening',
    reason: 'none',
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
    title: 'Архитектурное ревью: WebRTC-аватар и изоляция Bot Farm',
    participants: [
      {
        display_name: 'Никита',
        is_bot: false,
        audio_seconds: 194.5,
        utterance_count: 16,
        first_seen_at: twelveMinAgo,
        last_seen_at: nowIso,
      },
      {
        display_name: 'Мария',
        is_bot: false,
        audio_seconds: 158.2,
        utterance_count: 13,
        first_seen_at: twelveMinAgo,
        last_seen_at: fourMinAgo,
      },
      {
        display_name: 'Callega Коллега',
        is_bot: true,
        audio_seconds: 14.6,
        utterance_count: 2,
        first_seen_at: twelveMinAgo,
        last_seen_at: fourMinAgo,
      },
    ],
    utterance_count: 6,
    screen_count: 3,
    started_at: twelveMinAgo,
    ended_at: null,
    worker_pid: null,
    agent_attribution: null,
    camera_avatar_active: true,
  },
  {
    id: 'yt_demo_product_review',
    url: 'https://telemost.yandex.ru/j/4829104721',
    platform: 'yandex_telemost',
    bot_profile_id: 'bot_hermes_default',
    status: 'lobby',
    title: 'Синхронизация с мобильной командой',
    participants: [],
    utterance_count: 0,
    screen_count: 0,
    started_at: fourMinAgo,
    ended_at: null,
    worker_pid: null,
    agent_attribution: {
      agent_session_id: 'ags_demo_hermes_01',
      client_name: 'hermes-agent',
      transport: 'mcp_http',
    },
    camera_avatar_active: false,
  },
];

/**
 * Связанный пакет из 5 встреч одного продуктового цикла (без суффикса «(Demo Preview)» в названиях):
 * 1. Architecture Review (активный звонок)
 * 2. Sprint Planning
 * 3. Design Critique
 * 4. Discovery Call
 * 5. 1:1
 */
export const DEMO_MEETINGS_HISTORY: MeetingSession[] = [
  {
    id: 'gm_demo_arch_sync',
    url: 'https://meet.google.com/abc-defg-hij',
    platform: 'google_meet',
    bot_profile_id: 'bot_ce_colleague',
    status: 'in_call',
    title: 'Архитектурное ревью: WebRTC-аватар и изоляция Bot Farm',
    participants: DEMO_FARM_BOTS[0].participants,
    utterance_count: 6,
    screen_count: 3,
    started_at: twelveMinAgo,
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
    title: 'Планирование спринта: релиз Callega Desktop 2.0',
    participants: [
      {
        display_name: 'Алексей',
        is_bot: false,
        audio_seconds: 340.0,
        utterance_count: 24,
        first_seen_at: twoHoursAgo,
        last_seen_at: oneHourAgo,
      },
      {
        display_name: 'Никита',
        is_bot: false,
        audio_seconds: 275.0,
        utterance_count: 19,
        first_seen_at: twoHoursAgo,
        last_seen_at: oneHourAgo,
      },
      {
        display_name: 'Мария',
        is_bot: false,
        audio_seconds: 210.0,
        utterance_count: 15,
        first_seen_at: twoHoursAgo,
        last_seen_at: oneHourAgo,
      },
    ],
    utterance_count: 4,
    screen_count: 1,
    started_at: twoHoursAgo,
    ended_at: oneHourAgo,
    artifacts_dir: '',
    leave_reason: 'Встреча завершена пользователем',
    stt_backend: 'gigaam-v4',
    tts_backend: 'teratts-v2',
  },
  {
    id: 'gm_demo_design_critique',
    url: 'https://meet.google.com/kxz-pqrs-tuv',
    platform: 'google_meet',
    bot_profile_id: 'bot_hermes_default',
    status: 'ended',
    title: 'Дизайн-критика: холст живого конспекта и Dynamic Island',
    participants: [
      {
        display_name: 'Елена',
        is_bot: false,
        audio_seconds: 412.0,
        utterance_count: 28,
        first_seen_at: yesterdayStart,
        last_seen_at: yesterdayEnd,
      },
      {
        display_name: 'Никита',
        is_bot: false,
        audio_seconds: 198.0,
        utterance_count: 14,
        first_seen_at: yesterdayStart,
        last_seen_at: yesterdayEnd,
      },
    ],
    utterance_count: 4,
    screen_count: 1,
    started_at: yesterdayStart,
    ended_at: yesterdayEnd,
    artifacts_dir: '',
    leave_reason: 'Все участники покинули комнату',
    stt_backend: 'gigaam-v4',
    tts_backend: 'teratts-v2',
  },
  {
    id: 'gm_demo_discovery_call',
    url: 'https://meet.google.com/fin-tech-pilot',
    platform: 'google_meet',
    bot_profile_id: 'bot_hermes_default',
    status: 'ended',
    title: 'Discovery-звонок с ФинТех Плюс: пилот локального STT',
    participants: [
      {
        display_name: 'Дмитрий (ФинТех Плюс)',
        is_bot: false,
        audio_seconds: 490.0,
        utterance_count: 31,
        first_seen_at: twoDaysStart,
        last_seen_at: twoDaysEnd,
      },
      {
        display_name: 'Алексей',
        is_bot: false,
        audio_seconds: 265.0,
        utterance_count: 18,
        first_seen_at: twoDaysStart,
        last_seen_at: twoDaysEnd,
      },
    ],
    utterance_count: 4,
    screen_count: 1,
    started_at: twoDaysStart,
    ended_at: twoDaysEnd,
    artifacts_dir: '',
    leave_reason: 'Встреча завершена пользователем',
    stt_backend: 'gigaam-v4',
    tts_backend: 'teratts-v2',
  },
  {
    id: 'yt_demo_one_on_one',
    url: 'https://telemost.yandex.ru/j/7712049385',
    platform: 'yandex_telemost',
    bot_profile_id: 'bot_ce_colleague',
    status: 'ended',
    title: '1:1 Никита ↔ Мария: фокус недели и нагрузочные тесты',
    participants: [
      {
        display_name: 'Никита',
        is_bot: false,
        audio_seconds: 320.0,
        utterance_count: 21,
        first_seen_at: threeDaysStart,
        last_seen_at: threeDaysEnd,
      },
      {
        display_name: 'Мария',
        is_bot: false,
        audio_seconds: 305.0,
        utterance_count: 20,
        first_seen_at: threeDaysStart,
        last_seen_at: threeDaysEnd,
      },
    ],
    utterance_count: 4,
    screen_count: 0,
    started_at: threeDaysStart,
    ended_at: threeDaysEnd,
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
      text: 'Проверяем запуск фермы ботов: каждая команда управления должна адресоваться строго по явному meeting_id без выбора последней встречи.',
      start_ms: 12_000,
      end_ms: 18_400,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.97,
      created_at: twelveMinAgo,
    },
    {
      id: 102,
      seq: 2,
      meeting_id: 'gm_demo_arch_sync',
      speaker: 'Мария',
      text: 'Подтверждаю, встроенный профиль изолирован в папке конфига без доступа к файлам хоста и shell, а виртуальная камера 640 на 360 потребляет меньше трёх процентов ядра.',
      start_ms: 21_500,
      end_ms: 30_100,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.95,
      created_at: twelveMinAgo,
    },
    {
      id: 103,
      seq: 3,
      meeting_id: 'gm_demo_arch_sync',
      speaker: 'Callega Коллега',
      text: 'Зафиксировал два архитектурных решения: обязательный meeting_id для всех команд и fail-closed изоляция профиля с виртуальным видеопотоком 22 кадра в секунду.',
      start_ms: 31_200,
      end_ms: 37_600,
      is_bot: true,
      source: 'bot_dialogue',
      created_at: eightMinAgo,
    },
    {
      id: 104,
      seq: 4,
      meeting_id: 'gm_demo_arch_sync',
      speaker: 'Никита',
      text: 'Договорились: Мария подготовит чек-лист регресса Bot Farm до пятницы, а я сегодня соберу финальный инсталлер Tauri v2 с проверкой системного трея.',
      start_ms: 42_000,
      end_ms: 49_200,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.96,
      created_at: eightMinAgo,
    },
    {
      id: 105,
      seq: 5,
      meeting_id: 'gm_demo_arch_sync',
      speaker: 'Мария',
      text: 'На пятом слайде видно, что GigaAM v4 на Vulkan даёт 6,2 процента WER на русской речи и обгоняет облачный пайплайн по задержке.',
      start_ms: 58_000,
      end_ms: 65_400,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.96,
      created_at: fourMinAgo,
    },
    {
      id: 106,
      seq: 6,
      meeting_id: 'gm_demo_arch_sync',
      speaker: 'Никита',
      text: 'Оставляем GigaAM v4 моделью по умолчанию для офлайн-установки в один клик, а Whisper Large v3 Turbo рекомендуем для двуязычных звонков.',
      start_ms: 68_500,
      end_ms: 75_800,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.97,
      created_at: nowIso,
    },
  ],
  yt_demo_release_plan: [
    {
      id: 201,
      seq: 1,
      meeting_id: 'yt_demo_release_plan',
      speaker: 'Алексей',
      text: 'Цель спринта — выпустить Callega Desktop 2.0 с живым конспектом во время звонка, экспортом в один клик и локальным поиском по всем встречам.',
      start_ms: 14_000,
      end_ms: 22_300,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.96,
      created_at: twoHoursAgo,
    },
    {
      id: 202,
      seq: 2,
      meeting_id: 'yt_demo_release_plan',
      speaker: 'Никита',
      text: 'Нативный движок transcribe_cpp уже работает без Docker на Windows 11, поэтому первый запуск занимает меньше минуты после скачивания модели.',
      start_ms: 29_000,
      end_ms: 36_800,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.95,
      created_at: twoHoursAgo,
    },
    {
      id: 203,
      seq: 3,
      meeting_id: 'yt_demo_release_plan',
      speaker: 'Мария',
      text: 'Я закрою автоматические E2E-тесты для Google Meet и Яндекс Телемоста до четверга, включая проверку запрета самозахвата аватара в галерею слайдов.',
      start_ms: 45_500,
      end_ms: 53_900,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.95,
      created_at: twoHoursAgo,
    },
    {
      id: 204,
      seq: 4,
      meeting_id: 'yt_demo_release_plan',
      speaker: 'Алексей',
      text: 'Фиксируем заморозку кода в пятницу в 18:00 и готовим релиз-ноутс с демонстрацией экспорта отчётов в Notion, Telegram и автономный HTML.',
      start_ms: 64_000,
      end_ms: 72_100,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.97,
      created_at: oneHourAgo,
    },
  ],
  gm_demo_design_critique: [
    {
      id: 301,
      seq: 1,
      meeting_id: 'gm_demo_design_critique',
      speaker: 'Елена',
      text: 'В режиме разделённого экрана слева оставляем спокойный журнальный конспект с главами и таймкодами, а справа — синхронную ленту реплик.',
      start_ms: 18_000,
      end_ms: 26_400,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.96,
      created_at: yesterdayStart,
    },
    {
      id: 302,
      seq: 2,
      meeting_id: 'gm_demo_design_critique',
      speaker: 'Никита',
      text: 'Клик по таймкоду в решении или задаче должен плавно скроллить транскрипт к нужной реплике и подсвечивать её кольцом на полторы секунды.',
      start_ms: 33_500,
      end_ms: 41_200,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.95,
      created_at: yesterdayStart,
    },
    {
      id: 303,
      seq: 3,
      meeting_id: 'gm_demo_design_critique',
      speaker: 'Елена',
      text: 'Для светлой темы Light Paper повышаем контраст бейджей хоткеев и зелёного статуса LIVE минимум до 5.3 к 1 по стандарту WCAG AA.',
      start_ms: 52_000,
      end_ms: 60_500,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.96,
      created_at: yesterdayStart,
    },
    {
      id: 304,
      seq: 4,
      meeting_id: 'gm_demo_design_critique',
      speaker: 'Никита',
      text: 'В Dynamic Island при диктовке добавим явную кнопку остановки рядом с таймером и поднимем размер иконок в развёрнутой карточке до 34 пикселей.',
      start_ms: 71_000,
      end_ms: 79_300,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.95,
      created_at: yesterdayEnd,
    },
  ],
  gm_demo_discovery_call: [
    {
      id: 401,
      seq: 1,
      meeting_id: 'gm_demo_discovery_call',
      speaker: 'Дмитрий (ФинТех Плюс)',
      text: 'У нас строгий регламент информационной безопасности: аудиозаписи архитектурных комитетов и клиентских звонков не должны покидать корпоративный контур.',
      start_ms: 24_000,
      end_ms: 33_800,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.97,
      created_at: twoDaysStart,
    },
    {
      id: 402,
      seq: 2,
      meeting_id: 'gm_demo_discovery_call',
      speaker: 'Алексей',
      text: 'Callega решает это из коробки: GigaAM v4, синтез речи и база FTS5 работают полностью локально, а для сводок можно подключить ваш внутренний vLLM-сервер.',
      start_ms: 36_500,
      end_ms: 46_100,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.96,
      created_at: twoDaysStart,
    },
    {
      id: 403,
      seq: 3,
      meeting_id: 'gm_demo_discovery_call',
      speaker: 'Дмитрий (ФинТех Плюс)',
      text: 'Отлично, и нам критично, чтобы участники в Яндекс Телемосте видели понятный статус бота в плитке камеры, а не чёрный квадрат.',
      start_ms: 55_000,
      end_ms: 63_400,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.95,
      created_at: twoDaysStart,
    },
    {
      id: 404,
      seq: 4,
      meeting_id: 'gm_demo_discovery_call',
      speaker: 'Алексей',
      text: 'Подготовим пилотный дистрибутив для десяти рабочих станций вашей команды безопасности ко вторнику и пришлём регламент аудита MCP-токенов.',
      start_ms: 74_000,
      end_ms: 82_600,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.96,
      created_at: twoDaysEnd,
    },
  ],
  yt_demo_one_on_one: [
    {
      id: 501,
      seq: 1,
      meeting_id: 'yt_demo_one_on_one',
      speaker: 'Никита',
      text: 'Как ощущения по нагрузке в этом спринте? Хочу убедиться, что параллельная отладка WebRTC и десктопного UI не блокирует твои тесты.',
      start_ms: 15_000,
      end_ms: 23_200,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.96,
      created_at: threeDaysStart,
    },
    {
      id: 502,
      seq: 2,
      meeting_id: 'yt_demo_one_on_one',
      speaker: 'Мария',
      text: 'Темп комфортный, больше всего времени уходило на ручную проверку реконнектов WebSocket при перезапуске локальной службы.',
      start_ms: 25_400,
      end_ms: 33_000,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.95,
      created_at: threeDaysStart,
    },
    {
      id: 503,
      seq: 3,
      meeting_id: 'yt_demo_one_on_one',
      speaker: 'Никита',
      text: 'Я заберу защиту от гонок сокетов и дедупликацию ресинка на себя сегодня, чтобы ты сфокусировалась на нагрузочном прогоне из пяти параллельных комнат.',
      start_ms: 36_000,
      end_ms: 44_700,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.97,
      created_at: threeDaysStart,
    },
    {
      id: 504,
      seq: 4,
      meeting_id: 'yt_demo_one_on_one',
      speaker: 'Мария',
      text: 'Супер, тогда в среду покажу отчёт по памяти и задержке barge-in на часовом прогоне.',
      start_ms: 47_500,
      end_ms: 53_100,
      is_bot: false,
      source: 'webrtc_stt',
      stt_backend: 'gigaam-v4',
      confidence: 0.96,
      created_at: threeDaysEnd,
    },
  ],
};

export const DEMO_SCREENS: Record<string, ScreenFrame[]> = {
  gm_demo_arch_sync: [
    {
      frame_id: 'f_0001',
      dhash: '9f8a7b6c5d4e3f21',
      presenter: 'Мария',
      file_path: DEMO_SVG_ARCH_FLOW,
      width: 1280,
      height: 720,
      size_bytes: 148_320,
      digest_text:
        'Слайд 3 — Схема потоков аудио, Virtual Camera Avatar (640×360 @ 22 FPS) и строгая изоляция CE Sandbox',
      is_revisit: false,
      captured_at: twelveMinAgo,
    },
    {
      frame_id: 'f_0002',
      dhash: '4c2a119f88e0b312',
      presenter: 'Мария',
      file_path: DEMO_SVG_MODEL_BENCHMARK,
      width: 1280,
      height: 720,
      size_bytes: 162_400,
      digest_text:
        'Слайд 5 — Сравнение локальных моделей STT на русской речи: GigaAM v4 (6.2% WER, 42× RTF на Vulkan)',
      is_revisit: false,
      captured_at: fourMinAgo,
    },
    {
      frame_id: 'f_0003',
      dhash: '7e5d9021ac34f810',
      presenter: 'Никита',
      file_path: DEMO_SVG_DOCKER_TERMINAL,
      width: 1280,
      height: 720,
      size_bytes: 139_800,
      digest_text:
        'Терминал — Конфигурация локального AI-стека (GigaAM v4, TeraTTS v2, Qwen3) и журнал Agent Audit Trail',
      is_revisit: false,
      captured_at: nowIso,
    },
  ],
  yt_demo_release_plan: [
    {
      frame_id: 'f_0101',
      dhash: '7e5d9021ac34f810',
      presenter: 'Никита',
      file_path: DEMO_SVG_DOCKER_TERMINAL,
      width: 1280,
      height: 720,
      size_bytes: 139_800,
      digest_text:
        'Чек-лист готовности локальных служб распознавания и синтеза речи перед заморозкой релиза 2.0',
      is_revisit: false,
      captured_at: twoHoursAgo,
    },
  ],
  gm_demo_design_critique: [
    {
      frame_id: 'f_0201',
      dhash: '9f8a7b6c5d4e3f21',
      presenter: 'Елена',
      file_path: DEMO_SVG_ARCH_FLOW,
      width: 1280,
      height: 720,
      size_bytes: 148_320,
      digest_text:
        'Схема синхронизации живых статусов аватара между звонком, холстом конспекта и Dynamic Island',
      is_revisit: false,
      captured_at: yesterdayStart,
    },
  ],
  gm_demo_discovery_call: [
    {
      frame_id: 'f_0301',
      dhash: '4c2a119f88e0b312',
      presenter: 'Алексей',
      file_path: DEMO_SVG_MODEL_BENCHMARK,
      width: 1280,
      height: 720,
      size_bytes: 162_400,
      digest_text:
        'Бенчмарк точности и скорости локального распознавания GigaAM v4 в закрытом контуре без облака',
      is_revisit: false,
      captured_at: twoDaysStart,
    },
  ],
};

export const DEMO_SUMMARIES: Record<string, MeetingSummary> = {
  gm_demo_arch_sync: {
    meeting_id: 'gm_demo_arch_sync',
    executive_summary:
      'Команда утвердила архитектуру Bot Farm со строгой адресацией команд по явному meeting_id, проверила бюджет виртуальной камеры 640×360 @ 22 FPS (< 3% ядра CPU) в режиме CE Sandbox Strict и закрепила GigaAM v4 моделью по умолчанию для локальной установки в один клик.',
    key_topics: [
      'Строгая адресация команд Bot Farm по meeting_id',
      'Виртуальная камера 640×360 @ 22 FPS и изоляция CE Sandbox',
      'Выбор GigaAM v4 (Vulkan) основной локальной STT-моделью',
    ],
    completed_work: [
      'Проверен контракт явного meeting_id и аудит вызовов',
      'Подтверждена блокировка доступа встроенного профиля к файловой системе хоста и shell',
      'Проведён замер WER (6.2%) и задержки GigaAM v4 на Vulkan GPU',
    ],
    key_decisions: [
      'Все команды управления встречей (say, voice/stop, summary, leave) принимают только явный meeting_id.',
      'Встроенные профили работают строго в CE Sandbox без доступа к ФС хоста и shell.',
      'GigaAM v4 остаётся моделью по умолчанию для офлайн-установки, Whisper Large v3 Turbo рекомендуется для двуязычных звонков.',
    ],
    chapters: [
      {
        title: 'Контракт адресации Bot Farm по meeting_id',
        summary: 'Запрет неявного выбора «последней встречи» для исключения гонок между параллельными ботами.',
        start_ms: 12_000,
        source_utterance_id: 101,
      },
      {
        title: 'Изоляция CE Sandbox и бюджет виртуальной камеры',
        summary: 'Проверка fail-closed песочницы и нагрузки Canvas-видеопотока 640×360 @ 22 FPS.',
        start_ms: 21_500,
        source_utterance_id: 102,
      },
      {
        title: 'План регресса и сборка инсталлера Tauri v2',
        summary: 'Распределение задач по регресс-тестам и упаковке настольного приложения.',
        start_ms: 42_000,
        source_utterance_id: 104,
      },
      {
        title: 'Бенчмарк локальных STT-моделей на Vulkan',
        summary: 'Сравнение GigaAM v4 (6.2% WER) и Whisper Large v3 Turbo для русскоязычных и смешанных встреч.',
        start_ms: 58_000,
        source_utterance_id: 105,
      },
    ],
    decisions_detailed: [
      {
        text: 'Любая команда управления встречей требует явный meeting_id без фолбэка на последнюю активную сессию.',
        owner: 'Никита',
        source_utterance_id: 101,
      },
      {
        text: 'Встроенный голосовой профиль исполняется только в изолированной папке конфига с виртуальной камерой 640×360 @ 22 FPS.',
        owner: 'Мария',
        source_utterance_id: 102,
      },
      {
        text: 'Закрепить GigaAM v4 моделью по умолчанию для 1-клик установки, а Whisper Large v3 Turbo рекомендовать для RU+EN созвонов.',
        owner: 'Никита',
        source_utterance_id: 106,
      },
    ],
    notable_quotes: [
      {
        speaker: 'Мария',
        text: 'Встроенный профиль изолирован в папке конфига без доступа к файлам хоста и shell, а виртуальная камера 640 на 360 потребляет меньше трёх процентов ядра.',
        start_ms: 21_500,
        source_utterance_id: 102,
      },
      {
        speaker: 'Мария',
        text: 'На пятом слайде видно, что GigaAM v4 на Vulkan даёт 6,2 процента WER на русской речи и обгоняет облачный пайплайн по задержке.',
        start_ms: 58_000,
        source_utterance_id: 105,
      },
    ],
    action_plan: [
      {
        owner: 'Мария',
        task: 'Подготовить чек-лист регресс-тестирования Bot Farm и изоляции CE Sandbox',
        priority: 'high',
        due_hint: 'до пятницы',
        source_utterance_id: 104,
      },
      {
        owner: 'Никита',
        task: 'Собрать финальный инсталлер Tauri v2 и проверить работу системного трея',
        priority: 'high',
        due_hint: 'сегодня',
        source_utterance_id: 104,
      },
    ],
    open_questions: [
      'Нужно ли автоматически переключать виртуальную камеру в 11 FPS eco-режим после 5 минут тишины в лобби?',
    ],
    generated_at: nowIso,
    source: 'llm',
    model: 'qwen3-8b-instruct',
  },
  yt_demo_release_plan: {
    meeting_id: 'yt_demo_release_plan',
    executive_summary:
      'Сформирован план выпуска Callega Desktop 2.0: нативный локальный STT без обязательного Docker на Windows 11, сквозной FTS5-поиск по встречам, экспорт конспекта в 1 клик (Markdown, Notion, Telegram, HTML) и заморозка кода в пятницу в 18:00.',
    key_topics: [
      'Объём релиза Callega Desktop 2.0',
      'Быстрый старт transcribe_cpp на Windows 11 без Docker',
      'E2E-приёмка Meet / Телемост и заморозка кода',
    ],
    completed_work: [
      'Запущен нативный локальный движок распознавания речи с установкой менее чем за минуту',
    ],
    key_decisions: [
      'Поставлять нативный движок transcribe_cpp основным способом запуска на Windows 11.',
      'Назначить code freeze релиза 2.0 на пятницу в 18:00.',
    ],
    chapters: [
      {
        title: 'Цели релиза Callega Desktop 2.0',
        summary: 'Живой конспект по ходу звонка, 1-клик экспорт и поиск по истории встреч.',
        start_ms: 14_000,
        source_utterance_id: 201,
      },
      {
        title: 'Готовность нативного STT без Docker',
        summary: 'Сокращение холодного старта до одной минуты после загрузки модели.',
        start_ms: 29_000,
        source_utterance_id: 202,
      },
      {
        title: 'План E2E-тестов и заморозка кода',
        summary: 'Автотесты адаптеров звонков и финальный дедлайн пятницы 18:00.',
        start_ms: 45_500,
        source_utterance_id: 203,
      },
    ],
    decisions_detailed: [
      {
        text: 'Использовать нативный transcribe_cpp без требования установки Docker для первого запуска на ПК.',
        owner: 'Никита',
        source_utterance_id: 202,
      },
      {
        text: 'Зафиксировать заморозку кода в пятницу в 18:00 с обязательной демонстрацией экспорта в Notion, Telegram и HTML.',
        owner: 'Алексей',
        source_utterance_id: 204,
      },
    ],
    notable_quotes: [
      {
        speaker: 'Никита',
        text: 'Нативный движок transcribe_cpp уже работает без Docker на Windows 11, поэтому первый запуск занимает меньше минуты после скачивания модели.',
        start_ms: 29_000,
        source_utterance_id: 202,
      },
    ],
    action_plan: [
      {
        owner: 'Мария',
        task: 'Закрыть E2E-тесты Google Meet и Яндекс Телемоста с проверкой фильтра самозахвата слайдов',
        priority: 'high',
        due_hint: 'до четверга',
        source_utterance_id: 203,
      },
      {
        owner: 'Алексей',
        task: 'Подготовить релиз-ноутс с примерами экспорта в Notion, Telegram и HTML',
        priority: 'medium',
        due_hint: 'пятница, 18:00',
        source_utterance_id: 204,
      },
    ],
    open_questions: [],
    generated_at: oneHourAgo,
    source: 'llm',
    model: 'qwen3-8b-instruct',
  },
  gm_demo_design_critique: {
    meeting_id: 'gm_demo_design_critique',
    executive_summary:
      'Утверждён двухколоночный холст «Конспект + Эфир» с плавным переходом по кликабельным таймкодам к репликам транскрипта, повышен контраст светлой темы Light Paper до >= 5.3:1 (WCAG AA) и согласованы улучшения эргономики Dynamic Island.',
    key_topics: [
      'Split-режим «Конспект + Эфир» и навигация по таймкодам',
      'Контрастность светлой темы Light Paper по WCAG AA',
      'Кнопка стопа диктовки и тач-таргеты в Dynamic Island',
    ],
    completed_work: [
      'Согласована журнальная типографика AI-брифинга без лишних вложенных рамок',
    ],
    key_decisions: [
      'Использовать двухколоночный Split-вид (60% конспект / 40% транскрипт) на экранах >= 1024px.',
      'Повысить контраст клавишных бейджей и статуса LIVE в светлой теме минимум до 5.3:1.',
      'Добавить видимую кнопку остановки записи на капсулу диктовки Dynamic Island.',
    ],
    chapters: [
      {
        title: 'Двухколоночный холст и прыжок к реплике',
        summary: 'Связка глав, решений и задач с точной позицией в транскрипте и подсветкой 1.8 с.',
        start_ms: 18_000,
        source_utterance_id: 301,
      },
      {
        title: 'Аудит контрастности Light Paper (WCAG AA)',
        summary: 'Доработка палитры хоткеев, бейджа LIVE и полос спикеров.',
        start_ms: 52_000,
        source_utterance_id: 303,
      },
      {
        title: 'Эргономика Dynamic Island',
        summary: 'Увеличение кнопок действий до 34px и явная остановка диктовки мышью.',
        start_ms: 71_000,
        source_utterance_id: 304,
      },
    ],
    decisions_detailed: [
      {
        text: 'Сделать таймкоды в главах, решениях и задачах интерактивными ссылками с автопрокруткой и подсветкой исходной реплики.',
        owner: 'Никита',
        source_utterance_id: 302,
      },
      {
        text: 'Поднять контраст статуса LIVE и клавишных пилюль в теме Light Paper не ниже 5.3:1.',
        owner: 'Елена',
        source_utterance_id: 303,
      },
    ],
    notable_quotes: [
      {
        speaker: 'Елена',
        text: 'В режиме разделённого экрана слева оставляем спокойный журнальный конспект с главами и таймкодами, а справа — синхронную ленту реплик.',
        start_ms: 18_000,
        source_utterance_id: 301,
      },
    ],
    action_plan: [
      {
        owner: 'Елена',
        task: 'Обновить токены контраста светлой темы Light Paper и акценты спикеров',
        priority: 'high',
        due_hint: 'среда',
        source_utterance_id: 303,
      },
      {
        owner: 'Никита',
        task: 'Добавить кнопку остановки на капсулу диктовки и увеличить кнопки Dynamic Island до 34px',
        priority: 'medium',
        due_hint: 'четверг',
        source_utterance_id: 304,
      },
    ],
    open_questions: [],
    generated_at: yesterdayEnd,
    source: 'llm',
    model: 'qwen3-8b-instruct',
  },
  gm_demo_discovery_call: {
    meeting_id: 'gm_demo_discovery_call',
    executive_summary:
      'Команда ИБ «ФинТех Плюс» подтвердила запуск пилота Callega на 10 рабочих станциях благодаря 100% локальной обработке звука (GigaAM v4 + FTS5 без выхода в интернет), совместимости с внутренним vLLM и прозрачной индикации бота в Яндекс Телемосте.',
    key_topics: [
      'Требования ИБ к полностью контурной обработке аудио',
      'Интеграция с внутренним vLLM-кластером заказчика',
      'Параметры пилота на 10 рабочих станций в Яндекс Телемосте',
    ],
    completed_work: [
      'Подтверждено соответствие архитектуры Callega требованиям закрытого контура без облачных вызовов',
    ],
    key_decisions: [
      'Провести двухнедельный пилот на 10 рабочих местах команды безопасности «ФинТех Плюс».',
      'Подключить генерацию сводок к внутреннему OpenAI-совместимому vLLM заказчика.',
    ],
    chapters: [
      {
        title: 'Требования контурной безопасности ФинТех Плюс',
        summary: 'Запрет передачи аудио и транскриптов архитектурных комитетов во внешние облака.',
        start_ms: 24_000,
        source_utterance_id: 401,
      },
      {
        title: 'Локальный контур GigaAM v4 + внутренний vLLM',
        summary: 'Архитектура автономной работы STT, TTS, FTS5 и генерации сводок.',
        start_ms: 36_500,
        source_utterance_id: 402,
      },
      {
        title: 'Визуальное присутствие в Телемосте и старт пилота',
        summary: 'Живой тайл статуса камеры бота и поставка дистрибутива ко вторнику.',
        start_ms: 55_000,
        source_utterance_id: 403,
      },
    ],
    decisions_detailed: [
      {
        text: 'Развернуть пилотный пакет Callega на 10 станциях ИБ с подключением к внутреннему vLLM и включённым аватаром в Телемосте.',
        owner: 'Алексей',
        source_utterance_id: 404,
      },
    ],
    notable_quotes: [
      {
        speaker: 'Дмитрий (ФинТех Плюс)',
        text: 'У нас строгий регламент информационной безопасности: аудиозаписи архитектурных комитетов и клиентских звонков не должны покидать корпоративный контур.',
        start_ms: 24_000,
        source_utterance_id: 401,
      },
    ],
    action_plan: [
      {
        owner: 'Алексей',
        task: 'Собрать офлайн-дистрибутив пилота на 10 рабочих мест и направить регламент аудита MCP-токенов',
        priority: 'critical',
        due_hint: 'ко вторнику',
        source_utterance_id: 404,
      },
    ],
    open_questions: [
      'Потребуется ли централизованный MSI-пакет для тихой раскатки через групповые политики после пилота?',
    ],
    generated_at: twoDaysEnd,
    source: 'llm',
    model: 'qwen3-8b-instruct',
  },
  yt_demo_one_on_one: {
    meeting_id: 'yt_demo_one_on_one',
    executive_summary:
      'Синхронизировали нагрузку на неделю: Никита закрывает гонки WebSocket-реконнекта и дедупликацию синхронизации состояния, освобождая Марии время для часового нагрузочного прогона из 5 параллельных комнат.',
    key_topics: [
      'Баланс нагрузки в спринте и устранение ручной рутины в QA',
      'Стабилизация WebSocket-реконнектов при перезапуске службы',
      'Часовой стресс-тест на 5 параллельных встречах',
    ],
    completed_work: [
      'Локализована причина лишних ресинков при переподключении сокета событий',
    ],
    key_decisions: [
      'Никита забирает фикс гонок WebSocket и дедупликацию REST-синка.',
      'Мария фокусируется на автоматическом часовом нагрузочном тесте 5 параллельных ботов.',
    ],
    chapters: [
      {
        title: 'Оценка темпа спринта и узких мест тестирования',
        summary: 'Разбор затрат времени на ручную проверку обрывов связи.',
        start_ms: 15_000,
        source_utterance_id: 501,
      },
      {
        title: 'Перераспределение задач по WS и нагрузочному стенду',
        summary: 'Изоляция фиксов сокета и подготовка отчёта по памяти и barge-in к среде.',
        start_ms: 36_000,
        source_utterance_id: 503,
      },
    ],
    decisions_detailed: [
      {
        text: 'Закрыть гонки старых обработчиков WebSocket и коалесцировать параллельные вызовы syncFromDaemon до старта нагрузочного прогона.',
        owner: 'Никита',
        source_utterance_id: 503,
      },
    ],
    notable_quotes: [
      {
        speaker: 'Никита',
        text: 'Я заберу защиту от гонок сокетов и дедупликацию ресинка на себя сегодня, чтобы ты сфокусировалась на нагрузочном прогоне из пяти параллельных комнат.',
        start_ms: 36_000,
        source_utterance_id: 503,
      },
    ],
    action_plan: [
      {
        owner: 'Никита',
        task: 'Устранить гонки WebSocket reconnectNow и дублирующие стартовые запросы синхронизации',
        priority: 'high',
        due_hint: 'сегодня',
        source_utterance_id: 503,
      },
      {
        owner: 'Мария',
        task: 'Провести часовой прогон 5 параллельных встреч и подготовить отчёт по памяти и задержке barge-in',
        priority: 'medium',
        due_hint: 'в среду',
        source_utterance_id: 504,
      },
    ],
    open_questions: [],
    generated_at: threeDaysEnd,
    source: 'llm',
    model: 'qwen3-8b-instruct',
  },
};

export const DEMO_DIALOGUE_STATES: Record<string, DialogueState> = {
  gm_demo_arch_sync: 'listening',
  yt_demo_product_review: 'idle',
  yt_demo_release_plan: 'idle',
  gm_demo_design_critique: 'idle',
  gm_demo_discovery_call: 'idle',
  yt_demo_one_on_one: 'idle',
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
    detail: 'GigaAM v4 · Нативный движок (Демо)',
    checked_at: nowIso,
  },
  {
    service_id: 'stt-postprocess',
    kind: 'stt',
    state: 'ready',
    endpoint: 'http://127.0.0.1:8767',
    detail: 'Пунктуация и словарь терминов (Демо)',
    checked_at: nowIso,
  },
  {
    service_id: 'tts-teratts',
    kind: 'tts',
    state: 'ready',
    endpoint: 'http://127.0.0.1:8774',
    detail: 'TeraTTS v2 · Голос ru_m5 (Демо)',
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
    created_at: twelveMinAgo,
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
    created_at: eightMinAgo,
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
