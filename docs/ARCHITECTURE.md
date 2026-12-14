# MeetBot — Системная архитектура и спецификация Universal MCP Server

> **Версия спецификации:** 1.1.0 (утверждённый стек: Rust-гибрид — Tauri v2 + Rust Daemon/MCP + Python WebRTC Worker)  
> **Целевая платформа v1:** Windows 11 (кроссплатформенное ядро `win32` / `darwin` / `linux`)  
> **Базовая кодовая база:** `D:/projects/hermes-meeting-plugins` (`google-meet v0.6.0`, `yandex-telemost v0.5.0`)  
> **Проверенный toolchain на хосте:** `rustup 1.29.3`, `rustc 1.100.1`, `cargo 1.100.1`, VS BuildTools 2022 (MSVC + Windows SDK), `WebView2 158.0.4370.61`, `node v26.14.0`, `pnpm 12.15.0`, `python3 3.14.9`, `uv 0.13.5`

---

## 1. Цели и архитектурные принципы

**MeetBot** объединяет существующие плагины Hermes (`google-meet` и `yandex-telemost`) в модульный Open-Source продукт с тремя точками входа на общем ядре:
1. **Universal MCP Server** (`stdio` + Streamable HTTP/SSE) — подключение к любым AI-агентам (Hermes Agent, Claude Desktop, Cursor, Windsurf и др.) с полной атрибуцией и аудитом действий.
2. **Windows Desktop App** — локальный командный центр (1-клик настройка STT/TTS/Auth, live-транскрипт по спикерам, галерея слайдов шаринга, лента активности агентов, трей).
3. **Hermes Plugins (обратная совместимость)** — тонкая обёртка, сохраняющая все текущие тулы (`meet_*`, `telemost_*`) и CLI (`hermes meet`, `hermes telemost`).

### Неизменяемые WebRTC-инварианты (унаследованы из проверенного ядра)
- **Driverless аудио-мост**: никакой установки VB-Cable / BlackHole / PulseAudio. Приём — через pre-navigation хуки `RTCPeerConnection` + `HTMLMediaElement.srcObject` + скрытый NetEq pull sink (`<audio data-internal-sink="1">`); отдача голоса — через 48 кГц WebAudio виртуальный микрофон (`state.micBus` в `getUserMedia`) с подменой метаданных `enumerateDevices()`.
- **Headless WebAudio Clock Rule**: при фоновом запуске на Windows обязателен `--disable-audio-output`, иначе `AudioContext.currentTime` замирает на `0`.
- **Защита от GC и утечек треков**: все WebAudio-узлы удерживаются в корневом `window`-состоянии до `track.onended`; `sendonly`-трансиверы SFU-паблишера исключаются из захвата; `window.__flushAllTracks()` вызывается по всем `page.frames` при чтении транскрипта и перед выходом.
- **Zero Memory & Context Bloat для шаринга экрана**: `0 FPS` в простое → `160x90` Luma-Diff → debounce ~900 мс → 64-bit `dHash` (окно 30 уникальных кадров) → WebP ring-buffer (`max 1920px`, `quality=80`, `max 120` файлов) → Two-Tier Context (Tier 1: текст ~40–80 токенов; Tier 2: картинка/кроп по запросу).
- **GigaAM-v4 multipart-правило**: при `model` вида `gigaam*` на `:8765/v1/audio/transcriptions` поле `language` в multipart **не передаётся**.
- **Explicit-by-design**: бот заходит только по явно переданному URL из allowlist (`meet.google.com`, `telemost.yandex.ru`, `telemost.360.yandex.ru`), без сканирования календарей и автодозвона.

---

## 2. Монорепо-структура и стратегия миграции

### 2.1. Целевое дерево монорепозитория

```text
hermes-meeting-plugins/
├── Cargo.toml                         # Cargo workspace (Rust: daemon, mcp, protocol, desktop/src-tauri)
├── pyproject.toml                     # uv workspace (Python WebRTC worker: packages/core, plugins/hermes)
├── pnpm-workspace.yaml                # pnpm workspace (apps/desktop React/Vite/Tailwind UI)
├── PRODUCT_SPEC.md
├── HANDOFF_MEETBOT_APP.md
├── docs/
│   ├── ARCHITECTURE.md                # Этот документ
│   ├── MARKET_RESEARCH.md             # Анализ рынка и конкурентов
│   ├── ui-prototype.html              # Интерактивный прототип (Monochrome Graphite)
│   └── brand/                         # Утверждённый бренд и визуальный стандарт apps/desktop
│       ├── logo-reference.jpg         # Исходный референс логотипа
│       ├── logo.svg                   # Векторный знак MeetBot (viewBox 0 0 432 254)
│       ├── app-icon.svg               # Иконка приложения 512x512 (графит + grain + знак)
│       └── DESIGN_SYSTEM.md           # Токены, палитра, grain, squircle-геометрия
├── crates/                            # Rust Cargo workspace (нативный бинарь: daemon + MCP + protocol)
│   ├── meetbot-protocol/              # Общие serde DTOs, EventBus envelopes, JSONL IPC контракт с Python worker
│   │   ├── Cargo.toml
│   │   └── src/lib.rs
│   ├── meetbot-daemon/                # Локальный супервизор, REST/WS API, SQLite WAL/FTS5, MCP HTTP
│   │   ├── Cargo.toml
│   │   └── src/
│   │       ├── main.rs                # tokio + axum сервер (127.0.0.1:47821, встроенный /mcp)
│   │       ├── supervisor.rs          # Multi-session BotSupervisor (спавн Python WebRTC worker + JSONL IPC)
│   │       ├── event_bus.rs           # Типизированный tokio::sync::broadcast EventBus + ring-buffer replay
│   │       ├── db/
│   │       │   ├── schema.sql         # SQLite DDL + FTS5
│   │       │   └── store.rs           # rusqlite (bundled SQLite WAL + FTS5) repository
│   │       ├── services/
│   │       │   ├── health.rs          # 1-клик preflight/healthcheck + Docker/local/cloud STT & TTS
│   │       │   └── auth_manager.rs    # Оркестрация Google CDP auth & Yandex Passport auth через worker
│   │       ├── security/
│   │       │   └── tokens.rs          # OsRng Bearer-токены (SHA-256), Origin/Host middleware
│   │       └── api/
│   │           ├── routes_meetings.rs # REST API встреч
│   │           ├── routes_services.rs # REST API сервисов и auth
│   │           ├── routes_agents.rs   # REST API аудита и токенов
│   │           ├── mcp_http.rs        # Streamable HTTP / SSE MCP endpoint (/mcp)
│   │           └── ws.rs              # WebSocket /ws/v1/events и /ws/v1/meetings/{id}/live
│   └── meetbot-mcp/                   # Быстрый нативный MCP-бинарь (meetbot-mcp.exe, старт ~10–15 мс)
│       ├── Cargo.toml
│       └── src/
│           ├── main.rs                # JSON-RPC 2.0 MCP сервер (stdio + Streamable HTTP/SSE)
│           ├── daemon_client.rs       # reqwest HTTP/WS клиент к daemon + auto-spawn meetbot-daemon.exe
│           ├── attribution.rs         # Извлечение clientInfo / Bearer / headers / parent PID
│           ├── tools.rs               # 9 MCP-тулов (meetbot_*)
│           ├── resources.rs           # meeting://{id}/transcript, screens, summary
│           └── prompts.rs             # meeting_minutes, meeting_qa, voice_assistant_brief
├── packages/
│   └── core/                          # Тонкий Python Playwright WebRTC Worker sidecar: meetbot-core
│       ├── pyproject.toml
│       └── src/meetbot_core/
│           ├── __init__.py
│           ├── models.py              # Pydantic/dataclass модели (MeetingConfig, Utterance, ScreenFrame, BotStatus)
│           ├── browser.py             # Поиск Chrome/Chromium, флаги запуска, multi-frame утилиты
│           ├── webrtc/
│           │   ├── base_injector.py   # Общий JS-шаблон (micBus 48kHz, NetEq sink, 16kHz VAD, GC-root)
│           │   └── loopback.py        # Утилиты для E2E WebRTC loopback-стенда
│           ├── audio/
│           │   ├── wav_archive.py     # ParticipantAudioArchive, pcm_to_wav_bytes, sanitize_speaker_filename
│           │   ├── stt_client.py      # GigaAM-v4 (без language!), Whisper, stt-postprocess (:8767)
│           │   ├── tts_client.py      # TeraTTS v2 (:8774 + /warmup), Silero (:8771), Qwen3-TTS (:8766)
│           │   └── transcript.py      # TranscriptStore (transcript.txt, transcript.md, segments.jsonl)
│           ├── screen/
│           │   └── capture.py         # Event-driven JS Luma-Diff + Python dHash + WebP ring-buffer + Tier-1
│           ├── dialogue/
│           │   ├── engine.py          # Streaming LLM -> sentence chunking -> TTS prefetch -> barge-in
│           │   ├── echo_guard.py      # is_echo_of_spoken, compute_coalesce_delay, standby/wake
│           │   └── tts_normalize.py   # normalize_for_tts_ru (строго только в TTS-ветке!)
│           ├── adapters/
│           │   ├── base.py            # PlatformAdapter (Protocol/ABC) + AdapterRegistry
│           │   ├── google_meet.py     # GoogleMeetAdapter (CDP auth, Join here too, captions fallback)
│           │   ├── yandex_telemost.py # YandexTelemostAdapter (/private-join iframe, Goloom CSRC+VAD)
│           │   ├── zoom_web.py        # Задел (Phase 2+)
│           │   ├── teams_web.py       # Задел (Phase 2+)
│           │   └── jitsi.py           # Задел (Phase 2+)
│           └── runner.py              # Единый BotSessionRunner (JSONL stdin/stdout IPC с Rust daemon)
├── apps/
│   └── desktop/                       # Tauri v2 (Rust + WebView2 158) + React 19 + Vite + Tailwind v4 + TS
│       ├── package.json
│       ├── src-tauri/                 # Rust-оболочка Tauri v2 (~15 МБ, системный WebView2)
│       │   ├── Cargo.toml
│       │   ├── tauri.conf.json        # NSIS/MSI bundle, tray, externalBin (meetbot-daemon / meetbot-mcp)
│       │   └── src/
│       │       ├── main.rs            # Инициализация окна, Windows 11 Mica/Acrylic (window-vibrancy)
│       │       ├── tray.rs            # Нативный системный трей и контекстное меню
│       │       ├── daemon_sidecar.rs  # Жизненный цикл meetbot-daemon.exe (attach/spawn/health/shutdown)
│       │       └── commands.rs        # Тонкие Tauri commands (open_folder, autostart, copy_mcp_config)
│       └── src/                       # React UI (Live Workspace, History & Agent Audit, Settings Drawer)
├── plugins/
│   └── hermes/                        # Тонкие обёртки обратной совместимости
│       ├── google-meet/               # Делегирует в Rust daemon (fallback -> meetbot-core)
│       └── yandex-telemost/           # Делегирует в Rust daemon (fallback -> meetbot-core)
├── google-meet/                       # Legacy-директория (сохраняется на время миграции -> shim)
└── yandex-telemost/                   # Legacy-директория (сохраняется на время миграции -> shim)
```

