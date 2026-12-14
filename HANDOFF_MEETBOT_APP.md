# Handoff: MeetBot — Windows Desktop App + Universal MCP Server

> **Новая сессия-владелец продукта MeetBot (модель: Gemini 4 Neon High).**
> Этот документ — полный технический и продуктовый хендофф из предыдущей сессии, в которой были доведены до рабочего состояния плагины Hermes для Google Meet (`v0.6.0`) и Яндекс Телемост (`v0.5.0`).

---

## 1. Видение продукта и задача от Евгения

Создать **публичный, стильный, быстрый Open-Source продукт уровня «не стыдно показать на GitHub»** на базе уже работающего ядра плагинов `D:/projects/hermes-meeting-plugins/`:

1. **Универсальный MCP-сервер (Model Context Protocol)** — подключаемый к Hermes Agent, Claude Desktop, Cursor, Windsurf и любым MCP-клиентам (stdio + Streamable HTTP/SSE). Любой AI-агент может подключаться к созвонам, читать транскрипт, видеть шаринг экрана и (на этапе 2) говорить/вести голосовой диалог в реальном времени.
2. **Современное Windows-приложение с настройкой в 1 клик** (Google Meet + Яндекс Телемост из коробки, архитектура готова к Zoom / Teams / Jitsi):
   - **1-клик онбординг и настройка**: автопроверка браузера/Playwright, локальных/облачных STT и TTS, авторизация в Google и Яндекс по одной кнопке, генерация/копирование MCP-конфига для Hermes / Claude / Cursor в 1 клик.
   - **Визуальный командный центр созвонов**:
     - активные и прошедшие созвоны (карточки/таймлайн, фильтры, поиск по транскриптам);
     - **транскрибация в реальном времени** по спикерам с индикаторами активности речи, аудиодорожками участников и экспортом;
     - **лента/аудит агентов** — видно, какие агенты (Hermes, Claude, custom MCP-клиенты) ходили на какие созвоны, что делали (читали, слушали, говорили, какие артефакты создали);
     - **галерея захваченных слайдов шаринга экрана** (WebP keyframes, дедуплицированные без расхода памяти);
     - **управление ботом в 1 клик**: вставить ссылку → выбрать режим («Тихий секретарь» / «Голосовой ассистент») → запустить / остановить / отправить реплику.
3. **Поэтапная дорожная карта (архитектуру заложить сразу целиком)**:
   - **Phase 1 (MVP релиза)**: надёжная поканальная запись и real-time транскрибация по спикерам + умный захват шаринга экрана + универсальный MCP-сервер + быстрый, вылизанный Windows UI с 1-клик настройкой для Google Meet и Яндекс Телемоста + публикация на GitHub.
   - **Phase 2 (уже есть рабочий прототип в коде!)**: полноценный реалтайм голосовой ассистент (driverless WebAudio mic + streaming LLM + TeraTTS v2 + мгновенный barge-in + голосовые пресеты и live-управление из UI и MCP).

---

## 2. Текущее состояние кодовой базы (готовый фундамент)

- **Репозиторий**: `D:/projects/hermes-meeting-plugins` (ветка `main`, последний коммит `36bc3b8`, remote пока не привязан).
- **Установленные копии плагинов Hermes**: `C:/Users/pc/AppData/Local/hermes/plugins/{google-meet,yandex-telemost}` (синхронизированы с репо).
- **Продуктовая спецификация**: `D:/projects/hermes-meeting-plugins/PRODUCT_SPEC.md` и `README.md`.
- **Скилл с проверенными WebRTC-инвариантами**: обязательно загрузи `skill_view(name="webrtc-meeting-bots")` перед любыми правками движка ботов.

### Что уже реализовано и проверено

| Компонент | Версия / Путь | Проверенный статус |
|---|---|---|
| **Google Meet plugin** | `v0.6.0` (`google-meet/`) | 78 passed, 10 skipped (`pytest`); WebRTC loopback E2E пройден |
| **Yandex Telemost plugin** | `v0.5.0` (`yandex-telemost/`) | 22/22 passed (`pytest`); WebRTC loopback E2E пройден |
| **Driverless WebAudio Virtual Mic** | `webrtc_injector.py` (оба плагина) | Без VB-Cable / BlackHole / PulseAudio; подмена `getUserMedia` + `webaudio:micBus` |
| **Per-speaker WebRTC Audio Tap** | `webrtc_injector.py` + `stt_pipeline.py` | Отдельные WAV (`participants/<Имя>.wav`), для Телемоста — Goloom SFU `CSRC` + VAD |
| **Screen-Share Capture** | `screen_capture.py` (оба плагина) | `0 FPS` в простое → Luma-Diff `160x90` → debounce → 64-bit `dHash` → WebP ring-buffer + Tier-1 текстовый контекст |
| **Live Voice Dialogue + Barge-in** | `dialogue_engine.py` (оба плагина) | STT → streaming LLM → sentence-chunked TeraTTS v2, barge-in ~1 мс, `normalize_for_tts_ru` только в TTS-ветке |
| **Auth & Healthcheck CLI** | `cli.py` (оба плагина) | Нативный Chrome CDP-вход для Meet (`hermes meet auth`, без `--enable-automation`), защита от `Switch here` (`Join here too`); healthcheck STT (`:8765`) и TTS (`:8774`) |

