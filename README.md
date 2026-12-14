<p align="center">
  <img src="docs/brand/logo.svg" alt="Callega" width="340" />
</p>

<h1 align="center">Callega</h1>

<p align="center">
  <b>Open-Source AI Meeting Colleague</b> — локальный бот-коллега для Google Meet и&nbsp;Яндекс&nbsp;Телемоста.<br/>
  Транскрибирует по спикерам, видит шаринг экрана, разговаривает голосом с barge-in и&nbsp;сам&nbsp;готовит итоги.
</p>

<p align="center">
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-111214.svg?style=flat-square"></a>
  <img alt="Desktop: Rust / Tauri v2" src="https://img.shields.io/badge/desktop-Rust%20%C2%B7%20Tauri%20v2-111214?style=flat-square">
  <img alt="Worker: Python" src="https://img.shields.io/badge/worker-Python%20%C2%B7%20Playwright-111214?style=flat-square">
  <img alt="MCP" src="https://img.shields.io/badge/protocol-Universal%20MCP-111214?style=flat-square">
  <img alt="Platforms" src="https://img.shields.io/badge/platforms-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-111214?style=flat-square">
</p>

---

## Что такое Callega

Callega отправляет на созвон вашего собственного AI-коллегу — **без системных аудио-драйверов** (VB-Cable / BlackHole / PulseAudio sink не нужны) и **без облачной зависимости** (STT/TTS работают локально). Один бот — «тихий секретарь», несколько ботов параллельно — **Bot Farm** на все ваши встречи.

Два режима подключения на выбор:

| Режим | Кто думает | Кому подходит |
|---|---|---|
| **Агент Hermes (MCP)** | ваш внешний агент через Universal MCP Server (`stdio`) | Hermes Agent, Claude Desktop, Cursor, Windsurf и любой MCP-клиент |
| **Встроенный бот Callega (CE)** | Callega Engine — встроенный «мозг» бота | тем, кто хочет «вставил ссылку — бот работает», без внешних агентов |

Встроенный CE запускается **только внутри строгой CE Sandbox** — изолированного рантайма с deny-by-default политикой (без выключателя). Подробнее: [PRODUCT_SPEC.md](./PRODUCT_SPEC.md).

## Возможности

- **Bot Farm для Google Meet и Яндекс Телемоста** — несколько одновременных встреч (в т.ч. несколько комнат одной платформы), раздельные статусы звонка/транскрипта/слайдов/голоса для каждой сессии; сбой одного воркера не трогает соседние.
- **Поканальная транскрибация по спикерам** — захват WebRTC-аудио по участникам (`participants/<Speaker>.wav` — опционально) + локальный STT `GigaAM-v4`; для Телемоста — динамическая атрибуция спикеров по RTP `CSRC` + VAD (работает при 4+ участниках).
- **1-click / ручная настройка локального STT/TTS** — управляемый подъём Docker-стека одной командой или ручное указание любых внешних/локальных эндпоинтов с проверкой на реальном звуке (см. [docker/local-ai.compose.yml](./docker/local-ai.compose.yml)).
- **Авто-скриншоты шаринга экрана** — 0 FPS в простое → in-browser Luma-Diff `160×90` → debounce стабилизации → 64-bit `dHash` дедупликация → компактный WebP ring-buffer; в живой контекст идёт текстовый дайджест (~40–80 токенов), полные кадры — по запросу.
- **Голосовой диалог + barge-in** — драйверлесс-голос через WebAudio виртуальный микрофон, потоковый LLM, TeraTTS v2 (`ru_m5`, 24 кГц) и мгновенное перебивание бота локальным детектором речи.
- **Два режима подключения** — Hermes MCP или встроенный бот Callega (CE); режимы не подменяют друг друга автоматически.
- **Строгий CE Sandbox по умолчанию** — встроенный движок живёт в изолированном рантайме: доступ только к собственной конфигурации, типизированный scoped IPC через брокер, fail-closed запуск (нет изоляции — CE не стартует).
- **Proactive Summary + Action Plan** — после встречи отдельная идемпотентная задача сама собирает итоги: решения, открытые вопросы и план действий с владельцем, сроком и ссылками на реплики/слайды; неполные данные честно маркируются.

## Архитектура

| Слой | Технология | Роль |
|---|---|---|
| **Desktop** | **Rust / Tauri v2** + React 19 + Vite + Tailwind v4 (системный WebView2) | командный центр фермы: живой транскрипт, слайды, аудит агентов, 1-клик настройка; ~15 МБ дистрибутив, трей |
| **Core Daemon + Universal MCP Server** | **Rust** (`tokio` + `axum` + `rusqlite` WAL/FTS5, MCP `stdio`) | супервизор Bot Farm, SQLite-аудит, healthcheck STT/TTS, брокер CE Sandbox |
| **WebRTC Worker (sidecar)** | **Python `callega-core`** (Playwright) | драйверлесс аудио-мост, поканальный захват, Luma-Diff/dHash, голосовой движок с barge-in |