### 2.2. Декомпозиция существующего кода: что идёт в `packages/core`, а что остаётся в адаптерах

Анализ кодовой базы `google-meet/` и `yandex-telemost/` показывает ~80% структурного дублирования:

| Модуль в текущих плагинах | Объём (GM / YT) | Куда переносится | Что именно выносится / остаётся |
|---|---:|---|---|
| `stt_pipeline.py` | 993 / ~1000 LOC | **`packages/core/audio/`** (98% общее) | `ParticipantAudioArchive` (поканальные crash-safe WAV), `pcm_to_wav_bytes`, `_http_post_keepalive`, GigaAM-v4 (`:8765`, без поля `language`), `stt-postprocess` (`:8767`), TeraTTS v2 (`:8774/tts` + `/warmup`), Silero (`:8771`), Qwen3-TTS (`:8766`), `TranscriptStore`. |
| `dialogue_engine.py` | 891 / ~900 LOC | **`packages/core/dialogue/`** (99% общее) | `DialogueEngine`, `compute_coalesce_delay`, `is_echo_of_spoken`, `check_voice_standby_command`, `normalize_for_tts_ru` (только в TTS-ветке), потоковый LLM + разбивка на предложения + prefetch + barge-in (~1 мс). В адаптере передаётся только имя платформы в системный промпт по умолчанию. |
| `screen_capture.py` | 558 / 546 LOC | **`packages/core/screen/`** (97% общее) | `build_screen_capture_js` (`0 FPS` idle → `160x90` Luma-Diff → `900ms` debounce), 64-bit `dHash` (окно 30 кадров), WebP ring-buffer (`max 120`, `quality=80`), Tier-1 текстовый дайджест. Адаптер передаёт только доп. CSS-селектор имени докладчика (например, `[class*="TextName"]` для Телемоста). |
| `webrtc_injector.py` | 1327 / 1584 LOC | **Ядро + плагин-хуки** (~70% общее / ~30% адаптер) | **В `core`**: `visibilityState`/`webdriver`, 48 кГц `state.micBus` (`getUserMedia` + `enumerateDevices`), перехват `RTCPeerConnection` и `srcObject` с фильтром `sendonly`, скрытый NetEq `<audio data-internal-sink="1">`, 16 кГц RMS VAD + 288–300 мс pre-roll + V8 GC-root + `__flushAllTracks`.<br>**В `GoogleMeetAdapter`**: парсинг тайлов `[data-participant-id]`/`[data-self-name]`, DOM-субтитры `MutationObserver`, фильтр UI-лейблов Meet и Material-лигатур.<br>**В `YandexTelemostAdapter`**: перехват `wss://goloom.strm.yandex.net/join` (`hello`, `updateDescription`, `upsertDescription`, `removeDescription`, `slotsConfig.slots[].vad`), динамическая привязка `CSRC -> speakerName` на пуле `audio_AA`/`audio_AB` без sticky track/mid-кэша (критично для 4+ спикеров), `getDeviceForTrack` label-matching. |
| `meet_bot.py` / `telemost_bot.py` | ~2500 / ~2000 LOC | **Runner в `core` + FSM в адаптерах** | **В `core/runner.py`**: главный цикл drain аудио/экранов, очередь `say`, управление `DialogueEngine`, запись `status.json` / отправка событий в `EventBus`, таймер `duration`, graceful flush & leave.<br>**В `GoogleMeetAdapter`**: системный Chrome + offscreen (`--window-position=-32000,-32000` + `--disable-audio-output`, без `--enable-automation`), `?hl=en`, `Continue as guest`, защита от `Switch here` (`Other ways to join -> Join here too`), `others_seen` grace-таймер, нативный Chrome CDP auth.<br>**В `YandexTelemostAdapter`**: обход портального `Войти`, клик `Продолжить в браузере`, работа внутри child iframe `/private-join/<id>`, исключение wrapper-кнопки `Завершить звонок`, `data-testid` селекторы входа/микрофона/выхода. |
| `process_manager.py` | 683 / 599 LOC | **`crates/meetbot-daemon/src/supervisor.rs`** | Заменяет односессионный `.active.json` на мультисессионный Rust-супервизор (`tokio::process`) с PID-фингерпринтингом, JSONL IPC к Python WebRTC worker и EventBus. |
| `tools.py` & `cli.py` | 789 / 520 LOC | **`crates/meetbot-mcp/` + `plugins/hermes/`** | Нативные Rust MCP-тулы `meetbot_*` (`stdio` ~10–15 мс + HTTP); legacy `meet_*` / `telemost_*` в `plugins/hermes/`. |