### Ключевые файлы и IPC-контракт артефактов
- **Google Meet**: `meet_bot.py`, `webrtc_injector.py`, `stt_pipeline.py`, `dialogue_engine.py`, `screen_capture.py`, `process_manager.py`, `tools.py`, `cli.py`, `plugin.yaml`, `SKILL.md`.
  - Тулы: `meet_join`, `meet_status`, `meet_transcript`, `meet_screens`, `meet_say`, `meet_dialogue`, `meet_leave`.
- **Yandex Telemost**: `telemost_bot.py`, `webrtc_injector.py`, `stt_pipeline.py`, `dialogue_engine.py`, `screen_capture.py`, `process_manager.py`, `tools.py`, `cli.py`, `plugin.yaml`, `SKILL.md`.
  - Тулы: `telemost_join`, `telemost_status`, `telemost_transcript`, `telemost_screens`, `telemost_say`, `telemost_dialogue`, `telemost_leave`.
- **Директории артефактов и сессий**:
  - `C:/Users/pc/AppData/Local/hermes/workspace/meetings/<meeting-id>/` (Google Meet) и `.../workspace/telemost/<meeting-id>/` (Яндекс Телемост).
  - Внутри каждой встречи: `status.json`, `transcript.txt`, `transcript.md`, `segments.jsonl`, `participants/<Имя>.wav`, `screens/f_XXXX.webp`, `screens/index.json`, `say.queue.json`, `dialogue.config.json`, `screen_capture.signal`.
  - Профиль Chrome / auth: `.../workspace/meetings/chrome-profile/` и `storage_state.json`.

### Локальные сервисы и тулчейн на этой Windows 11 машине
- **Docker Desktop (живые контейнеры)**:
  - `ai-tools-gigaam-v4` (`ghcr.io/vladkens/wavo:0.7.1`) — `http://127.0.0.1:8765/v1/audio/transcriptions` (**важно**: в multipart-запросах к `gigaam*` НЕ передавать поле `language`!).
  - `ai-tools-stt-postprocess` (`stt-postprocess:silero-te-v2`) — `127.0.0.1:8767`.
  - `ai-tools-teratts` (`teratts:v2-distilled`) — `http://127.0.0.1:8774/tts` (health: `/health`, голос по умолчанию `ru_m5`, 24 kHz + RUAccent).
  - `ai-tools-silero-tts` (`silero-tts:v5_6_ru`) — `127.0.0.1:8771`.
  - `ai-tools-qwen3-tts` (`qwen3-tts:1.7b-ru-fast`) — `127.0.0.1:8766`.
- **Утверждённый архитектурный стек (решение Евгения — Вариант 1, «Rust-гибрид»)**:
  - **Windows Desktop Shell**: **Tauri v2 (Rust + системный WebView2 158)** + **React 19 + Vite + Tailwind CSS v4 + TypeScript** (~15 МБ дистрибутив, ~45 МБ RAM, нативный трей, Windows 11 Mica/Acrylic, автозапуск).
  - **Core Daemon + Universal MCP Server**: **Rust (`tokio` + `axum` HTTP/WS + `rusqlite` WAL/FTS5 + нативный MCP `stdio` / Streamable HTTP)** — один быстрый нативный бинарь, старт MCP `stdio` за ~10–15 мс, аудит агентов, EventBus, 1-клик preflight/healthcheck STT/TTS/Docker.
  - **Browser WebRTC Worker (sidecar)**: **тонкий проверенный Python Playwright-воркер** из существующих `google-meet` (`v0.6.0`) и `yandex-telemost` (`v0.5.0`) — сохраняем все 100 зелёных тестов, driverless WebAudio mic (`webaudio:micBus`), Goloom CSRC, Luma-Diff+dHash screen-share и `dialogue_engine` (Phase 2) без рискованного переписывания DOM/iframe на CDP с нуля.
- **Установленный toolchain**:
  - `node v26.14.0`, `npm 11.21.3`, `pnpm 12.15.0`, `python3 3.14.9`, `uv 0.13.5`, `git`, `gh` CLI (сейчас **не авторизован**: `gh auth status` → not logged in), `WebView2 158.0.4370.61`.
  - Rust (`rustup`/`cargo`) + C++ linker устанавливаются на хост для сборки Tauri v2 + Rust daemon/MCP.
- **Безопасность**: никогда не выводи секреты из `C:/Users/pc/AppData/Local/hermes/config.yaml` и не редактируй его руками.

---

## 3. Обязательный план работы для этой сессии (OMH + параллельные субагенты)

Работай через **OMH** (`omh_todo` для живого плана в HUD, `omh_context` / `omh_dag`) и **параллельных субагентов (`delegate_task`)** для ускорения:

### Этап 1 — Параллельный дискавери и проектирование (запусти сразу 3 сабагента параллельно!)
1. **Сабагент 1 — Market & Competitor Research** (`web_search` / `web_extract`):
   - Изучить рынок meeting-ассистентов и open-source/desktop инструментов: **Granola, Krisp, Hyprnote, Meetily, Screenpipe, Fireflies.ai, Otter.ai, Recall.ai, Vexa, Cluely** и существующие **Meeting MCP-серверы**.
   - Сформировать короткий конкурентный матричный отчёт: сильные/слабые стороны, UX-паттерны, почему наша связка **Driverless WebRTC + Local RU/EN STT/TTS + Screen-Share Keyframes + Universal MCP + Agent Audit Trail** уникальна, и какие killer-фичи обязаны быть в v1.
2. **Сабагент 2 — Product & System Architecture + Universal MCP Spec**:
   - Спроектировать чистую расширяемую монорепо-архитектуру (объединить дублирующийся код `google-meet/` и `yandex-telemost/` в единое ядро `meetbot-core` с адаптерами платформ, не сломав совместимость с Hermes-плагинами!):
     - `packages/core` (Python): общий движок WebRTC/audio/VAD/STT/screen-share/dialogue + адаптеры `google_meet`, `yandex_telemost`, интерфейсы под `zoom` / `teams`.
     - `packages/daemon` (Python FastAPI + WebSocket + SQLite/EventBus): локальный бэкенд-супервизор (управление активными сессиями, стриминг live-транскрипта/статусов/слайдов по WS, аудит подключённых AI-агентов `agent_id / client_name / actions`, 1-клик healthcheck & Docker/local/cloud STT/TTS setup).
     - `packages/mcp` (Universal MCP Server — `stdio` + Streamable HTTP/SSE): унифицированные тулы (`meetbot_join`, `meetbot_status`, `meetbot_transcript`, `meetbot_screens`, `meetbot_say`, `meetbot_dialogue`, `meetbot_leave`, `meetbot_list_meetings`, `meetbot_agent_log`) + MCP Resources (`meeting://{id}/transcript`, `meeting://{id}/screens`) + атрибуция вызывающего агента.
     - `apps/desktop` (Windows-приложение: быстрое, стильное, трей-иконка, системные уведомления, 1-клик installer/portable `.exe`, встроенный 1-клик мастер настройки).
     - `plugins/hermes` — тонкая обёртка/совместимость с Hermes Agent (и автоподключение через MCP).
3. **Сабагент 3 — UI/UX Design System & Interactive Prototype**:
   - Спроектировать премиальный современный UI/UX (ориентиры: Linear / Raycast / Granola / Arc — тёмная и светлая темы с акцентом на Windows 11 Mica/glass глубину, чёткую типографику, живые аудио-волны, zero-clutter layout).
   - Продумать ключевые экраны: (a) **1-Click Setup Wizard** (Google Auth, Yandex Auth, STT/TTS health, MCP copy-paste для Hermes/Claude/Cursor), (b) **Live Mission Control** (быстрый вход по URL, живая лента реплик с аватарами спикеров, панель активных AI-агентов, лента слайдов шаринга, переключатель «Секретарь / Голосовой ассистент»), (c) **Meetings & Agent History** (история созвонов, поиск, какие агенты были на встрече и какие тулы вызывали, экспорт Markdown/WAV), (d) **Settings & MCP Hub**.
   - Собрать интерактивный HTML-прототип и проверить визуально.

### Этап 2 — Согласование с Евгением (1 компактный `clarify`-квиз)
После сбора результатов 3 сабагентов показать Евгению короткую выжимку (5–10 строк) + ссылки на артефакты/прототип и задать **один пакет `clarify`-вопросов**:
- Название продукта и репозитория на GitHub (например, `meetbot` / `hermes-meetbot` / свой вариант) + `public` или `private`.
- Подтверждение десктоп-стека (Electron + React/Vite/Tailwind + Python sidecar vs Tauri с доустановкой Rust).
- Авторизация GitHub (`gh auth login`), когда будем создавать репо и пушить.

### Этап 3 — Параллельная сборка MVP, QA и релиз на GitHub
- Сборка `core` + `daemon` + `mcp` + `desktop` (с параллельными сабагентами и независимым ревью).
- Автотесты (unit + MCP contract tests + WebRTC loopback E2E + Playwright UI проверка реального приложения со скриншотами).
- Сборка Windows-дистрибутива / 1-клик запуска и оформление красивого GitHub-репозитория (`README.md`, архитектура, скриншоты/гифки, MIT/Apache лицензия, CI workflow).

---

## 4. Правила общения с Евгением
- Отвечай на **русском**, максимально кратко и по делу (суть в первых строках, буллеты, ✅/⏳/❌, без воды).
- Все сложные многошаговые задачи держи в `omh_todo` и распараллеливай через `delegate_task`.
- Не выдумывай результаты — проверяй всё реальными тестами и визуальными скриншотами.