Визуальный стандарт: монохромный графитово-белый Callega — [docs/brand/DESIGN_SYSTEM.md](./docs/brand/DESIGN_SYSTEM.md). Детальные контракты: [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

## Быстрый старт

### Требования

- Windows 11 (ядро кроссплатформенное: `win32` / `darwin` / `linux`), Google Chrome или Edge
- [Rust](https://rustup.rs) (stable, MSVC для Windows), [Node.js](https://nodejs.org) + `pnpm`, Python 3.11+ и [`uv`](https://docs.astral.sh/uv/)
- Docker Desktop — для локального STT/TTS (опционально, можно и ручные эндпоинты)

### 1. Локальный речевой стек (1 команда)

```bash
docker compose -f docker/local-ai.compose.yml up -d
```

Поднимает и прогревает: **GigaAM-v4** (STT, `127.0.0.1:8765`), **stt-postprocess** (пунктуация Silero TE v2, `:8767`), **TeraTTS v2** (TTS `ru_m5`, `:8774`). Проверка: `curl http://127.0.0.1:8767/health`. Ручная настройка внешних/локальных эндпоинтов — комментарии в самом [docker/local-ai.compose.yml](./docker/local-ai.compose.yml).

### 2. Сборка

```bash
# Rust: daemon, MCP-сервер, protocol (Cargo workspace)
cargo build --release

# Python WebRTC Worker (uv workspace: packages/callega-core)
uv sync
uv run pytest          # юнит-тесты ядра

# Desktop UI (Tauri v2 + React 19 + Vite + Tailwind v4)
pnpm install
pnpm tauri dev         # dev-режим
pnpm tauri build       # NSIS-инсталлятор / portable .exe
```

### 3. Подключение AI-агента (MCP-конфиги)

**Hermes Agent** (`config.yaml`):

```yaml
mcp_servers:
  callega:
    command: "C:/Users/<user>/AppData/Local/Callega/bin/callega-mcp.exe"
    args: ["--transport", "stdio"]
    env:
      CALLEGA_AGENT_NAME: "hermes-agent"
```

**Claude Desktop** (`%APPDATA%/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "callega": {
      "command": "C:\\Users\\<user>\\AppData\\Local\\Callega\\bin\\callega-mcp.exe",
      "args": ["--transport", "stdio"],
      "env": { "CALLEGA_AGENT_NAME": "claude-desktop" }
    }
  }
}
```

**Cursor** (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "callega": {
      "command": "C:\\Users\\<user>\\AppData\\Local\\Callega\\bin\\callega-mcp.exe",
      "args": ["--transport", "stdio"],
      "env": { "CALLEGA_AGENT_NAME": "cursor" }
    }
  }
}
```

Встроенному боту Callega (CE) MCP-конфиг не нужен — он настраивается прямо в Desktop UI («Настроить встроенного бота»: имя, инструкция, пресет, голос).

## Структура репозитория

```text
├── crates/                  # Rust Cargo workspace
│   └── callega-protocol/    # serde DTO, EventBus-конверты, JSONL IPC-контракт
├── packages/
│   └── callega-core/        # Python WebRTC Worker (Playwright, драйверлесс аудио)
├── docker/
│   └── local-ai.compose.yml # 1-клик локальный стек STT/TTS
├── google-meet/             # legacy-плагины Hermes (v0.6.0) — источник ядра
├── yandex-telemost/         # legacy-плагины Hermes (v0.5.0) — источник ядра
├── docs/
│   ├── ARCHITECTURE.md      # системная архитектура и MCP-контракты
│   ├── UX_AND_ARCH_AUDIT.md # UX/арх-аудит (CE Sandbox, ферма, итоги)
│   └── brand/               # логотип, иконка, дизайн-система Callega
├── PRODUCT_SPEC.md          # продуктовая спецификация
└── LICENSE                  # MIT
```

> **Статус сборки:** ядро переведено на Callega (`crates/callega-protocol`, `packages/callega-core`); `callega-daemon`, `callega-mcp` и `apps/desktop` — следующие волны дорожной карты ([PRODUCT_SPEC.md](./PRODUCT_SPEC.md), фазы 0–5). Legacy-плагины `google-meet/` / `yandex-telemost/` сохранены как проверенный источник WebRTC-инвариантов (100 зелёных тестов).

## Документация

- [PRODUCT_SPEC.md](./PRODUCT_SPEC.md) — продуктовая спецификация: Bot Farm, CE Sandbox, Proactive Colleague
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — системная архитектура, контракты daemon/MCP
- [docs/brand/DESIGN_SYSTEM.md](./docs/brand/DESIGN_SYSTEM.md) — визуальный стандарт Callega
- [docs/UX_AND_ARCH_AUDIT.md](./docs/UX_AND_ARCH_AUDIT.md) — UX и архитектурный аудит

## Приватность по умолчанию

Всё работает локально: `127.0.0.1`-биндинг, никакого облачного STT/TTS fallback без явного разрешения, WAV-запись участников выключена по умолчанию, секреты не покидают доверенную зону daemon. CE изолирован песочницей всегда.

## Лицензия

[MIT](./LICENSE) © Callega contributors