### 2.3. Интерфейс `PlatformAdapter` (`packages/core/adapters/base.py`)

```python
from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

PlatformId = Literal["google_meet", "yandex_telemost", "zoom_web", "teams_web", "jitsi"]

@dataclass(frozen=True)
class AdapterCapabilities:
    per_speaker_audio: bool = True
    driverless_mic: bool = True
    screen_share_capture: bool = True
    dom_captions_fallback: bool = False
    supports_saved_auth: bool = True
    requires_system_chrome: bool = False  # True для Google Meet

class PlatformAdapter(ABC):
    platform_id: PlatformId
    capabilities: AdapterCapabilities

    @abstractmethod
    def matches_url(self, url: str) -> bool: ...

    @abstractmethod
    def normalize_url(self, url: str) -> str: ...

    @abstractmethod
    def extract_meeting_code(self, url: str) -> str: ...

    @abstractmethod
    def browser_launch_options(self, *, headed: bool, auth_profile_dir: Path | None) -> dict[str, Any]: ...

    @abstractmethod
    def build_platform_webrtc_js(self, bot_guest_name: str) -> str:
        """Возвращает платформенный модуль атрибуции/сигналинга, подключаемый к core WebRTC init-script."""

    @abstractmethod
    def screen_presenter_selectors(self) -> list[str]: ...

    @abstractmethod
    async def pre_join_and_admit(self, page: Any, *, guest_name: str, use_saved_auth: bool) -> dict[str, Any]: ...

    @abstractmethod
    async def resolve_call_frame(self, page: Any) -> Any:
        """Возвращает целевой Frame звонка (main_frame для Meet, /private-join/ iframe для Telemost)."""

    @abstractmethod
    async def probe_call_state(self, page: Any) -> dict[str, Any]:
        """inCall, lobbyWaiting, participantsCount, micMuted, callEnded, errorReason."""

    @abstractmethod
    async def set_mic_muted(self, page: Any, muted: bool) -> bool: ...

    @abstractmethod
    async def leave_call(self, page: Any) -> None: ...

    @abstractmethod
    async def run_interactive_auth(self, profile_dir: Path, storage_state_path: Path) -> dict[str, Any]: ...
```

### 2.4. Стратегия миграции без поломки Hermes-плагинов (Strangler Fig)

1. **Шаг 1 (Выделение `packages/core`)**: переносим `audio/`, `screen/`, `dialogue/`, `webrtc/base_injector.py` и адаптеры в `packages/core` с сохранением 100% текущих unit- и loopback-тестов (78 + 22 тестов зелёные).
2. **Шаг 2 (Подъём `crates/meetbot-daemon` + `crates/meetbot-mcp`)**: реализуем нативный Rust-супервизор (`tokio` + `axum` + `rusqlite` WAL/FTS5) и быстрый Universal MCP-сервер (`stdio` ~10–15 мс + Streamable HTTP/SSE) поверх тонкого Python WebRTC worker (`packages/core`). Хранилище артефактов унифицируется в `%LOCALAPPDATA%/MeetBot/meetings/<meeting_id>/` с возможностью чтения legacy-директорий `%LOCALAPPDATA%/hermes/workspace/{meetings,telemost}/`.
3. **Шаг 3 (Тонкие обёртки `plugins/hermes`)**: `google-meet/` и `yandex-telemost/` переводятся на тонкий клиент: если локальный `meetbot-daemon` запущен на `127.0.0.1:47821`, тулы `meet_*` / `telemost_*` проксируют вызов в daemon (с атрибуцией `agent_name="hermes-plugin"`, `session_id`), благодаря чему звонки из Hermes сразу видны в Desktop UI и Agent Audit Trail. Если daemon не запущен — прозрачный fallback на прямой запуск `meetbot-core`.
4. **Шаг 4 (Desktop App + нативный MCP в Hermes)**: пользователь может одной кнопкой в Desktop UI подключить универсальный MCP `meetbot_*` в Hermes, Claude Desktop, Cursor и Windsurf, не теряя обратной совместимости со старыми плагинами.

---

## 3. `crates/meetbot-daemon` — Rust-супервизор, REST API, WebSocket и EventBus

`meetbot-daemon` — единый нативный локальный бэкенд на **Rust** (`tokio` + `axum` + `rusqlite` bundled WAL/FTS5 + `reqwest` с `no_proxy()` для localhost), слушающий строго `127.0.0.1:47821` (порт настраивается через `MEETBOT_DAEMON_PORT`).

### 3.1. Компоненты daemon
- **`BotSupervisor` (`supervisor.rs`)**: поддерживает **несколько одновременных встреч** (в отличие от старого `.active.json` с 1 встречей). Каждый созвон запускается в изолированном тонком **Python Playwright WebRTC worker** (`meetbot-core runner`, sidecar) через `tokio::process::Command` с контролем PID + времени старта, двусторонним JSONL stdin/stdout IPC и сохранением совместимых файловых артефактов (`transcript.txt`, `transcript.md`, `segments.jsonl`, `participants/*.wav`, `screens/f_XXXX.webp`).
- **`EventBus` (`event_bus.rs`)**: типизированный in-process pub/sub на `tokio::sync::broadcast` с кольцевым буфером (`VecDeque`, последние 200 событий на встречу) для мгновенной догрузки при переподключении UI/WS.
- **`ServiceOrchestrator` (1-клик healthcheck & управление STT/TTS)**:
  - Автоматически опрашивает локальные Docker/HTTP сервисы (минуя системный прокси, как в текущем `_http_post_keepalive`):
    - STT: `GigaAM-v4` (`http://127.0.0.1:8765/v1/models`), `stt-postprocess` (`http://127.0.0.1:8767/health`), fallback: `faster-whisper` / OpenAI Whisper API / Meet DOM captions.
    - TTS: `TeraTTS v2` (`http://127.0.0.1:8774/health` + автопрогрев `POST /warmup`, голос `ru_m5` 24 кГц), `Silero TTS` (`http://127.0.0.1:8771/health`), `Qwen3-TTS` (`http://127.0.0.1:8766/health`), fallback: cloud/edge TTS.
  - Через Docker CLI (`docker ps` / `docker start`) позволяет из UI поднять остановленный контейнер в 1 клик и автоматически выгружать/ставить на паузу тяжёлые модели после N минут простоя (опционально).
- **`AuthManager`**: запускает интерактивные auth-потоки по кнопке из UI или CLI:
  - **Google Meet**: нативный `chrome.exe --remote-debugging-port=<ephemeral> --user-data-dir=<isolated_profile>` (без `--enable-automation`) → подключение по CDP → сохранение `storage_state.json` + постоянный профиль.
  - **Yandex Telemost**: Playwright headed `https://passport.yandex.ru/` → сохранение `storage_state.json`.

### 3.2. REST API контракт (`/api/v1`)

| Метод и путь | Назначение | Ключевые поля запроса / ответа |
|---|---|---|
| `GET /api/v1/health` | Liveness daemon + версия + uptime | `{status: "ok", version, pid, activeMeetings, wsClients}` |
| `GET /api/v1/services/probe` | Полный preflight (Playwright, Chrome, STT, TTS, Docker, Auth) | `{browser: {...}, stt: [...], tts: [...], auth: {google_meet, yandex_telemost}}` |
| `POST /api/v1/services/{id}/action` | `start` / `stop` / `warmup` локального или Docker-сервиса | `{action: "warmup"|"start"|"stop"}` → `{ok, latencyMs, state}` |
| `POST /api/v1/auth/{platform}/start` | Запуск окна авторизации Google / Yandex | `{ok, flowId, status: "waiting_user_login"}` |
| `GET /api/v1/auth/{platform}/status` | Статус сохранённой сессии (без секретов/кук!) | `{saved: bool, updatedAt, profilePath}` |
| `DELETE /api/v1/auth/{platform}` | Сброс сохранённой сессии и очистка профиля | `{ok: true}` |
| `POST /api/v1/meetings` | Присоединиться к встрече (auto-detect платформы по URL) | `{url, mode, guestName, duration, language, useSavedAuth, saveParticipantWavs, autoReply, dialoguePrompt, headed}` → `{meetingId, platform, status}` |
| `GET /api/v1/meetings` | Список встреч (активные + история + FTS-поиск) | Query: `status`, `platform`, `q`, `limit`, `offset` |
| `GET /api/v1/meetings/{id}` | Детальный статус встречи + телеметрия латентности | `{meetingId, platform, state, inCall, lobbyWaiting, participants, activeTracks, utterancesCount, screensCount, dialogue, latency}` |
| `GET /api/v1/meetings/{id}/transcript` | Чтение транскрипта (с опциональным `flush=true`) | Query: `format=dialogue|markdown|segments`, `last`, `since_seq`, `speaker`, `flush` |
| `GET /api/v1/meetings/{id}/screens` | Список слайдов шаринга (+ `capture_now=true`) | Query: `last`, `unique_only`, `capture_now` |
| `GET /api/v1/meetings/{id}/screens/{frame_id}` | Отдача WebP-файла слайда для UI / MCP | `Content-Type: image/webp` |
| `POST /api/v1/meetings/{id}/say` | Произнести реплику через WebAudio `micBus` | `{text, voice, waitFinish}` → `{ok, utteranceId, durationMs}` |
| `PATCH /api/v1/meetings/{id}/dialogue` | Вкл/выкл/обновление голосового диалога на лету | `{enabled, systemPrompt, voice, model, standby}` |
| `POST /api/v1/meetings/{id}/leave` | Flush треков, выход из звонка, финализация WAV/MD | `{reason}` → `{ok, finalizedAt, artifacts}` |
| `GET /api/v1/agents/sessions` | Активные и прошлые сессии AI-агентов | Query: `active_only`, `limit` |
| `GET /api/v1/agents/events` | Лента аудита действий агентов | Query: `meeting_id`, `agent_session_id`, `event_type`, `limit` |
| `POST /api/v1/tokens` / `DELETE /api/v1/tokens/{id}` | Создание / отзыв MCP Bearer-токенов | `{label, scopes: ["read","join","speak"]}` → `{tokenId, plaintextOnce}` |

### 3.3. WebSocket протокол (`/ws/v1/events` и `/ws/v1/meetings/{id}/live`)

Все сообщения — JSON-конверт единого формата:

```json
{
  "v": 1,
  "event": "transcript.utterance",
  "ts": "2026-12-11T17:25:14.312Z",
  "meetingId": "gm_abc-defg-hij_20261211_1720",
  "seq": 42,
  "payload": {
    "id": 1042,
    "speaker": "Никита",
    "text": "Давайте посмотрим на архитектуру шлюза.",
    "startMs": 312400,
    "endMs": 315100,
    "isBot": false,
    "sttBackend": "gigaam-v4",
    "source": "webrtc_stt"
  }
}
```

**Типы серверных событий (`event`)**:
- `meeting.status` — смена состояния (`joining` → `lobby` → `in_call` → `leaving` → `ended` / `error`), счётчики, список участников.
- `transcript.utterance` — новая распознанная реплика спикера или реплика бота.
- `audio.levels` — RMS-уровни активных спикеров и бота (`{levels: [{speaker, rms, speaking}]}`), троттлинг 10–15 Гц (не пишется в SQLite).
- `screen.frame` — новый уникальный слайд (`isRevisit: false`) или возврат к существующему (`isRevisit: true`, `frameId`, `presenter`, `digest`, `thumbUrl`).
- `dialogue.state` — состояние Phase 2 диалога (`idle` | `listening` | `thinking` | `speaking` | `barge_in` | `standby`) + метрики `speechEndToFirstAudioMs`, `bargeInStopLatencyMs`.
- `agent.event` — живое событие аудита (какой агент вызвал какой MCP-тул/ресурс).
- `service.health` — обновление статуса STT/TTS/Docker/Auth.

**Клиентские команды (UI → daemon)**: `{"cmd": "subscribe", "meetingIds": ["*"], "includeAudioLevels": true}`, `{"cmd": "ping"}`.

---

## 4. `crates/meetbot-mcp` — Нативный Universal MCP-сервер (Rust)

Реализует спецификацию **Model Context Protocol** на нативном **Rust** (`tokio` + `serde_json` + `axum`) с двумя транспортами:
1. **`stdio`** (`meetbot-mcp.exe --transport stdio`): запускается напрямую клиентами (Claude Desktop, Cursor, Windsurf, Hermes) со временем холодного старта **~10–15 мс** (без старта Python-интерпретатора). При запуске проверяет `http://127.0.0.1:47821/api/v1/health` и при необходимости **автоматически поднимает `meetbot-daemon.exe`** в фоне.
2. **Streamable HTTP / SSE** (`http://127.0.0.1:47822/mcp` или встроенный роут в daemon `/mcp`): для долгоживущих и параллельных подключений нескольких агентов одновременно, с авторизацией по `Authorization: Bearer <token>`.

### 4.1. Спецификация 9 MCP-тулов

Все тулы возвращают структурированный JSON в `content[0].text` (+ опционально `ImageContent` в `meetbot_screens` при `include_base64=true`). Если `meeting_id` не передан, сервер резолвит единственную (или последнюю) активную встречу.

| Инструмент | Входные параметры (JSON Schema) | Возвращаемый контракт / поведение |
|---|---|---|
| **`meetbot_join`** | `url` *(req, string)*, `mode` *(`transcribe`\|`realtime`, def `transcribe`)*, `guest_name` *(def `MeetBot`)*, `duration` *(string, e.g. `45m`)*, `language` *(def `ru`)*, `use_saved_auth` *(bool, def `false`)*, `save_participant_wavs` *(bool, def `true`)*, `auto_reply` *(bool)*, `dialogue_prompt` *(string)*, `headed` *(bool, def `false`)* | Автоопределяет платформу по URL (`google_meet` / `yandex_telemost`), запускает бота, возвращает `{ok, meeting_id, platform, status, artifacts_dir}`. |
| **`meetbot_status`** | `meeting_id` *(opt, string)* | Возвращает `{ok, meeting_id, platform, alive, in_call, lobby_waiting, participants, active_tracks, transcript_lines, screens_count, stt_backend, tts_backend, dialogue_state, latency}`. |
| **`meetbot_transcript`** | `meeting_id` *(opt)*, `last` *(opt, int >= 1)*, `since_seq` *(opt, int)*, `format` *(`dialogue`\|`markdown`\|`segments`, def `dialogue`)*, `speaker` *(opt, string)*, `flush` *(bool, def `true`)* | При `flush=true` вызывает `__flushAllTracks()` во всех `page.frames`, ждёт завершения STT и возвращает `{ok, meeting_id, total_lines, next_seq, content/segments}`. |
| **`meetbot_screens`** | `meeting_id` *(opt)*, `last` *(opt, int >= 1)*, `unique_only` *(bool, def `true`)*, `capture_now` *(bool, def `false`)*, `include_base64` *(bool, def `false`)* | Возвращает список ключевых кадров `{frame_id, ts, presenter, digest, file_path, dhash, is_revisit}`. При `include_base64=true` прикладывает последний кадр как MCP `ImageContent` (`image/webp`) для Tier-2 инспекции. |
| **`meetbot_say`** | `text` *(req, string)*, `meeting_id` *(opt)*, `voice` *(opt, e.g. `ru_m5`, `ru_f1`)*, `wait_finish` *(bool, def `false`)* | Синтезирует речь (TeraTTS v2 → Silero fallback), параллельно включает микрофон, проигрывает в 48 кГц WebAudio `micBus`, выключает микрофон. Возвращает `{ok, utterance_id, voice_used, duration_ms}`. |
| **`meetbot_dialogue`** | `enabled` *(req, bool)*, `meeting_id` *(opt)*, `system_prompt` *(opt)*, `voice` *(opt)*, `model` *(opt)*, `standby` *(opt, bool)* | На лету включает/выключает Phase 2 голосовой диалог (STT → streaming LLM → TeraTTS v2 + barge-in) без переподключения. |
| **`meetbot_leave`** | `meeting_id` *(opt)*, `reason` *(opt, string)* | Делает финальный flush треков, выходит из звонка, закрывает WAV-заголовки, генерирует финальные `transcript.md` и `summary`. |
| **`meetbot_list_meetings`** | `status` *(`active`\|`ended`\|`all`, def `all`)*, `platform` *(opt)*, `search` *(opt, FTS5-запрос)*, `limit` *(def `20`, max `100`)*, `offset` *(def `0`)* | Возвращает список активных и прошлых встреч с метаданными, списком участников, количеством реплик и слайдов. |
| **`meetbot_agent_log`** | `meeting_id` *(opt)*, `agent_name` *(opt)*, `event_type` *(opt)*, `limit` *(def `50`, max `200`)* | Возвращает аудит-ленту: какие AI-агенты подключались к встрече, какие тулы/ресурсы вызывали, что говорили вслух и с каким результатом. |

### 4.2. MCP Resources & Resource Templates

| URI-шаблон | MIME-тип | Содержимое |
|---|---|---|
| `meeting://active` | `application/json` | Список текущих активных встреч с `meeting_id`, платформой и кратким статусом. |
| `meeting://{id}/transcript` | `text/markdown` | Полный спикер-атрибутированный транскрипт встречи (с метками времени и встроенными Tier-1 ссылками на слайды). |
| `meeting://{id}/screens` | `application/json` | Индекс всех уникальных слайдов шаринга (`frame_id`, `ts`, `presenter`, `digest`, `uri`). |
| `meeting://{id}/screens/{frame_id}` | `image/webp` | Бинарный WebP-кадр для Tier-2 визуального анализа. |
| `meeting://{id}/summary` | `text/markdown` | Автосводка встречи: участники, длительность, ключевые слайды, статистика речи, аудит участвовавших агентов. |

### 4.3. MCP Prompts

| Имя промпта | Аргументы | Назначение |
|---|---|---|
| `meeting_minutes` | `meeting_id`, `language` (def `ru`) | Формирует структурированный протокол встречи: саммари, принятые решения, список задач (owner + deadline) со ссылками на реплики и слайды. |
| `meeting_qa` | `meeting_id`, `question` | Отвечает на вопрос по конкретной встрече, подтягивая `meeting://{id}/transcript` и `meeting://{id}/screens`. |
| `voice_assistant_brief` | `topic`, `persona`, `rules` | Генерирует оптимальный краткий `system_prompt` для устной речи в `meetbot_dialogue` (без markdown/списков, 1–2 предложения). |

### 4.4. Готовые сниппеты подключения MCP-клиентов

#### Hermes Agent (`~/.hermes/config.yaml` или `C:/Users/<user>/AppData/Local/hermes/config.yaml`)
```yaml
mcp_servers:
  meetbot:
    command: "C:/Users/<user>/AppData/Local/MeetBot/bin/meetbot-mcp.exe"
    args: ["--transport", "stdio"]
    env:
      MEETBOT_AGENT_NAME: "hermes-agent"
      MEETBOT_TOKEN: "${MEETBOT_TOKEN}"
```

#### Claude Desktop (`%APPDATA%/Claude/claude_desktop_config.json`)
```json
{
  "mcpServers": {
    "meetbot": {
      "command": "C:\\Users\\<user>\\AppData\\Local\\MeetBot\\bin\\meetbot-mcp.exe",
      "args": ["--transport", "stdio"],
      "env": {
        "MEETBOT_AGENT_NAME": "claude-desktop"
      }
    }
  }
}
```

#### Cursor (`.cursor/mcp.json` или глобальный `~/.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "meetbot": {
      "url": "http://127.0.0.1:47822/mcp",
      "headers": {
        "Authorization": "Bearer mb_live_xxxxxxxx",
        "X-MeetBot-Agent-Name": "cursor"
      }
    }
  }
}
```

#### Windsurf (`~/.codeium/windsurf/mcp_config.json`)
```json
{
  "mcpServers": {
    "meetbot": {
      "serverUrl": "http://127.0.0.1:47822/mcp",
      "headers": {
        "Authorization": "Bearer mb_live_xxxxxxxx",
        "X-MeetBot-Agent-Name": "windsurf"
      }
    }
  }
}
```

---

## 5. Agent Audit Trail и схема SQLite

Хранилище: `%LOCALAPPDATA%/MeetBot/meetbot.db` (SQLite 3 в режиме `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;`).

### 5.1. Идентификация и атрибуция вызывающего агента

Каждый вызов в `meetbot-daemon` (через MCP `stdio`, MCP HTTP, Desktop UI или Hermes-плагин) проходит через `AttributionMiddleware` с приоритетной цепочкой:
1. **MCP Handshake `clientInfo`**: `params.clientInfo.name` и `params.clientInfo.version` из JSON-RPC `initialize` (например, `claude-ai / 0.9.1`, `cursor-vscode / 1.2.0`, `hermes-agent / 0.25.0`).
2. **Bearer Token Profile**: `Authorization: Bearer mb_live_...` → сопоставление по SHA-256 хешу с таблицей `api_tokens` (даёт доверенное имя `token_label` и `scopes`).
3. **Явные метаданные**: HTTP-заголовки `X-MeetBot-Agent-Name`, `X-MeetBot-Session-Id` или env-переменные для `stdio` (`MEETBOT_AGENT_NAME`, `MEETBOT_SESSION_ID`, `HERMES_SESSION_ID`).
4. **Fallback для `stdio`**: имя родительского процесса (`sysinfo` / Win32 `CreateToolhelp32Snapshot`), если клиент не прислал `clientInfo`.

На основе `(client_name, transport, external_session_id, token_id)` создаётся/переиспользуется запись `agent_sessions.id`.

### 5.2. Что логируется в `agent_events`
- Все вызовы тулов (`tool_call`), чтение ресурсов (`resource_read`), вызовы промптов (`prompt_get`), отправка речи (`bot_speak`), изменение режима диалога (`dialogue_toggle`), создание артефактов (`artifact_created`).
- Фиксируются: `agent_session_id`, `meeting_id`, `event_type`, `action_name`, `args_summary_json` (очищенный от секретов и обрезанный до 2 КБ), `result_status` (`ok` / `error` / `denied`), `latency_ms`, `created_at`.
- **Не логируются**: Bearer-токены, cookie/`storage_state`, сырые base64-картинки, ключи из `.env`/`config.yaml`.

### 5.3. Схема базы данных SQLite (DDL)

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meetings (
    id                TEXT PRIMARY KEY,           -- e.g. gm_abc-defg-hij_20261211_1720
    platform          TEXT NOT NULL,              -- google_meet | yandex_telemost | zoom_web | ...
    url               TEXT NOT NULL,
    title             TEXT DEFAULT '',
    mode              TEXT NOT NULL DEFAULT 'transcribe', -- transcribe | realtime
    status            TEXT NOT NULL,              -- joining | lobby | in_call | leaving | ended | error
    guest_name        TEXT NOT NULL,
    used_saved_auth   INTEGER NOT NULL DEFAULT 0,
    artifacts_dir     TEXT NOT NULL,
    stt_backend       TEXT DEFAULT '',
    tts_backend       TEXT DEFAULT '',
    started_at        TEXT NOT NULL,              -- ISO-8601 UTC
    ended_at          TEXT,
    leave_reason      TEXT,
    summary_md        TEXT,
    created_by_agent_session_id TEXT REFERENCES agent_sessions(id)
);
CREATE INDEX IF NOT EXISTS idx_meetings_status_started ON meetings(status, started_at DESC);

CREATE TABLE IF NOT EXISTS participants (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    meeting_id        TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    display_name      TEXT NOT NULL,
    platform_peer_id  TEXT,
    is_bot            INTEGER NOT NULL DEFAULT 0,
    wav_path          TEXT,
    audio_seconds     REAL NOT NULL DEFAULT 0.0,
    utterance_count   INTEGER NOT NULL DEFAULT 0,
    first_seen_at     TEXT NOT NULL,
    last_seen_at      TEXT NOT NULL,
    UNIQUE(meeting_id, display_name)
);

CREATE TABLE IF NOT EXISTS utterances (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    meeting_id        TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    seq               INTEGER NOT NULL,
    participant_id    INTEGER REFERENCES participants(id) ON DELETE SET NULL,
    speaker_name      TEXT NOT NULL,
    text              TEXT NOT NULL,
    start_ms          INTEGER NOT NULL,
    end_ms            INTEGER NOT NULL,
    is_bot            INTEGER NOT NULL DEFAULT 0,
    source            TEXT NOT NULL DEFAULT 'webrtc_stt', -- webrtc_stt | dom_caption | bot_say | bot_dialogue
    stt_backend       TEXT,
    confidence        REAL,
    agent_session_id  TEXT REFERENCES agent_sessions(id), -- кто инициировал реплику бота
    created_at        TEXT NOT NULL,
    UNIQUE(meeting_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_utterances_meeting_seq ON utterances(meeting_id, seq);

-- Полнотекстовый поиск по всем транскриптам (RU + EN)
CREATE VIRTUAL TABLE IF NOT EXISTS utterances_fts USING fts5(
    text,
    speaker_name,
    content='utterances',
    content_rowid='id',
    tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS screens (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    meeting_id        TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    frame_id          TEXT NOT NULL,              -- f_0001
    dhash             TEXT NOT NULL,              -- 16-hex 64-bit perceptual hash
    presenter         TEXT NOT NULL DEFAULT 'Screen Share',
    file_path         TEXT NOT NULL,
    width             INTEGER NOT NULL,
    height            INTEGER NOT NULL,
    size_bytes        INTEGER NOT NULL,
    digest_text       TEXT DEFAULT '',            -- Tier-1 текстовая сводка
    is_revisit        INTEGER NOT NULL DEFAULT 0,
    revisit_of_frame  TEXT,
    captured_at       TEXT NOT NULL,
    UNIQUE(meeting_id, frame_id, captured_at)
);
CREATE INDEX IF NOT EXISTS idx_screens_meeting_ts ON screens(meeting_id, captured_at);

CREATE TABLE IF NOT EXISTS api_tokens (
    id                TEXT PRIMARY KEY,
    label             TEXT NOT NULL UNIQUE,       -- e.g. cursor-local, windsurf
    token_hash        TEXT NOT NULL UNIQUE,       -- SHA-256 hex
    scopes_json       TEXT NOT NULL,              -- ["read","join","speak"]
    created_at        TEXT NOT NULL,
    last_used_at      TEXT,
    revoked_at        TEXT
);

CREATE TABLE IF NOT EXISTS agent_sessions (
    id                TEXT PRIMARY KEY,           -- ags_<uuid4>
    client_name       TEXT NOT NULL,              -- hermes-agent | claude-desktop | cursor | desktop-ui
    client_version    TEXT DEFAULT '',
    transport         TEXT NOT NULL,              -- mcp_stdio | mcp_http | rest_ui | hermes_plugin
    external_session  TEXT,                       -- HERMES_SESSION_ID / X-MeetBot-Session-Id
    token_id          TEXT REFERENCES api_tokens(id),
    connected_at      TEXT NOT NULL,
    last_seen_at      TEXT NOT NULL,
    disconnected_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_sessions_last_seen ON agent_sessions(last_seen_at DESC);

CREATE TABLE IF NOT EXISTS agent_events (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_session_id  TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
    meeting_id        TEXT REFERENCES meetings(id) ON DELETE SET NULL,
    event_type        TEXT NOT NULL,              -- tool_call | resource_read | prompt_get | bot_speak | dialogue_toggle | auth_flow
    action_name       TEXT NOT NULL,              -- e.g. meetbot_join, meeting://.../transcript
    args_summary_json TEXT NOT NULL DEFAULT '{}', -- санитизированные аргументы
    result_status     TEXT NOT NULL,              -- ok | error | denied
    error_message     TEXT,
    latency_ms        INTEGER,
    created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_events_meeting ON agent_events(meeting_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_events_session ON agent_events(agent_session_id, created_at DESC);
```

---

## 6. `apps/desktop` — Windows Desktop App

> **Визуальный стандарт (зафиксирован):** `docs/brand/DESIGN_SYSTEM.md` + `docs/brand/logo.svg` + `docs/brand/app-icon.svg`. Монохромная графитово-белая база (`#111214` / `#FFFFFF`), деликатная film-grain текстура, squircle/metaball-геометрия, цвет только для функциональных статусов. Эталонный прототип: `docs/ui-prototype.html`.

### 6.1. Утверждённый стек: Вариант 1 («Rust-гибрид», без Electron)

На целевом Windows 11 хосте развёрнут и проверен полный Rust/Tauri toolchain: `rustup 1.29.3`, `rustc 1.100.1`, `cargo 1.100.1`, `Visual Studio BuildTools 2022` (MSVC `VCTools` + Windows SDK), `WebView2 158.0.4370.61`, `node v26.14.0`, `pnpm 12.15.0`, `python3 3.14.9`, `uv 0.13.5`.

| Слой | Утверждённый стек | Почему именно так |
|---|---|---|
| **Desktop Shell** | **Tauri v2 (Rust + системный WebView2 158)** + **React 19 + Vite + Tailwind CSS v4 + TS** | Дистрибутив ~15 МБ вместо ~120 МБ Electron, ~45 МБ RAM в простое, нативный Windows 11 Mica/Acrylic (`window-vibrancy`), нативный трей и автозапуск. |
| **Core Daemon & MCP** | **Rust (`tokio` + `axum` HTTP/WS + `rusqlite` WAL/FTS5 + нативный MCP `stdio`/HTTP)** | Один быстрый нативный бинарь, холодный старт MCP `stdio` за ~10–15 мс, низкий overhead на EventBus, SQLite Audit Trail и preflight/healthcheck. |
| **WebRTC Worker (sidecar)** | **Тонкий Python Playwright-воркер (`packages/core`)** из `google-meet v0.6.0` и `yandex-telemost v0.5.0` | Сохраняем 100 зелёных тестов (78 + 22), driverless WebAudio `micBus`, Goloom CSRC+VAD, Luma-Diff+dHash screen-share и `dialogue_engine` без рискованного переписывания DOM/iframe с нуля. |

**Архитектурный принцип развязки:** React UI общается с бизнес-логикой строго по HTTP/WS (`127.0.0.1:47821`), а через Tauri `invoke` вызывает только тонкие системные команды (трей, открытие папок, автозапуск, копирование конфигов).

### 6.2. Системный трей, автозапуск daemon и IPC/WS протокол
- **Daemon Sidecar Supervisor (`apps/desktop/src-tauri/src/daemon_sidecar.rs`)**:
  1. При старте приложения проверяет `GET http://127.0.0.1:47821/api/v1/health`. Если `meetbot-daemon.exe` уже запущен (например, через `meetbot-mcp.exe --transport stdio`), переиспользует его (режим attach).
  2. Иначе спавнит нативный `meetbot-daemon.exe` (в dev: `cargo run -p meetbot-daemon`; в prod: Tauri `externalBin`), ждёт `/health` до 5 с, при падении перезапускает с exponential backoff (до 3 попыток).
  3. При закрытии окна приложение **сворачивается в системный трей**, чтобы активные созвоны и MCP-сервер продолжали работать; полный выход (`Quit`) корректно завершает дочерний daemon, если нет активных звонков (иначе спрашивает подтверждение).
- **Системный трей (`src-tauri/src/tray.rs`)**: нативный Tauri `TrayIconBuilder` с динамической иконкой (графит = idle, зелёный = in_call, пульсирующий белый = voice dialogue), контекстное меню: *Открыть MeetBot*, *Выйти из звонка*, *Скопировать MCP-конфиг*, *Запускать с Windows*, *Выход*.
- **Tauri Commands (`src-tauri/src/commands.rs`)**: минимальный набор безопасных команд (`open_external`, `reveal_in_explorer`, `get_daemon_info`, `set_autostart`, `apply_window_material`). Весь стриминг данных — напрямую по `ws://127.0.0.1:47821/ws/v1/events`.
- **Упаковка для Windows (`tauri.conf.json`)**:
  - Нативные артефакты **NSIS Installer** (`MeetBot-Setup-x.y.z.exe`, ~15 МБ shell + нативные Rust-бинари `meetbot-daemon.exe` и `meetbot-mcp.exe`) и **Portable** сборка.
  - **Без раздувания браузером**: не вшиваем 200 МБ Chromium в установщик — Python WebRTC worker автоматически находит системный Google Chrome (`C:/Program Files/Google/Chrome/Application/chrome.exe`) или Edge/Playwright Chromium, а 1-клик мастер при необходимости докачивает Chromium через `playwright install chromium`.

---

## 7. Схемы потоков данных

### 7.1. Поток 1: Join → WebRTC Tap → STT → EventBus → WS/UI & MCP

```mermaid
flowchart LR
    Client[AI Agent MCP / Desktop UI / Hermes CLI] -->|POST /api/v1/meetings| Daemon[meetbot-daemon<br/>Rust axum + Supervisor]
    Daemon -->|spawn + JSONL IPC| Runner[meetbot-core Worker<br/>Python Playwright + Adapter]
    Runner -->|add_init_script| Browser[Chrome / Chromium<br/>Meet or Telemost iframe]

    subgraph In-Browser WebRTC Tap
        Browser -->|RTCPeerConnection + srcObject<br/>skip sendonly| PullSink[Hidden NetEq &lt;audio&gt; Sink<br/>data-internal-sink=1]
        PullSink --> VAD[16 kHz WebAudio RMS VAD<br/>288ms pre-roll + CSRC/DOM attribution]
    end

    VAD -->|base64 s16le PCM| STT[GigaAM-v4 :8765<br/>NO language field!]
    VAD -->|raw PCM| WAV[ParticipantAudioArchive<br/>participants/&lt;Speaker&gt;.wav]
    STT -->|raw text| Post[stt-postprocess :8767<br/>Silero TE v2 punctuation]
    Post -->|Utterance| Bus((EventBus))

    Bus --> DB[(SQLite WAL + FTS5)]
    Bus -->|WS /ws/v1/events| UI[Desktop App<br/>Live Transcript & Waveforms]
    Bus -->|MCP transcript / resources| MCP[Universal MCP Server]
```

### 7.2. Поток 2: Screen-Share Luma-Diff → dHash → Two-Tier Visual Context

```mermaid
flowchart TD
    Idle[Нет шаринга экрана<br/>0 FPS / 0% CPU / 0 МБ] -->|Обнаружен presentation &lt;video&gt;| Sample[Таймер 1.0–1.5 с<br/>Рендер в 160x90 canvas]
    Sample --> Luma{Luma-Diff >= 3.5?}
    Luma -->|Нет: статичный слайд/курсор| Drop1[Отбросить в RAM браузера]
    Luma -->|Да: движение| Debounce[Debounce стабилизации ~900 мс<br/>max_wait 3500 мс]
    Debounce --> FullCap[Захват кадра max 1920px<br/>передача в Python]
    FullCap --> DHash{64-bit dHash<br/>есть в окне 30 кадров?}
    DHash -->|Да: возврат на слайд| Reuse[Записать revisit-событие<br/>ссылка на существующий frame_id]
    DHash -->|Нет: новый слайд| Ring[WebP quality=80<br/>ring-buffer max 120 файлов]
    Ring --> Tier1[Tier 1 Live Context:<br/>текстовая метка ~40–80 токенов<br/>в поток транскрипта и WS]
    Ring -.->|По запросу агента / UI| Tier2[Tier 2 On-Demand:<br/>meeting://id/screens/frame_id<br/>или vision_analyze + region crop]
```

### 7.3. Поток 3 (Phase 2): Realtime Voice Dialogue + Barge-in

```mermaid
sequenceDiagram
    participant User as Собеседник (WebRTC)
    participant Tap as WebRTC VAD & Barge-in
    participant STT as GigaAM-v4 (:8765)
    participant Dlg as DialogueEngine (Core)
    participant LLM as Streaming LLM
    participant TTS as TeraTTS v2 (:8774, ru_m5)
    participant Mic as WebAudio micBus (48kHz)

    Note over TTS: Прогрет при старте через POST /warmup
    User->>Tap: Речь собеседника
    Tap->>STT: 16kHz PCM сегмент (680ms pause)
    STT-->>Dlg: Текст реплики
    Dlg->>Dlg: Echo Guard + Standby/Wake + Smart Coalesce (0.28s / 0.75s)
    Dlg->>LLM: Потоковый запрос (без markdown, 1-2 предл.)
    par Параллельный запуск
        LLM-->>Dlg: Предложение 1 (streaming)
        Dlg->>Dlg: normalize_for_tts_ru() [только для TTS!]
        Dlg->>TTS: POST /tts (sentence 1)
    and
        Dlg->>Mic: UI Unmute + проверка sendonly RTCRtpSender
    end
    TTS-->>Mic: 24kHz WAV -> AudioBufferSourceNode -> micBus
    Mic-->>User: Голос бота в звонке (prefetch предложения 2)

    rect rgb(80, 25, 25)
        Note over User,Mic: Мгновенный Barge-in (~1 мс)
        User->>Tap: Перебивание (RMS > threshold & != echo)
        Tap->>Mic: Немедленный stop() всех AudioBufferSourceNode
        Tap->>Dlg: Cancel LLM stream & TTS prefetch queue
    end
```

---

## 8. Безопасность и приватность

1. **Строгий localhost-биндинг**: `meetbot-daemon` (`:47821`) и MCP HTTP (`:47822`) слушают **исключительно `127.0.0.1`**. Биндинг на `0.0.0.0` запрещён по умолчанию и требует явного флага с предупреждением.
2. **Защита от DNS Rebinding и CSRF на localhost**: HTTP/WS/MCP эндпоинты валидируют заголовки `Host` (`127.0.0.1`, `localhost`) и `Origin` (только `null`, `tauri://localhost`, `http://tauri.localhost`, `http://localhost:*`, `http://127.0.0.1:*`).
3. **Токены MCP и принцип минимальных привилегий**:
   - Токены генерируются через Rust CSPRNG (`rand::rngs::OsRng`, 32 байта base64url) с префиксом `mb_live_`, хранятся в SQLite только в виде `SHA-256` хеша; открытый текст показывается пользователю один раз при создании в UI.
   - Поддерживаются скоупы: `read` (статус/транскрипт/слайды/аудит), `join` (подключение/выход), `speak` (`meetbot_say` / `meetbot_dialogue`), `admin` (сервисы/auth/токены). По умолчанию для новых внешних MCP-клиентов можно выдать `read+join` без права голоса (`speak`).
4. **Изоляция Chrome-профилей и `storage_state.json`**:
   - Хранятся в `%LOCALAPPDATA%/MeetBot/auth/{google,yandex}/` с правами NTFS только для текущего пользователя (исключены из git, никогда не отдаются через MCP Resources и REST API).
   - В `GET /api/v1/auth/...` возвращается только факт наличия файла и дата обновления, без кук и токенов.
5. **Отсутствие утечек секретов**:
   - `meetbot-daemon` и `meetbot-core` **никогда** не логируют содержимое `config.yaml`, `.env`, API-ключей LLM и HTTP-заголовков `Authorization`.
   - Белый список переменных окружения при спавне дочерних процессов (паттерн `_PASSTHROUGH_ENV_KEYS` из `yandex-telemost/process_manager.py`).
   - Жёсткий URL allowlist в `AdapterRegistry.resolve(url)` — произвольные сайты и внутренние корпоративные адреса отклоняются до запуска браузера.

---

## 9. План поэтапной реализации и тестовая стратегия

### 9.1. Дорожная карта: Phase 1 (MVP) vs Phase 2 (Voice Assistant)

| Направление | **Phase 1 — MVP (публичный релиз v1.0)** | **Phase 2 — Realtime Voice Assistant (v1.2+)** |
|---|---|---|
| **`packages/core`** | Выделение общего `audio/`, `screen/`, `webrtc/base_injector.py`, `GoogleMeetAdapter`, `YandexTelemostAdapter`, `BotSessionRunner`. Поканальные WAV + GigaAM-v4 + `stt-postprocess` + Luma-Diff/dHash WebP. | Стабилизация `DialogueEngine` в core: пресеты голосов, live-переключение промптов/standby, улучшенный акустический эхоподавитель, адаптеры `ZoomWebAdapter` / `JitsiAdapter`. |
| **`crates/meetbot-daemon`** | Rust (`tokio` + `axum` + `rusqlite` WAL/FTS5): WS EventBus, мультисессионный `BotSupervisor` (JSONL IPC к Python worker), 1-клик preflight/healthcheck STT/TTS/Docker, Google CDP & Yandex Auth. | Потоковый контроль `dialogue.state`, живые метрики латентности (`speechEndToFirstAudioMs`, `bargeInStopLatencyMs`), авто-выгрузка Docker STT/TTS по простою. |
| **`crates/meetbot-mcp`** | Нативный Rust Universal MCP (`stdio` ~10–15 мс + Streamable HTTP/SSE): все 9 тулов (для `say`/`dialogue` базовый проброс), 5 Resources, 3 Prompts, Agent Audit Trail + сниппеты Hermes/Claude/Cursor/Windsurf. | MCP Subscriptions (`resources/subscribe` на live-транскрипт и новые слайды), тонкие скоупы прав голоса, интеграция voice-пресетов. |
| **`apps/desktop`** | Tauri v2 (Rust + WebView2 158) + React 19/Vite/Tailwind v4: минималистичный Live Workspace, History & Agent Audit + FTS-поиск, скрытый Settings Drawer (1-клик вход, MCP Hub, расширенные настройки под спойлером), Windows 11 Mica/Acrylic, трей, NSIS/Portable `.exe` (~15 МБ). | Визуальная панель голосового ассистента: переключатель «Тихий / Голос», индикатор barge-in, быстрые реплики `Say`, выбор голоса TeraTTS/Silero/Qwen3, live-редактор персоны. |
| **`plugins/hermes`** | Тонкие обёртки `google-meet` и `yandex-telemost` поверх Rust daemon с fallback на `packages/core`; 100% обратная совместимость. | Рекомендуемый переход на нативный `meetbot-mcp.exe` с сохранением legacy-алиасов. |

### 9.2. Четырёхуровневая тестовая стратегия

1. **Unit-тесты (`cargo test` + `pytest` + `vitest`)**:
   - `packages/core` (`pytest`): перенос и расширение существующих 78 (Google Meet) + 22 (Yandex Telemost) тестов — `ParticipantAudioArchive`, GigaAM-v4 multipart (assert отсутствие `language`), `dHash` дедупликация и ring-buffer ротация, `normalize_for_tts_ru`, `is_echo_of_spoken`, Goloom CSRC+VAD state machine, URL allowlist.
   - `crates/meetbot-daemon` & `crates/meetbot-protocol` (`cargo test`): SQLite CRUD + FTS5 поиск, `EventBus` pub/sub + replay, `AttributionMiddleware`, проверка `Origin`/`Host`, Bearer-скоупы и JSONL IPC парсер.
   - `apps/desktop` (`vitest`): состояние сторов, WS-реконнект и форматирование таймлайнов.
2. **MCP Contract-тесты (`cargo test` + `pytest` MCP client)**:
   - Автоматический прогон JSON-RPC поверх обоих транспортов (`stdio` нативного `meetbot-mcp.exe` и Streamable HTTP `/mcp`): `initialize` (`clientInfo`) → `tools/list` (валидация 9 схем) → `tools/call` (mock daemon) → `resources/read` (`meeting://{id}/transcript`, `screens`, `summary`) → `prompts/get`.
   - Обязательная проверка, что каждый вызов оставил корректную запись в `agent_sessions` и `agent_events` без утечки токена.
3. **WebRTC Loopback E2E-стенд (`pytest` + Playwright + системный Chrome)**:
   - Локальная HTML-страница с двумя синтезированными голосовыми фикстурами (мужской/женский голос через локальный TTS), передаваемыми через loopback-пару `senderPc <-> receiverPc` (удерживается на `window.__testPeers` от V8 GC).
   - Синтетические canvas-слайды (смена слайда + возврат к первому) для сквозной проверки Luma-Diff → debounce → `dHash` → WebP.
   - Обратный тест исходящего `micBus`: проверка тишины в простое (отсутствие 440 Гц писка Chrome) и чистой речи при `meetbot_say` + barge-in остановка < 50 мс.
   - Обязательно использовать `executable_path` системного/резолвленного Chrome, а не голый `pw.chromium.launch()`.
4. **Desktop UI Playwright E2E + Live-Call Gate**:
   - Playwright-тесты React/Vite UI (и smoke-проверка Tauri v2 окна) против Rust daemon с mock-сессией: проверка Live Workspace, скрытого Settings Drawer, галереи слайдов, Agent Audit Trail и копирования MCP-конфига со снятием скриншотов.
   - **Live-Call E2E Gate**: перед каждым релизом обязательная ручная/полуавтоматическая проверка в реальных комнатах Google Meet и Яндекс Телемост (вход, поканальный STT, шаринг экрана, `Join here too` и barge-in).
