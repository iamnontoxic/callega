# Callega Desktop — Forensic Frontend UI/UX & State Bug Inventory

> **Дата аудита:** 2026-12-16  
> **Область:** полный статический аудит `apps/desktop/index.html` и всех 29 файлов в `apps/desktop/src/**` (сверка с `docs/brand/DESIGN_SYSTEM.md` и `docs/UI_UX_BEGINNER_REVIEW.md`).  
> **Режим:** read-only аудит исходного кода, все ссылки `file:line` верифицированы по фактическому содержимому файлов.

---

## 1. Сводка по приоритетам

| Приоритет | Кол-во | Смысл |
|---|---:|---|
| **P0 (Blocker / High Risk)** | **15** | Потеря данных/ввода, утечка Demo↔Live, поломка Tailwind v4-каскада, ошибки клавиатурной доступности, гонки состояния, нарушение контракта тихого старта |
| **P1 (Major UX / A11y / State)** | **44** | Визуальные и адаптивные дефекты (390px / 1280px / 1440px / Island), гонки WS/IPC, мёртвые 1 411 строк orphan-компонентов, жаргон, обманчивые зелёные статусы |
| **P2 (Polish / Hygiene / Delight)** | **29** | Мелкие несоответствия дизайн-системе, перформанс слушателей, дубли/мёртвые экспорты, возможности полировки уровня Linear/Claude/Granola |
| **Итого** | **88** | Покрыты все 30 файлов фронтенда (18 451 строка) |

---

## 2. Статус рекомендаций из `DESIGN_SYSTEM.md` и `UI_UX_BEGINNER_REVIEW.md`

| Требование из прошлых документов | Статус | Фактическое состояние в коде |
|---|---|---|
| **P0-1 (Beginner Review):** развести Demo, подключение и живые встречи; счётчик «В звонке» только по `in_call` | **Частично** | Счётчик `inCallCount` (`App.tsx:1486-1489`) и изоляция `demoFarmBots` сделаны, но `profiles`/`serviceConfig` всё равно грузятся из `DEMO_*` в офлайне, а в Demo Preview при живом демоне сохранение/удаление ботов и `serviceConfig` пишет в **реальный демон** (`FE-003`). |
| **P0-2 (Beginner Review):** сброс формы следующей встречи в тихий режим; понятное пояснение режимов; не подменять `wake_phrase` на `open`; CTA «Подключить с голосом»; строгий тихий режим без ручного `say` | **Не исправлено** | `launchMode` не сбрасывается после запуска, `LIVE` жёстко шлёт `activation_override: 'open'`, кнопка всегда «Записать», пояснений нет (`FE-005`), `quiet_secretary` оставляет `output_enabled: true` (`FE-008`). |
| **P1 (Beginner Review):** отображать `joining`/`lobby`/`in_call` статусы бота на карточках и в шапке встречи | **Не исправлено** | На карточках и в `MeetingDetailView` показаны только `LIVE` / `Транскрибация` (`FE-027`, `FE-034`). |
| **P1 (Beginner Review):** права Hermes (`HERMES_SCOPE_CATALOG`), дисклеймер доверия, выбор цели при нескольких targets, локализованный статус привязки | **Не исправлено** | В `BotSettingsModal.tsx:84` скоупы зашиты `['read','join']`, `HERMES_SCOPE_CATALOG` и `hermesBindingStatusVisual` — мёртвый код (`FE-042`, `FE-042-SD`, `FE-050`). |
| **P1 (Beginner Review):** шторка настроек — предупреждение о несохранённых изменениях, разделение установки STT (`include_tts=false`) и TTS, чек-лист готовности диктовки | **Не исправлено** | Закрытие сбрасывает `draft` молча (`FE-010`), Docker-кнопка шлёт `includeTts=true` (`FE-012`), `dictationPrereqs` передаётся и отбрасывается `void _dictationPrereqs` (`FE-067`). |
| **P2 (Beginner Review):** высота основных кнопок ≥ 44px, пояснения 13–14px, без hover-only подсказок | **Не исправлено** | Основные кнопки `h-8`/`h-9` (32–36px), в `TopHeader` иконки `28px`, в `VoiceModeEditor` описания `10px`–`11px` (`FE-025`, `FE-044`). |
| **Design System:** строгий монохром без цветного шума; статус не кодируется только цветом; без технических терминов/портов/демона на первом экране | **Частично** | Встречаются цветные эмодзи `✨` (`FE-061`), colour-only точка статуса в `TopHeader` (`FE-026`), утечки `callega-daemon`, `Voice Mode v1`, `floor control`, `EOT`, `Barge-in`, `409` (`FE-020`, `FE-025`, `FE-043`, `FE-052`). |

---

## 3. Детальный инвентарь дефектов по файлам

### 3.1 `apps/desktop/index.html` и `apps/desktop/src/main.tsx`

- **[P2] `FE-053` — `index.html:7-8` — `<meta name="theme-color">` не синхронизируется с ручным переключением темы**  
  *Причина:* теги `theme-color` привязаны только к `media="(prefers-color-scheme: ...)"`. Когда пользователь вручную переключает `data-theme` в `App.tsx:185-188`, системная полоса браузера/PWA остаётся в цвете темы ОС.  
  *Исправление:* при смене `theme` обновлять `meta[name="theme-color"]` (использовать `#0A0B0D` для dark и `#F6F6F7` для light).

- **[P2] `FE-054` — `src/main.tsx:16-17` — незащищённый `localStorage.getItem` при старте Dynamic Island**  
  *Причина:* в `index.html:19-24` чтение `localStorage` обёрнуто в `try/catch`, а в `main.tsx:16` — нет. При жёстких политиках WebView/iframe возможен необработанный `SecurityError` до `createRoot`.  
  *Исправление:* обернуть `localStorage.getItem('callega_theme')` в `try/catch` с fallback на `'dark'`.

---

### 3.2 `apps/desktop/src/styles/tokens.css`

- **[P0] `FE-001` — `styles/tokens.css:1, 112-116, 160-1257` — Unlayered CSS в Tailwind v4 ломает utility-переопределения размеров и радиусов по всему приложению**  
  *Причина:* подключён Tailwind v4 (`@import "tailwindcss";`, строка 1), где утилиты живут в `@layer utilities`. Все базовые ресеты (`112-135`) и компонентные классы (`.btn-primary`, `.icon-btn`, `.danger-icon`, `.v2-seg button`, `.island-ic-btn`, `.v3-model-btn`) объявлены **вне слоёв** (unlayered CSS всегда побеждает `@layer utilities`!). Из-за этого:  
  1. `TopHeader.tsx:114,124,139,165,177` вынужден использовать `!`-хаки (`!h-7 !w-7`, `!px-2.5`).  
  2. Во всех остальных местах без `!` классы **молча не работают**: `ExportShareMenu.tsx:140` (`icon-btn h-7 w-7` остаётся `32×32`), `MeetingDetailView.tsx:925` (`danger-icon h-9 w-9` остаётся `32×32`, визуально ниже соседней кнопки `Send h-9 w-9` `36×36`!), `DictationWidget.tsx:132` (`btn-primary rounded-full` остаётся `border-radius: 10px` вместо круга), `SettingsDrawer.tsx:1059,1131,1425,1682,1896,2370,2420` (`h-7 w-7` и `h-6 w-6` остаются `32×32`), `DynamicIslandView.tsx:447` (`island-ic-btn h-6 w-6` остаётся `28×28`), `BotCreatorModal.tsx:446` и `BotSettingsModal.tsx:385,525` (`icon-btn h-7 w-7` остаются `32×32`).  
  *Исправление:* обернуть строки `112-135` и `:focus-visible` в `@layer base { ... }`, а все примитивы (`.surface-*`, `.input-field`, `.btn-*`, `.icon-btn`, `.danger-icon`, `.v2-*`, `.v3-*`, `.v4-*`, `.island-*`, `.chat-*`) — в `@layer components { ... }`. Удалить все `!important` / `!`-префиксы.

- **[P1] `FE-016` — `styles/tokens.css:154-157` — Контраст `:focus-visible` ниже WCAG 2.2 AA (< 1.8:1) и затирается `outline-none`**  
  *Причина:* обводка фокуса использует `--border-accent` (`rgba(255,255,255,0.22)` в тёмной и `rgba(13,14,16,0.30)` в светлой теме), что почти невидимо при навигации с Tab. Дополнительно `FarmWorkspace.tsx:944`, `MeetingDetailView.tsx:583,903`, `SettingsDrawer.tsx:1654` ставят `outline-none` без компенсации focus-ring на родителе (`focus-within`).  
  *Исправление:* ввести токен `--focus-ring` (`rgba(255,255,255,0.72)` в dark / `rgba(13,14,16,0.72)` в light, контраст > 6:1), использовать его в `:focus-visible` и добавить `:focus-within` подсветку на `.v2-cmd-bar` и обёртки инпутов.

- **[P1] `FE-017` — `styles/tokens.css:539-541, 915-918` — `!important`-хаки и статичный indeterminate progress bar**  
  *Причина:* `tokens.css:539-541` использует `!important` на `island-body`, а `.v3-progress-fill[data-indeterminate='true']` (`915-918`) фиксирует `width: 42% !important` слева и только мигает opacity вместо скольжения.  
  *Исправление:* убрать `!important` через слойность/специфичность `html.island-body`; анимировать indeterminate-бар через `@keyframes` с `transform: translateX(...)`.

- **[P1] `FE-018` — `styles/tokens.css:558, 601, 629, 636, 1195-1257` — Хардкод цветов мимо токенов и дрейф от `DESIGN_SYSTEM.md`**  
  *Причина:* в `.island-pill`, `.island-expanded`, `.island-mini-av` зашиты `#08090B`, `#FFFFFF`, `rgba(8,9,11,0.94)`, а в `.chat-speaker-tone-*` — 12 наборов жёстких hex/rgba; при этом `--bg-mica` (`#0A0B0D` vs `#111214`), `--border-accent` (`0.22` vs `0.30`), `--grain-opacity` (`0.032` vs `0.04`) разошлись с `DESIGN_SYSTEM.md:35-79`.  
  *Исправление:* вынести цвета Island и speaker-тонов в CSS-переменные обоих `[data-theme]` блоков и синхронизировать базовые токены с `DESIGN_SYSTEM.md`.

- **[P2] `FE-055` — `styles/tokens.css:142` — `.callega-grain-overlay` имеет `z-index: 60` поверх всех модалок и QR-кодов**  
  *Причина:* `z-index: 60` выше модалок (`z-50`), заставляя браузер композитировать SVG `feTurbulence` поверх открытых диалогов и QR-кодов.  
  *Исправление:* опустить grain-слой до `z-index: 1` (под контентом и модалками) или `z-index: 10` ниже `TopHeader` (`z-30`).

- **[P2] `FE-056` — `styles/tokens.css:256-273` — Стилизация скроллбаров только для WebKit**  
  *Причина:* заданы только `::-webkit-scrollbar*`; в Firefox/стандартных движках скроллбар остаётся системным.  
  *Исправление:* добавить `scrollbar-width: thin; scrollbar-color: var(--border-strong) transparent;` на `html` / скроллируемые контейнеры.

- **[P2] `FE-057` — `styles/tokens.css:466-533, 669-697, 910-918` — Отсутствует `@media (prefers-reduced-motion: reduce)`**  
  *Причина:* бесконечные анимации аватаров, точек, FFT-волн и прогресс-бара не отключаются при системной настройке уменьшения движения.  
  *Исправление:* добавить блок `@media (prefers-reduced-motion: reduce)` с `animation-duration: 0.01ms !important; transition-duration: 0.01ms !important;`.

- **[P2] `FE-058` — `styles/tokens.css:160-164, 432-436` — Мёртвые CSS-классы `.surface-card` и `.farm-desktop-split`**  
  *Причина:* не используются ни в одном TSX-файле (подтверждено ripgrep).  
  *Исправление:* удалить неиспользуемые селекторы.

---

### 3.3 `apps/desktop/src/App.tsx`

- **[P0] `FE-002` — `App.tsx:210-254, 296-327, 358-405, 452-470` — Гонка WS↔REST и потеря внешних ботов / voice-событий**  
  *Причина:*  
  1. При старте вызывается `syncFromDaemon()` (`453`), и сразу при открытии WS (`458-459`) вызывается второй `syncFromDaemon()` (14 REST-запросов подряд).  
  2. В `handleDaemonEvent`: `meeting_status` (`296-313`) делает только `prev.map(...)` — если бот запущен извне (через Hermes MCP или телефон/PWA), новая встреча **никогда не появится** в `farmBots`/`meetingsHistory` до перезагрузки страницы!  
  3. `voice_state` (`358-375`) и `floor_changed` (`391-405`) делают `if (!existing) return prev;`, теряя все WS-обновления до завершения `loadMeetingDetails`.  
  4. `transcript_utterance` (`321-325`) увеличивает `utterance_count` даже если реплика уже была дедуплицирована в `utterancesByMeeting`.  
  *Исправление:* при `meeting_status` с неизвестным `mid` запускать debounced `getFarmStatus()`/`listMeetings()`; убрать дублирующий вызов `syncFromDaemon()` если один уже в полёте (`inFlightRef`); в `voice_state` при отсутствии `existing` инициировать `getMeetingVoice(mid)`; инкрементировать `utterance_count` только при реально новой реплике.

- **[P0] `FE-003` — `App.tsx:118, 124, 1332, 1377, 1399, 1587` — Утечка Demo↔Live состояния и мутация реального демона из Demo Preview**  
  *Причина:*  
  1. Вне демо-режима `profiles` инициализируется `DEMO_BOT_PROFILES` (`118`), а `serviceConfig` — `DEMO_SERVICE_CONFIG` (`124`), поэтому при офлайне пользователь видит фейковых ботов (`Callega (Hermes MCP)`, `Callega Коллега`) на реальной Главной.  
  2. Обратная критичная ошибка: `handleSaveProfile` (`1332`), `handleDeleteProfile` (`1377`) и `handleSaveServiceConfig` (`1399`) проверяют `if (connectionMode === 'connected')` **без проверки `!isDemoMode`**! Если демон подключён и пользователь зашёл в «Посмотреть демо», редактирование/удаление бота или настроек **перезапишет реальную БД демона**.  
  *Исправление:* инициализировать `profiles` пустым массивом `[]` (подставлять `DEMO_BOT_PROFILES` строго при `isDemoMode`), а во всех мутациях (`handleSaveProfile`, `handleDeleteProfile`, `handleSaveServiceConfig`, `handleDownloadSttModel`, `handleInstallLocalStt`) строго проверять `if (!isDemoMode && connectionMode === 'connected')`.

- **[P0] `FE-004` — `App.tsx:78-99, 576-890` — Мёртвый/сломанный web-fallback диктовки, утечка ресурсов и рассинхрон `errorCode`**  
  *Причина:*  
  1. `DICTATION_CFG_STORAGE_KEY` (`78`) записывается (`610`), но никогда не читается в `loadInitialDictationSnapshot()` (`80-99`).  
  2. `TopHeader.tsx:134` и `SettingsDrawer.tsx:1629,1851` полностью отключают диктовку при `!inTauri`, превращая ~300 строк web-рекордера (`576-890`, на deprecated `createScriptProcessor`, `756`) в недостижимый код.  
  3. `handleDictationStart` (`782`) вызывает `handleDictationStop()` из `setInterval` (риск stale closure по `dictation.sessionId`), нет cleanup `stopWebRecorderResources()` на unmount.  
  4. Несовпадение кодов ошибок с `DictationWidget.tsx`: `App.tsx:649,671,811` выставляет `'silence'`, `'empty_result'`, `'mic_permission'`, тогда как `DictationWidget.tsx:243,268` ждёт `'empty_speech'` и `'mic_denied'`.  
  *Исправление:* привести коды ошибок к единому union-типу в `types.ts`; добавить cleanup-эффект `stopWebRecorderResources` на unmount; либо осознанно удалить недостижимый web-рекордер (если диктовка только для Tauri), либо заменить `ScriptProcessorNode` на `AudioWorklet` и разблокировать web-диктовку при `connectionMode === 'connected'`.

- **[P1] `FE-019` — `App.tsx:544-574` — Переподписка Tauri-слушателей диктовки на каждое WS-событие `service_health`**  
  *Причина:* `handleCheckDictationPrereqs` (`519-542`) зависит от `[connectionMode, serviceHealth]`, и он же указан в deps эффекта подписки `listenDictationState` (`574`). Каждое обновление `service_health` снимает и заново вешает Tauri-листенеры и дёргает IPC `dictationGet()` + `dictationCheckPrereqs()`.  
  *Исправление:* вынести `handleCheckDictationPrereqs` из deps эффекта подписки (вызывать один раз при mount через ref или отдельный эффект).

- **[P1] `FE-020` — `App.tsx:1291, 1413, 1451, 1456` — Технический жаргон (`callega-daemon`, `HTTP 127.0.0.1:47821`) в пользовательских ошибках**  
  *Причина:* строки ошибок прямо упоминают имя процесса и локальный порт, нарушая `DESIGN_SYSTEM.md:103`.  
  *Исправление:* заменить на человекопонятные формулировки («Служба Callega не запущена. Запустите приложение Callega на ПК и нажмите «Повторить».»).

- **[P1] `FE-021` — `App.tsx:1129-1161` — Тихий провал `handleEnsureSummary` / `handleGenerateSummary` в офлайне**  
  *Причина:* при `!isDemoMode && connectionMode !== 'connected'` обе функции делают `return;` без исключения. Клик «Сформировать AI-сводку» в офлайне не показывает никакой ошибки.  
  *Исправление:* выбрасывать `new Error('Нет связи со службой Callega — подключите её, чтобы собрать сводку.')`.

- **[P1] `FE-022` — `App.tsx:1037-1050` — `handleLeaveMeeting` ждёт полный `syncFromDaemon()` (7 запросов) без оптимистичного обновления**  
  *Причина:* пользователь видит зависание статуса после клика «Выйти?», а затем `setSelectedMeetingId` может перепрыгнуть на другую встречу.  
  *Исправление:* оптимистично ставить `status: 'leaving'` в `farmBots`, затем обновлять только `getFarmStatus()` и `listMeetings()`.

- **[P1] `FE-023` — `App.tsx:1492-1499` — Конфликт `min-h-screen` vs внутренний `overflow-y-auto` на Главной**  
  *Причина:* при `detailViewOpen === false` корневой контейнер имеет `min-h-screen` (без `h-dvh overflow-hidden`), а внутри `FarmWorkspace.tsx:693,734` имеет `overflow-hidden` + `overflow-y-auto`. В результате скроллится то документ, то внутренний flex-блок, возможны двойные скроллбары и потеря скролл-позиции при возврате с детальной страницы.  
  *Исправление:* использовать единую стратегию высоты: `h-dvh overflow-hidden` для всего app-shell с одним явным скролл-контейнером внутри `<main>`, либо естественный document-scroll для Home без внутреннего `overflow-y-auto`.

- **[P2] `FE-059` — `App.tsx:406-429` — Антипаттерн мутации `let matched = false` внутри `setHermesStatus` updater**  
  *Причина:* в React 19 (StrictMode / concurrent batching) проверка `if (!matched)` на строке 422 выполняется синхронно **до** выполнения updater-функции, из-за чего на КАЖДОЕ WS-событие `hermes_binding_status` уходит лишний REST-запрос `getHermesStatus()`.  
  *Исправление:* хранить актуальные bindings в `ref` или проверять совпадение до `setHermesStatus`.

- **[P2] `FE-060` — `App.tsx:328-330` — События `audio_levels` приходят по WS (`include_audio_levels=true`), но игнорируются**  
  *Причина:* лишняя нагрузка на JSON-парсинг WS и упущенная возможность показать живую волну речи/присутствия на карточках ботов.  
  *Исправление:* либо прокинуть throttled `audioLevelsByMeeting` (100–150 мс) в `BotAvatar` / `MeetingDetailView` для живого индикатора речи, либо отключить `include_audio_levels=false`.

---

### 3.4 `apps/desktop/src/api/client.ts`, `tauriBridge.ts`, `types.ts` и `data/demoData.ts`

- **[P1] `FE-024` — `api/client.ts:702-715, 812-822` — Гонка `CallegaEventStream.reconnectNow()` порождает дублирующие WebSocket-соединения**  
  *Причина:* `reconnectNow()` вызывает `this.socket.close()` (`708`) и сразу создаёт новый `WebSocket` (`713`). Асинхронный `onclose` СТАРОГО сокета (`812`) не проверяет `if (this.socket !== ws) return;` — он убивает `pingTimer` НОВОГО сокета, обнуляет `this.socket = null`, переводит UI в `'offline'` и запускает параллельный таймер реконнекта!  
  *Исправление:* добавить в `onopen`, `onmessage`, `onclose` проверку `if (this.socket !== ws) return;` и очищать обработчики перед `oldSocket.close()`.

- **[P1] `FE-025-API` — `api/client.ts:196, 416-421, 549-557, 570-575` — Единый жёсткий таймаут 20с обрывает генерацию AI-сводки и установку STT**  
  *Причина:* `AbortController` в `requestWithHeaders` жёстко прерывает любой запрос через `20_000` мс (`196`). LLM-сводка длинной встречи, загрузка модели и Docker-установка легко превышают 20с и падают как `network_unreachable`.  
  *Исправление:* добавить опциональный параметр `timeoutMs` в `requestWithHeaders`: 20s по умолчанию, 120s для `generateSummary`, 300s для `installLocalStt` / `downloadSttModel`.

- **[P1] `FE-026-API` — `api/client.ts:124-126` — `getDaemonBaseUrl()` ломается на любом dev/preview порте кроме `1420`**  
  *Причина:* проверка `loc.port !== '1420'` направляет запросы с `vite preview` (например `:1425`, `:5173`) на сам Vite-сервер вместо `127.0.0.1:47821`.  
  *Исправление:* в dev-режиме (`import.meta.env.DEV`) или на `localhost`/`127.0.0.1` с портами отличными от `47821` (без `served_by_daemon` маркера) возвращать `DEFAULT_DAEMON_URL`.

- **[P2] `FE-061-API` — `api/tauriBridge.ts:56-69, 141-155` — Fallback копирования крадёт фокус; двойная подписка на `dictation://state`**  
  *Причина:* `ta.select()` (`63`) уводит фокус из активной модалки; подписка на оба канала (`dictation://state` и `callega://dictation-state`, `142-151`) при `ev.seq < dictationSeqRef.current` (`App.tsx:484`, строгое `<`) пропускает дубликат того же `seq` повторно.  
  *Исправление:* сохранять и восстанавливать `document.activeElement` в `copyTextUniversal`; заменить `<` на `<=` в `App.tsx:484` при совпадении `sessionId`.

- **[P2] `FE-062` — `api/tauriBridge.ts:29`, `data/demoData.ts:28, 524, 561`, `api/client.ts:59, 70` — Мёртвые экспорты и артефакты**  
  *Причина:* `tauriDaemonHealth`, `DEMO_VOICE_DEFAULTS`, `DEMO_AUDIT`, `DEMO_MCP_SNIPPETS`, `setRemoteAuthToken`, `clearRemoteAuthToken` не используются в приложении (плюс в `demoData.ts:217,233` суффикс `(Demo Preview)` зашит прямо в заголовки встреч).  
  *Исправление:* очистить мёртвые экспорты; убрать `(Demo Preview)` из заголовков и показывать бейдж «Пример» на уровне UI.

---

### 3.5 `apps/desktop/src/components/TopHeader.tsx` и `CallegaLogo.tsx`

- **[P1] `FE-025` — `TopHeader.tsx:108-128, 139, 165, 177` — Смешение навигации и модальной кнопки, 5 `!`-хаков и малые цели клика (`28px`)**  
  *Причина:* «Настройки» открывает модальное окно (`SettingsDrawer`), но оформлена как вкладка навигации рядом с «Главная», а при входе в `MeetingDetailView` «Главная» всё ещё отмечена `aria-current="page"`. На 390px правые иконки сжимаются до `28×28px` (`!h-7 !w-7`), ниже нормы 40–44px.  
  *Исправление:* оставить в шапке логотип/«Главная» (с возвратом) + явную кнопку «Настройки» справа (с иконкой и текстом на `sm+`), убрать все `!`-префиксы после фикса `tokens.css`, увеличить интерактивные цели до `36×36px` (`40px` на узких экранах).

- **[P1] `FE-026` — `TopHeader.tsx:52, 160-172` — Статус подключения кодируется только цветом точки + утечка `callega-daemon`**  
  *Причина:* кнопка переподключения содержит только `7px` цветной кружок без текста/иконки состояния (`WCAG 1.4.1`, `DESIGN_SYSTEM.md:86`), а на 390px `title` недоступен; в `statusTitle` (`52`) зашито `callega-daemon`.  
  *Исправление:* для состояний `offline`/`connecting` показывать компактную пилюлю с иконкой (`WifiOff`/`Loader2`) и коротким текстом («Нет связи» / «Подключение…»), убрать `callega-daemon` из подсказки.

- **[P2] `FE-063` — `TopHeader.tsx:7, 80, 132-158` — Искажение пропорции логотипа (6%), неактивная кнопка диктовки в браузере и мёртвый `AppTab`**  
  *Причина:* `h-[15px] w-[24px]` (`80`) даёт пропорцию `1.60:1` вместо эталонных `432/254 = 1.70:1` (`DESIGN_SYSTEM.md:20`); вне Tauri кнопка `<Mic>` (`132-158`) постоянно disabled и занимает место на 390px; `export type AppTab = 'home'` (`7`) нигде не используется.  
  *Исправление:* задать `h-[16px] w-auto sm:h-[18px]` на `<CallegaLogo />`, скрывать кнопку диктовки при `!inTauri` (или показывать только когда доступна), удалить `AppTab`.

---

### 3.6 `apps/desktop/src/components/FarmWorkspace.tsx`

- **[P0] `FE-005` — `FarmWorkspace.tsx:661-668, 934-983` — Неисправленные P0 формы запуска встречи из Beginner Review**  
  *Причина:*  
  1. После успешного запуска (`667`) очищается `urlInput`, но **`launchMode` не сбрасывается в `'record_only'`** — следующая ссылка тихо запускает говорящего бота!  
  2. Режим `live_voice` (`662`) принудительно передаёт `activation_override: 'open'`, **игнорируя** настроенный у выбранного бота режим `По вызову` (`wake_phrase`)!  
  3. Кнопка запуска (`981`) всегда пишет «Записать» даже при `LIVE`; у кнопок `Транскрибация` / `LIVE` (`948-973`) нет `aria-pressed` (только `data-active`) и нет текстового пояснения, заговорит ли бот.  
  4. Кнопка не блокируется при `connectionMode === 'connecting'` (выдаёт ошибку при клике), а на 390px `.v2-cmd-bar` (`flex-wrap`, асимметричный padding `6px 6px 6px 14px`) ломает выравнивание второй строки.  
  *Исправление:* после успешного `onJoinMeeting` сбрасывать `setLaunchMode('record_only')`; для `live_voice` уважать профиль (`on_call` → `'wake_phrase'`, иначе `'open'`, либо явный подвыбор); добавить 1-строчное пояснение режима (13px), `aria-pressed`, динамическую подпись CTA («Подключить бота» / «Подключить с голосом», высота `40-44px`, full-width на 390px); при `connecting` дизейблить отправку с подписью «Подключаемся к службе…».

- **[P0] `FE-006` — `FarmWorkspace.tsx:1154-1168, 1357-1373` — Вложенные `<button>` внутри `<div role="button">` ломают клавиатурное управление**  
  *Причина:* карточки активных ботов и строки недавних записей имеют `role="button"` и `onKeyDown` без проверки `if (e.target !== e.currentTarget) return;`. Нажатие `Enter` или `Space` на кнопках `Настроить`, `Вывести`, `AI-сводка` или `ExportShareMenu` всплывает и открывает встречу вместо нужного действия (плюс невалидная ARIA-вложенность).  
  *Исправление:* использовать семантический `<article>` с растянутой основной кнопкой-ссылкой на заголовке (stretched-link pattern) и независимым блоком action-кнопок поверх (`relative z-10`).

- **[P1] `FE-027` — `FarmWorkspace.tsx:1153-1252` — Карточки активных ботов не показывают статус `joining` / `lobby` / `in_call`**  
  *Причина:* бот в лобби или на этапе подключения выглядит идентично боту в звонке (оба показывают `LIVE`/`Транскрибация` + тикающий таймер), нарушая `UI_UX_BEGINNER_REVIEW.md:30`.  
  *Исправление:* вывести явный бейдж состояния: `joining` → «Подключается…», `lobby` → «Ждёт в лобби», `in_call` → «В звонке», `leaving` → «Выходит…».

- **[P1] `FE-028` — `FarmWorkspace.tsx:1324-1448` — Недавние записи жёстко обрезаны на 12 штуках, нет поиска и пагинации**  
  *Причина:* `.slice(0, 12)` (`1339`) без кнопки «Показать все» и без поисковой строки (при этом `HistoryAuditView.tsx` с FTS5-поиском отключён и нигде не рендерится). Встречи старше 12-й полностью недоступны.  
  *Исправление:* добавить компактную строку поиска по истории (клиентская фильтрация + серверный `searchTranscripts` при `connected`) и кнопку «Показать ещё» / «Все записи ({recentMeetings.length})».

- **[P1] `FE-029` — `FarmWorkspace.tsx:341-346, 1073-1090` — Инлайн-тост уезжает за пределы экрана при прокрутке и имеет гонку таймера**  
  *Причина:* тост вставлен в поток между Hero-карточкой и списком встреч; при клике Copy/Export в «Недавних записях» пользователь его не видит. `setTimeout` не сохраняется в `ref` и не очищается при повторном вызове/unmount.  
  *Исправление:* вынести тост в фиксированный floating snackbar (внизу по центру, `z-45`, с плавной анимацией и очисткой `toastTimerRef`).

- **[P1] `FE-030` — `FarmWorkspace.tsx:765-885` — Мигание «Включить на ПК» при старте (`connectionMode === 'connecting'`)**  
  *Причина:* `showOnboarding` (`690`) сразу `true`, пока `syncFromDaemon()` ещё не ответил (`connecting`), и на `838` проверяется только `connectionMode === 'offline'`, поэтому на 200–500мс прыгает баннер «Шаг 1 · Включите распознавание речи».  
  *Исправление:* не рендерить онбординг-баннер, пока `connectionMode === 'connecting'` (показывать тонкий skeleton/индикатор проверки).

- **[P1] `FE-031` — `FarmWorkspace.tsx:1022-1055` — Чипы ботов не различают встроенного бота и Hermes MCP, нет индикации режима голоса**  
  *Причина:* все чипы выглядят одинаково; пользователь не понимает, какой бот встроенный, а какой требует Hermes.  
  *Исправление:* добавить компактную подпись/точку типа (`MCP` при `hermes_connected`) и короткий тултип с голосовым пресетом.

- **[P2] `FE-061` — `FarmWorkspace.tsx:1271, 1421` (и `MeetingDetailView.tsx:481, 609`) — Цветной Unicode-эмодзи `✨` нарушает монохромный бренд-стандарт**  
  *Причина:* на Windows 11 `✨` рендерится жёлтым цветным глифом, конфликтуя с `DESIGN_SYSTEM.md:11,14` и с `AiBriefingView.tsx:178`, где используется `<Sparkles />`.  
  *Исправление:* заменить все `✨` на `<Sparkles className="h-3.5 w-3.5" aria-hidden="true" />`.

- **[P2] `FE-064` — `FarmWorkspace.tsx:290-292, 310-311` — Мёртвые пропсы `onSaveServiceConfig` и `onInstallLocalStt`**  
  *Причина:* прокидываются из `App.tsx:1555,1557` и глушатся через `void`.  
  *Исправление:* удалить из `FarmWorkspaceProps` и вызова в `App.tsx`.

---

### 3.7 `apps/desktop/src/components/MeetingDetailView.tsx`

- **[P0] `FE-007` — `MeetingDetailView.tsx:862-894` — Нечитаемый `<select>` в тёмной теме Windows + сломанный `custom` пресет**  
  *Причина:*  
  1. `<select>` использует `bg-transparent` и светлый текст `--text-primary` без фона на `<option>` — в Windows WebView2/Chromium выпадающий список рисует белый текст на белом фоне.  
  2. `value={activePresetId === 'custom' ? 'on_call' : activePresetId}` (`883`) обманывает пользователя при кастомной конфигурации и **блокирует** выбор `on_call` (`onChange` не срабатывает, т.к. значение уже `'on_call'`).  
  *Исправление:* заменить нативный `<select>` на стилизованный theme-aware поповер/меню (или выставить `background-color: var(--bg-panel); color: var(--text-primary);` на `<option>` и добавить disabled-пункт `custom` → «Свой режим»).

- **[P0] `FE-008` — `MeetingDetailView.tsx:209-216, 853-936` (+ `voicePresets.ts:86-115`) — В «тихом» режиме доступен голосовой ввод + разная высота кнопок в composer**  
  *Причина:* `createQuietSecretaryConfig()` задаёт `output_enabled: true` (`voicePresets.ts:90`), поэтому даже в режиме «Транскрибация» поле «Сказать в звонок» активно и красная кнопка `MicOff` горит (прямое нарушение `UI_UX_BEGINNER_REVIEW.md:48,50`). К тому же из-за `FE-001` кнопка `MicOff` (`danger-icon h-9 w-9`, `925`) имеет высоту `32px`, а `Send` (`914`) — `36px`.  
  *Исправление:* при `activePresetId === 'quiet_secretary'` и `!effectiveOutputEnabled` показывать явный компактный баннер/переключатель «Тихий режим — бот не говорит» с кнопкой «Включить голос» вместо активного поля отправки; выровнять высоту всех элементов composer на `36px`.

- **[P1] `FE-032` — `MeetingDetailView.tsx:231-257, 768-780` — `userScrolledUp` / `searchOpen` / `transcriptQuery` не сбрасываются при смене встречи; кривое позиционирование «К новым репликам»**  
  *Причина:* `useEffect([meeting.id])` (`231-233`) сбрасывает только `confirmLeave`. Кнопка «К новым репликам» (`775`) использует `sticky bottom-3 left-1/2 -translate-x-1/2` внутри скролл-блока с padding — на узких экранах смещается и провоцирует горизонтальный скролл.  
  *Исправление:* сбрасывать `userScrolledUp`, `searchOpen`, `transcriptQuery`, `selectedFrame` на `[meeting.id]`; центрировать кнопку через `sticky bottom-3 mx-auto block w-fit` (без `left-1/2 -translate-x-1/2`).

- **[P1] `FE-033` — `MeetingDetailView.tsx:382-566, 646-659` — Перегруженная шапка на 390px и обрезанный тост в строке вкладок**  
  *Причина:* на 390px шапка переносится в 3–4 ряда (~180px sticky), съедая четверть экрана, а `toast` (`646-659`) зажат справа от 3 вкладок и обрезается `truncate` до пары букв. Кроме того, кнопка сверху называется `AI-сводка` (`481`), а вкладка под ней — `AI-брифинг` (`609`).  
  *Исправление:* на `<640px` свернуть второстепенные кнопки (`Поиск`, `Копировать`, `Настройки бота`) в компактную строку/меню; вынести тост в единый floating snackbar; унифицировать термин («Итоги» / «AI-сводка»).

- **[P1] `FE-034` — `MeetingDetailView.tsx:423-450` — В шапке нет статусов `joining` / `lobby` / `leaving`**  
  *Причина:* при `isActive === true` показывается только `LIVE` или `Транскрибация`, даже если бот ещё в лобби.  
  *Исправление:* отображать бейдж этапа подключения рядом с режимом (`Подключается…` / `Ждёт в лобби`).

- **[P1] `FE-035` — `MeetingDetailView.tsx:568-597` — Поиск по расшифровке не закрывается по `Escape`, не показывает число совпадений и не подсвечивает текст**  
  *Причина:* отсутствует `onKeyDown` для `Escape` и `<mark>`-подсветка найденных фрагментов; нет `Cmd/Ctrl+F` хоткея.  
  *Исправление:* добавить закрытие по `Escape`, бейдж `filteredUtterances.length / sortedUtterances.length`, подсветку совпадений и перехват `Ctrl/Cmd+F` на вкладке `transcript`.

- **[P1] `FE-036` — `MeetingDetailView.tsx:784-837, 938-968` — Лайтбокс слайда без `role="dialog"` / focus-trap / scroll-lock; нет превью изображений**  
  *Причина:* модалка `selectedFrame` (`939-967`) — обычный `<div>`, не блокирует Tab и прокрутку. Карточки слайдов показывают только текст `digest_text`/`file_path`.  
  *Исправление:* добавить `role="dialog" aria-modal="true"`, фокус-менеджмент и `overflow: hidden` на body; если демон отдаёт URL изображения кадра — рендерить `<img>` с `loading="lazy"` и fallback на дайджест.

- **[P2] `FE-065` — `MeetingDetailView.tsx:669-766` — Нет skeleton-загрузки, группировки подряд идущих реплик одного спикера и копирования одной реплики**  
  *Причина:* при открытии встречи из истории на долю секунды мелькает «В этой записи нет реплик» пока `onLoadTranscript` грузится; подряд идущие реплики дублируют аватар/имя спикера; нет hover-кнопки копирования отдельной цитаты.  
  *Исправление:* прокинуть `loadingTranscript` для skeleton-карточек, группировать последовательные реплики одного спикера в пределах 60с и добавить hover-кнопку «Копировать реплику».

---

### 3.8 `apps/desktop/src/components/AiBriefingView.tsx`

- **[P1] `FE-037` — `AiBriefingView.tsx:103-129` — Перегенерация сводки уничтожает текущий отчёт на время загрузки**  
  *Причина:* `if (generating) return <LoadingCard />` полностью размонтирует готовый отчёт при клике «Обновить». Если запрос упадёт по таймауту или ошибке, пользователь теряет контекст.  
  *Исправление:* показывать полноэкранный skeleton только при `generating && !summary`; при обновлении существующего отчёта показывать мягкий верхний progress-bar + `opacity-70` поверх текущего текста.

- **[P1] `FE-038` — `AiBriefingView.tsx:90-101, 286-293` — Тихий отказ при копировании и несогласованность с `ExportShareMenu`**  
  *Причина:* при `ok === false` (`95`) нет фидбэка; `setTimeout` не очищается при unmount; `ExportShareMenu` экспортирует транскрипт (и при пустых `utterances` всё равно вставляет пустой заголовок `## Расшифровка` в `exportShare.ts:154`), тогда как «Копировать отчёт» копирует только брифинг.  
  *Исправление:* показывать ошибку при `ok === false`; в `exportShare.ts:154` не добавлять секцию `## Расшифровка`, если `utterances.length === 0`.

- **[P2] `FE-066` — `AiBriefingView.tsx:443-495` — Неиспользуемое поле `item.source_utterance_id` в задачах**  
  *Причина:* бэкенд и `demoData.ts:383,390` отдают ссылку на исходную реплику, но UI её игнорирует.  
  *Исправление:* добавить кликабельную ссылку «К реплике» с переходом на вкладку `transcript` и скроллом к нужной реплике.

---

### 3.9 `apps/desktop/src/components/SettingsDrawer.tsx` (2 590 строк)

- **[P0] `FE-009` — `SettingsDrawer.tsx:324-334` — Фоновое обновление `serviceConfig` затирает несохранённый ввод пользователя**  
  *Причина:* `useEffect(() => { setDraft(serviceConfig); ... }, [serviceConfig])` при любом ресинке демона (например WS-реконнект) молча перезаписывает `draft`, уничтожая вводимый API-ключ или URL.  
  *Исправление:* синхронизировать `draft` с `serviceConfig` только при открытии окна (`open: false → true`) или когда `!isConfigDirty`; если форма грязная — показать ненавязчивый баннер «Конфигурация обновилась — Обновить поля».

- **[P0] `FE-010` — `SettingsDrawer.tsx:457-512, 1041-1063, 1077-1104` — Закрытие теряет несохранённые изменения + неполный WAI-ARIA Tabs**  
  *Причина:* клик по фону (`1044`), крестику (`1058`) или `Escape` (`477`) закрывает настройки даже при `isConfigDirty === true` без подтверждения (`UI_UX_BEGINNER_REVIEW.md:58`). Кроме того, `role="tablist"` (`1077`) не поддерживает переключение вкладок стрелками (`ArrowUp`/`ArrowDown`/`ArrowLeft`/`ArrowRight`), а фокус при открытии падает на кнопку «Закрыть» вместо заголовка/панели.  
  *Исправление:* при `isConfigDirty` перехватывать закрытие inline-подтверждением («Есть несохранённые изменения: Применить / Отбросить / Остаться»); добавить клавиатурную навигацию по вкладкам.

- **[P0] `FE-011` — `SettingsDrawer.tsx:631-669` — Выбор STT-модели побочно сохраняет чужие несохранённые черновики**  
  *Причина:* `handleSelectSttModel` берёт текущий `draft` (содержащий, например, недописанный LLM API-ключ на вкладке «Система») и отправляет его целиком в `onSaveServiceConfig(nextDraft)`.  
  *Исправление:* строить патч от сохранённого `serviceConfig` (меняя только `stt.mode` и `stt.model`), а в `draft` обновлять только `draft.stt`, не трогая остальные поля.

- **[P0] `FE-012` — `SettingsDrawer.tsx:2488-2540` — Конфликтующий дубликат `STT Endpoint` в «Расширенных» и жёсткий `includeTts=true`**  
  *Причина:* поле `STT Endpoint (ручной)` (`2493-2507`) в «Система → Расширенные» редактирует `draft.stt.endpoint`, не переводя `draft.stt.mode` в `'manual'` (может сломать `cloud_api` endpoint или быть проигнорировано в `local_one_click`). Кнопка «Запустить Docker-стек» (`2532`) передаёт `handleInstallSpeech(true)` (всегда включает TTS, вопреки `UI_UX_BEGINNER_REVIEW.md:59`).  
  *Исправление:* убрать дублирующее поле STT Endpoint из «Система» (оно уже есть в «Речь → Свой сервер»); разделить установку «Только распознавание (STT)» (`false`) и «+ Синтез голоса (TTS)» (`true`).

- **[P1] `FE-039` — `SettingsDrawer.tsx:350-371, 430-450` — Лишние переподписки `listenIslandState` и перезапросы Tailscale при смене STT-модели**  
  *Причина:* `loadSttCatalog` зависит от `serviceConfig.stt.model`, и стоит в deps эффекта (`450`), который также вызывает `loadTailscaleStatus()` и подписывается на `listenIslandState`.  
  *Исправление:* разнести `loadSttCatalog`, `loadTailscaleStatus` и `listenIslandState` в три независимых эффекта (загружать Tailscale лениво при открытии вкладки `'remote'`).

- **[P1] `FE-040` — `SettingsDrawer.tsx:351-360, 684-698, 1231-1433, 2169-2185` — Ложноположительные зелёные статусы в офлайне и для LLM**  
  *Причина:*  
  1. В офлайне `loadSttCatalog` подставляет `DEMO_STT_MODELS_CATALOG`, показывая зелёную плашку «Активна» и «Vulkan» на модели `gigaam-v4`, хотя связи с демоном нет! Клик «Скачать» в офлайне имитирует скачивание «(демо)» даже вне Demo Preview.  
  2. В «AI-брифинг и LLM API» (`2173-2177`) точка зелёная всегда, когда `endpoint` содержит `127.0.0.1` — даже если на `127.0.0.1:8000` ничего не запущено!  
  *Исправление:* в офлайне (вне Demo Preview) показывать состояние «Нет связи со службой — статус моделей неизвестен» и блокировать кнопки «Скачать/Удалить»; для локального LLM показывать нейтральный статус «Локальный адрес (не проверен)» вместо зелёного.

- **[P1] `FE-041` — `SettingsDrawer.tsx:1646-1662` — Захват горячей клавиши использует `autoFocus` на `<div tabIndex={0}>`**  
  *Причина:* React не гарантирует фокусировку не-формовых `<div>` через `autoFocus`; при потере фокуса нажатие комбинации срабатывает как системный/браузерный шорткат вместо записи.  
  *Исправление:* повесить `ref` и вызывать `hotkeyBoxRef.current?.focus()` в `useEffect([capturingHotkey])`, либо использовать `<button>` / `<input readOnly>`.

- **[P1] `FE-042-SD` — `SettingsDrawer.tsx:2367-2430` — В блоке Hermes MCP сырой английский статус и нет `try/catch` / спиннера**  
  *Причина:* выводится `${b.server_name} (${b.status})` (`2394`) вместо локализованного `hermesBindingStatusVisual`; клики `onRefreshHermesStatus` (`2369`) и `onRevokeHermesBinding` (`2402`) не обрабатывают ошибки и не показывают загрузку.  
  *Исправление:* локализовать статусы через `hermesBindingStatusVisual`, добавить локальный `hermesBusy`/`hermesError` с `try/catch`.

- **[P1] `FE-043-SD` — `SettingsDrawer.tsx:1578-1592, 1951-1968, 2072-2090, 2545-2560` — Пропуски UX в формах Cloud STT, QR и `notice`**  
  *Причина:*  
  1. У поля Cloud STT `API Key` (`1579`) нет кнопки показать/скрыть ключ (в отличие от LLM `2308`), и не делается `.trim()`.  
  2. Если `pairingUrl` / `tailscaleShareUrl` > 271 байта, `encodeQrMatrix` возвращает `null` (`qrSvg.ts:112`), и QR-блок просто пропадает без объяснения.  
  3. Плашка `notice` (`2545`) лежит в самом низу прокручиваемой области — при действиях наверху она уходит за нижний край экрана.  
  *Исправление:* добавить `<Eye>/<EyeOff>` к Cloud STT ключу; показывать фолбэк-сообщение при `qrMatrix === null`; закрепить `notice` над футером (вне скролла).

- **[P2] `FE-067` — `SettingsDrawer.tsx:221-245` — 4 мёртвых пропса, в т.ч. `dictationPrereqs` (чек-лист микрофона/STT не выведен)**  
  *Причина:* `profiles`, `dictationPrereqs`, `onOpenMicSettings`, `onOpenProfiles` прокидываются, но заглушены `void`. При этом чек-лист готовности диктовки (микрофон + STT + кнопка «Настройки микрофона Windows») требовался в `UI_UX_BEGINNER_REVIEW.md:75`.  
  *Исправление:* вывести компактный блок проверки готовности (`dictationPrereqs` + `onOpenMicSettings`) на вкладке «Диктовка», а лишние `profiles`/`onOpenProfiles` удалить.

- **[P2] `FE-068` — `SettingsDrawer.tsx:1-2590` — Монолит на 2 590 строк**  
  *Причина:* 4 независимые вкладки и ~30 `useState` в одном файле замедляют рендер и усложняют поддержку.  
  *Исправление:* разбить на `components/settings/{SpeechTab,DictationTab,RemoteTab,SystemTab}.tsx`.

---

### 3.10 `apps/desktop/src/components/BotCreatorModal.tsx`

- **[P1] `FE-044-BC` — `BotCreatorModal.tsx:377-379` — Утечка аватар-преференсов в `localStorage` при ошибке создания**  
  *Причина:* `setBotAvatarOverride(newId, ...)` вызывается **до** `await onSaveProfile(profile, true)`. При ошибке API запись остаётся в `localStorage` навсегда.  
  *Исправление:* вызывать `setBotAvatarOverride` строго после успешного `await onSaveProfile(...)`.

- **[P1] `FE-045-BC` — `BotCreatorModal.tsx:287-307, 408-411` — Нет focus-trap, return-focus и `dvh` на мобильных**  
  *Причина:* модалка помечена `role="dialog" aria-modal="true"`, но Tab уходит на фон за модалкой, фокус не возвращается на `+ Новый бот`, а `max-h-[92vh]` (`411`) на мобильном PWA обрезает футер.  
  *Исправление:* вынести общий хук `useModalDialog` (focus-trap, возврат фокуса, `Escape` с защитой от закрытия во время `genSaving`), заменить `92vh` на `92dvh`.

- **[P1] `FE-046-BC` — `BotCreatorModal.tsx:58-177, 579-636` — Нередактируемые и рассинхронизированные `wakePhrases`**  
  *Причина:* при редактировании имени нового бота (например «Максим») в архетипе «Техлид» фразы вызова остаются зашитыми `['Техлид', 'Архитектор']` и отображаются как статичные чипы без возможности правки.  
  *Исправление:* синхронизировать первую фразу вызова с `suggestWakePhrase(trimmedName)` (если пользователь изменил имя) и дать возможность редактировать/удалять фразы прямо в модалке.

- **[P2] `FE-069` — `BotCreatorModal.tsx:486-491` — Обрезка описаний архетипов (`truncate`)**  
  *Причина:* однострочный `truncate` обрезает русские описания в 2-колоночной сетке на 600px.  
  *Исправление:* заменить `truncate` на `line-clamp-2 leading-snug`.

---

### 3.11 `apps/desktop/src/components/BotSettingsModal.tsx`

- **[P0] `FE-013` — `BotSettingsModal.tsx:93-112, 158-167` — Немедленная мутация аватара мимо «Сохранить/Закрыть» + потеря несохранённого черновика**  
  *Причина:* `applyAvatarOverride` (`158-167`) сразу пишет в `localStorage` — кнопка «Закрыть» / `Escape` не отменяет смену аватара, зато молча уничтожает несохранённые правки имени/инструкций/голоса. А фоновое изменение `profile_revision` перезаписывает `draft` (`96-112`).  
  *Исправление:* держать `avatarShape`/`avatarSeed` только в локальном состоянии до `handleSave` (применять `setBotAvatarOverride` после успешного `onSaveProfile`); добавить dirty-флаг с предупреждением при закрытии.

- **[P1] `FE-042` — `BotSettingsModal.tsx:84, 242-246, 500-614` — Пропущенные P1 по Hermes: права доступа, дисклеймер, мульти-цели и английские статусы**  
  *Причина:* `selectedScopes` захардкожен `['read','join']` (невозможно выдать/отозвать `speak`/`screen`/`summary` из `HERMES_SCOPE_CATALOG`); нет предупреждения о правах внешнего Hermes (`UI_UX_BEGINNER_REVIEW.md:57`); `targets[0]` берётся вслепую; `activeBinding.status` (`550`) выводится на английском (`configured`/`connected`), а `onRefreshHermesStatus` (`524`) без спиннера и `try/catch`.  
  *Исправление:* подключить `HERMES_SCOPE_CATALOG` (раскрываемый блок «Права доступа»), добавить текст-дисклеймер перед кнопкой подключения, `<select>` при `targets.length > 1`, локализацию через `hermesBindingStatusVisual` и `try/catch` + спиннер на обновлении.

- **[P1] `FE-047` — `BotSettingsModal.tsx:114-129, 751-806` — Нет focus-trap / return-focus + переполнение футера на 390px при `confirmDelete`**  
  *Причина:* отсутствует ловушка фокуса; в футере (`752`) при клике «Удалить» в одну непереносимую строку встают 5 элементов (`Удалить бота?`, `Удалить`, `Отмена`, `Закрыть`, `Сохранить`), выходя за пределы `390px`.  
  *Исправление:* подключить `useModalDialog`; при `confirmDelete === true` скрывать правые кнопки «Закрыть/Сохранить» (либо делать `flex-wrap`).

- **[P2] `FE-070` — `BotSettingsModal.tsx:683-707` — Сырое текстовое поле `Голос TTS` (`ru_m5`) и отсутствие валидации пустого системного имени**  
  *Причина:* новичок не знает кодов голосов вроде `ru_m5` (`UI_UX_BEGINNER_REVIEW.md:56`); очистка поля `draft.name` допускает отправку пустого slug.  
  *Исправление:* предложить выпадающий список/пресеты голосов с понятными названиями (и вариантом «Свой ID»), проверять непустоту `draft.name`.

---

### 3.12 `apps/desktop/src/components/VoiceModeEditor.tsx` и `utils/voicePresets.ts`

- **[P1] `FE-043` — `VoiceModeEditor.tsx:49, 174, 386-415, 517, 562, 591, 662-716, 780-805` + `voicePresets.ts:806-835` — Массивная утечка инженерного жаргона и кодов `409`**  
  *Причина:* пользователь видит «Voice Mode v1», «команды say», «floor control», «(wake_phrase)», «Barge-in», «Backchannel», «Cross-talk: strict (read-only в v1)», «reasoning (thinking)», «stream_tts», «End-of-Turn», `semantic`/`silence`, «Токен-ведро», «(409 floor_busy)».  
  *Исправление:* переписать микрокопирайт на чистый русский язык («Голосовой режим», «Перебивание речью», «Игнорировать короткие «угу/ага»», «Пауза конца фразы», «Лимит ответов»); убрать `(409 ...)` из `formatConflictError`.

- **[P1] `FE-044` — `VoiceModeEditor.tsx:202-242, 455-466, 625-657, 721-912` — Сломанный ввод чисел (Backspace «дерется» с полем) + мелкий шрифт `10px` и неполный `radiogroup`**  
  *Причина:* выражения вроде `Number(e.target.value) || 8` мгновенно подставляют минимум при попытке стереть цифру; у `role="radiogroup"` нет roving `tabIndex` и стрелок; примеры пресетов имеют `text-[10px]` (`234`), что нечитаемо (`UI_UX_BEGINNER_REVIEW.md:66`).  
  *Исправление:* использовать локальные строковые буферы или клампить значение на `onBlur`; поднять текст описаний до `12px–13px`; добавить стрелочную навигацию по пресетам; заменить сырые `<input type="checkbox" className="accent-current">` на `.v2-toggle`.

- **[P2] `FE-071-VM` — `VoiceModeEditor.tsx:543, 106-114` — Статический `name="barge-in-sensitivity"` и добавление невалидных wake-фраз без превентивной проверки**  
  *Причина:* общий `name` радиокнопок конфликтует при двух инстансах; `handleAddPhrase` добавляет дубликаты и запрещённые слова (`коллега`, `бот`), показывая красную ошибку уже постфактум.  
  *Исправление:* использовать `useId()` для `name` радиогруппы; валидировать введённую фразу до добавления с inline-подсказкой под инпутом.

---

### 3.13 `apps/desktop/src/components/DynamicIslandView.tsx`

- **[P0] `FE-014` — `DynamicIslandView.tsx:177-202` — Остров всегда запрашивает транскрипт для `activeBots[0]`, игнорируя `selectedBotId`**  
  *Причина:* строка 192 жёстко берёт `const target = activeBots[0]`. При переключении чипа на 2-го или 3-го бота (`416`) его последняя реплика не подгружается, если не пришло новое WS-событие.  
  *Исправление:* хранить `selectedBotIdRef` и запрашивать `getTranscript` для `selectedBotIdRef.current ?? activeBots[0].id` (плюс подгружать при клике на чип бота).

- **[P0] `FE-015` — `DynamicIslandView.tsx:148-167, 234-244` — Рассинхрон режима `dictating` с размером окна Tauri + отсутствие `seq`-фильтрации**  
  *Причина:* `effectiveMode` (`234`) локально переключается в `'dictating'`, но не вызывает `islandSetMode('dictating')`, а по завершении диктовки может вернуть `'expanded'` в окне размера `'collapsed'`, обрезая интерфейс. Слушатель `listenDictationState` (`156-164`) не фильтрует устаревшие `seq` / чужие `sessionId`.  
  *Исправление:* синхронизировать переход `isDictating` с `islandSetMode` в эффекте и добавить `seq`/`sessionId`-защиту аналогично `App.tsx`.

- **[P1] `FE-048` — `DynamicIslandView.tsx:331-342, 526-537` — Вывод бота из живого звонка в 1 клик без подтверждения**  
  *Причина:* красная кнопка `Square` (28×28px) стоит рядом с `Eye`/`Copy`/`Mic` и мгновенно вызывает `leaveMeeting` без подтверждения.  
  *Исправление:* добавить 2-ступенчатое inline-подтверждение (`Выйти?` / `Отмена`, автосброс через 3с) как в `FarmWorkspace`/`MeetingDetailView`.

- **[P1] `FE-049` — `DynamicIslandView.tsx:355-365, 408-433` — Недоступная пилюля диктовки (нет клавиатуры и кнопки отмены) + одинаковые названия чипов ботов**  
  *Причина:* пилюля диктовки — `<div onClick>` без `tabIndex`/`onKeyDown`, а отмена спрятана на ПКМ (`onContextMenu`, `360`). В раскрытом виде чипы показывают `platformDisplayName(bot.platform)` (`428`) вместо имени бота (2 бота в Google Meet неразличимы!), а >3 ботов обрезаются `slice(0, 3)` без `+N`.  
  *Исправление:* использовать `<button>` + явную мини-кнопку `X` для отмены диктовки; выводить `label` (имя бота) в чипе и бейдж `+N` при `bots.length > 3`.

- **[P1] `FE-050-DI` — `DynamicIslandView.tsx:208-220` — Избыточный 4-секундный REST-поллинг поверх открытого WS без `noteDaemonEpoch`**  
  *Причина:* остров держит второй WS и при этом каждые 4 секунды дёргает `getFarmStatus` + `listBots` + `getTranscript`, даже когда WS подключён; при рестарте демона `daemon_epoch` не отслеживается.  
  *Исправление:* переводить поллинг в fallback (например раз в 15с или только при `wsState !== 'connected'`) и подключить `onResyncNeeded`.

- **[P2] `FE-072` — `DynamicIslandView.tsx:372, 566-571` — Обрезка длинного имени в свёрнутой пилюле + «Вставляю…» при выключенном `autoPaste`**  
  *Причина:* в свёрнутой пилюле нет `truncate max-w-[115px]` на имени единственного бота; в `copying` всегда написано «Вставляю…» независимо от `autoPaste`.  
  *Исправление:* добавить `min-w-0 truncate` и сохранять `autoPaste` из `dictationGet()` для корректного текста «Копирую…» / «Вставляю…».

---

### 3.14 `apps/desktop/src/components/DictationWidget.tsx`

- **[P1] `FE-051` — `DictationWidget.tsx:71-81, 277-287` — Виджет диктовки прячется под `SettingsDrawer` (`z-40 < z-50`), перекрывает composer встречи и ведёт на неверную вкладку**  
  *Причина:*  
  1. При клике «Попробовать» внутри `SettingsDrawer` (`z-50`) виджет диктовки (`z-40`) оказывается **под** затемнённым бэкдропом!  
  2. В `MeetingDetailView` позиция `right-4 bottom-4` перекрывает кнопки `Send` и `MicOff`.  
  3. Ошибка `stt_unavailable` (`277-287`) вызывает `onOpenSettings()` → `openSettingsTab('dictation')` (`App.tsx:1615`), хотя STT настраивается на вкладке `'speech'`!  
  4. Тень `0 12px 32px rgba(0,0,0,0.5)` (`78`) захардкожена для тёмной темы.  
  *Исправление:* поднять до `z-[55]` (или рендерить над `SettingsDrawer`), смещать вверх (`bottom-16`) при `detailViewOpen`, завести отдельный колбэк `onOpenSpeechSettings={() => openSettingsTab('speech')}` для `stt_*` ошибок, заменить тень на `var(--shadow-card)`.

---

### 3.15 `apps/desktop/src/components/ExportShareMenu.tsx` и `utils/exportShare.ts`

- **[P1] `FE-052-EX` — `ExportShareMenu.tsx:82-127, 149-220` — Обрезка меню снизу, отсутствие `catch` при ленивой загрузке, хардкод тени и отсутствие стрелок**  
  *Причина:* меню всегда открывается вниз (`top-full`), обрезаясь у нижних карточек «Недавних записей» или внутри `overflow-hidden`; `runAction` без `catch` даёт unhandled rejection при сбое `onLoadUtterances`; `0 12px 32px rgba(0,0,0,0.45)` (`155`) не адаптирован под светлую тему; нет `ArrowDown/ArrowUp` навигации.  
  *Исправление:* определять `getBoundingClientRect()` и переворачивать вверх (`bottom-full mb-1.5`) при нехватке места снизу (или использовать портал); добавить `catch` с `onFeedback('Не удалось загрузить расшифровку')`; заменить тень на `var(--shadow-card)`; добавить `ArrowDown`/`ArrowUp` фокус по `menuitem`.

- **[P2] `FE-073` — `utils/exportShare.ts:205-221` — `window.open` в Tauri WebView2 + отсутствие фидбэка при сбое копирования**  
  *Причина:* в десктопном Tauri `window.open('https://claude.ai/new', '_blank')` может открыться внутри WebView вместо системного браузера; если `copied === false`, пользователь всё равно видит «текст скопирован».  
  *Исправление:* проверять `res.copied` в тосте; в Tauri-сборке открывать внешние ссылки через плагин/команду системного браузера (с fallback на `window.open`).

---

### 3.16 `apps/desktop/src/components/BotAvatar.tsx`, `utils/botAvatar.ts`, `utils/audioFeedback.ts`, `utils/dictationHotkeys.ts`, `utils/qrSvg.ts`, `utils/urlValidation.ts`

- **[P2] `FE-074-AV` — `BotAvatar.tsx:279-292, 317` + `utils/botAvatar.ts:70-92` — N глобальных слушателей и N `JSON.parse(localStorage)` на каждый аватар**  
  *Причина:* каждый из ~15 аватаров на странице вешает 2 `window` listener'а и заново парсит `localStorage` при каждом обновлении. При заданном `title` отсутствует `role="img" aria-label={title}`.  
  *Исправление:* кэшировать `BotAvatarPrefsMap` в памяти модуля с одним подписочным store (`useSyncExternalStore`) и добавить `role="img" aria-label={title}`.

- **[P2] `FE-075` — `utils/dictationHotkeys.ts:85-103` — Разрешает `Shift+<буква>` в качестве глобального хоткея**  
  *Причина:* `if (mods.length === 0)` пропускает одиночный `Shift` с обычной буквой (`Shift+D`), что сломает ввод заглавных букв во всей Windows!  
  *Исправление:* требовать `Ctrl`, `Alt` или `Super` для обычных клавиш (одиночный `Shift` разрешать только с `F1–F12` или запретить вовсе).

- **[P2] `FE-076` — `utils/audioFeedback.ts:21-59` & `utils/qrSvg.ts:238-262` — Создание нового `AudioContext` на каждый звук; фиксированная маска QR `0`**  
  *Причина:* `new AudioCtx()` создаётся и закрывается при каждом сигнале (лимит контекстов в Chromium); `qrSvg.ts` всегда использует маску `0` без оценки penalty score (снижает читаемость плотных QR v8–v10).  
  *Исправление:* переиспользовать ленивый синглтон `AudioContext` (с `resume()` при `suspended`); при желании добавить выбор оптимальной маски QR `0..7`. *(Примечание: `utils/urlValidation.ts` чист, строгий allowlist и русские тексты ошибок корректны.)*

---

### 3.17 Мёртвые / дублирующие компоненты (`BotProfilesView.tsx` и `HistoryAuditView.tsx`)

- **[P1] `FE-050` — `components/BotProfilesView.tsx:1-955` — 955 строк 100% мёртвого дублирующего кода**  
  *Причина:* компонент нигде не импортируется (подтверждено ripgrep). При этом он дублирует `BotCreatorModal.tsx` и содержит устаревшую бажную копию `BOT_ARCHETYPES` с запрещёнными wake-словами `'коллега'`, `'callega'`, `'ассистент'` (`95, 109, 205, 212`), а также 4 заглушенных пропса (`236-251`).  
  *Исправление:* удалить `BotProfilesView.tsx` полностью (вся функциональность создания/настройки ботов живёт в `FarmWorkspace` + `BotCreatorModal` + `BotSettingsModal`).

- **[P1] `FE-051-ORPHAN` — `components/HistoryAuditView.tsx:1-456` — 456 строк мёртвого кода, содержащего единственную реализацию FTS5-поиска, аудита и MCP-сниппетов**  
  *Причина:* компонент нигде не рендерится, из-за чего функциональность глобального FTS5-поиска по транскриптам (`searchTranscripts`), просмотра журнала действий (`listAudit`) и копирования MCP-сниппетов (`getMcpSnippets` для Claude Desktop / Cursor / Hermes) полностью пропала из UI.  
  *Исправление:* перенести FTS5-поиск и полную историю в `FarmWorkspace` (Лейн 3), MCP-сниппеты — в свёрнутый блок «Для разработчиков (MCP)» в `SettingsDrawer → Система` (Лейн 5), после чего удалить `HistoryAuditView.tsx`.

---

### 3.18 Возможности полировки уровня Claude / Linear / Granola (сводка P2-улучшений)

- **[P2] `FE-074` — Плавные микровзаимодействия и переходы:** добавить 160–200ms fade/slide/scale анимации появления для `SettingsDrawer`, `BotSettingsModal`, `BotCreatorModal`, `ExportShareMenu`, `DictationWidget` (с учётом `prefers-reduced-motion`).
- **[P2] `FE-077` (дополняет `FE-060`) — Живое аудио-присутствие:** запитать `audio_levels` из WS в пульсирующее кольцо/эквалайзер вокруг `BotAvatar` активных встреч и в шапке `MeetingDetailView`.
- **[P2] `FE-078` — Глобальные горячие клавиши:** `Ctrl/Cmd+K` (фокус на поле ссылки или поиск встреч), `Ctrl/Cmd+,` (открыть Настройки), `Ctrl/Cmd+F` внутри `MeetingDetailView` (поиск по расшифровке), `Escape` (закрыть поиск / вернуться на Главную).
- **[P2] `FE-079` — Skeleton-загрузка и эргономика транскрипта:** скелетоны при загрузке транскрипта/сводки, группировка реплик одного спикера, hover-копирование отдельной реплики, прыжок от задачи в AI-сводке к исходной реплике (`source_utterance_id`).

---

## 4. План параллельной реализации (5 непересекающихся треков / lanes)

Каждый файл в `apps/desktop/` принадлежит **ровно одному** треку — можно запускать до 5 параллельных исполнителей без merge-конфликтов. Контрактные пропсы между треком 2 (`App.tsx`) и треками 1/3/4/5 фиксируются заранее (опциональные пропсы с дефолтами).

| Трек | Зона ответственности | Монопольное владение файлами | Закрываемые дефекты |
|---|---|---|---|
| **Lane 1: Design System, CSS Cascade & Chrome** | Слои Tailwind v4 (`@layer base/components`), WCAG-фокус, `prefers-reduced-motion`, токены, `TopHeader`, логотип, оптимизация `BotAvatar` | `apps/desktop/index.html`<br>`apps/desktop/src/main.tsx`<br>`apps/desktop/src/styles/tokens.css`<br>`apps/desktop/src/components/TopHeader.tsx`<br>`apps/desktop/src/components/CallegaLogo.tsx`<br>`apps/desktop/src/components/BotAvatar.tsx`<br>`apps/desktop/src/utils/botAvatar.ts` | `FE-001`, `FE-016`, `FE-017`, `FE-018`, `FE-025`, `FE-026`, `FE-053`, `FE-054`, `FE-055`, `FE-056`, `FE-057`, `FE-058`, `FE-063`, `FE-074`, `FE-074-AV` |
| **Lane 2: State Engine, WS/REST Sync & API Client** | Гонки WS/REST, строгая изоляция Demo↔Live, `CallegaEventStream.reconnectNow`, таймауты, коды ошибок диктовки, `audio_levels`, горячие клавиши диктовки, `AudioContext` | `apps/desktop/src/App.tsx`<br>`apps/desktop/src/api/client.ts`<br>`apps/desktop/src/api/tauriBridge.ts`<br>`apps/desktop/src/api/types.ts`<br>`apps/desktop/src/data/demoData.ts`<br>`apps/desktop/src/utils/audioFeedback.ts`<br>`apps/desktop/src/utils/dictationHotkeys.ts`<br>`apps/desktop/src/utils/urlValidation.ts` | `FE-002`, `FE-003`, `FE-004`, `FE-019`, `FE-020`, `FE-021`, `FE-022`, `FE-023`, `FE-024`, `FE-025-API`, `FE-026-API`, `FE-059`, `FE-060`, `FE-061-API`, `FE-062`, `FE-075`, `FE-076`, `FE-077` |
| **Lane 3: Home Workspace, Meeting Detail, AI Briefing & Export** | Форма запуска (сброс в тихий режим, уважение `wake_phrase`), доступные карточки, статусы `joining/lobby`, поиск+пагинация истории, фикс `<select>`/`quiet_secretary` в `MeetingDetailView`, `AiBriefingView`, `ExportShareMenu`, удаление `HistoryAuditView.tsx` | `apps/desktop/src/components/FarmWorkspace.tsx`<br>`apps/desktop/src/components/MeetingDetailView.tsx`<br>`apps/desktop/src/components/AiBriefingView.tsx`<br>`apps/desktop/src/components/ExportShareMenu.tsx`<br>`apps/desktop/src/components/HistoryAuditView.tsx` *(удалить)*<br>`apps/desktop/src/utils/exportShare.ts` | `FE-005`, `FE-006`, `FE-007`, `FE-008`, `FE-027`, `FE-028`, `FE-029`, `FE-030`, `FE-031`, `FE-032`, `FE-033`, `FE-034`, `FE-035`, `FE-036`, `FE-037`, `FE-038`, `FE-051-ORPHAN`, `FE-052-EX`, `FE-061`, `FE-064`, `FE-065`, `FE-066`, `FE-073`, `FE-078`, `FE-079` |
| **Lane 4: Bot Creation, Bot Settings & Voice Mode** | Удаление orphan `BotProfilesView.tsx`, фокус-трап и dirty-guard в `BotCreatorModal`/`BotSettingsModal`, стадийное сохранение аватара, права Hermes (`HERMES_SCOPE_CATALOG`), чистый русский микрокопирайт и фикс числовых полей в `VoiceModeEditor` | `apps/desktop/src/components/BotCreatorModal.tsx`<br>`apps/desktop/src/components/BotSettingsModal.tsx`<br>`apps/desktop/src/components/VoiceModeEditor.tsx`<br>`apps/desktop/src/components/BotProfilesView.tsx` *(удалить)*<br>`apps/desktop/src/utils/voicePresets.ts` | `FE-013`, `FE-042`, `FE-043`, `FE-044`, `FE-044-BC`, `FE-045-BC`, `FE-046-BC`, `FE-047`, `FE-050`, `FE-069`, `FE-070`, `FE-071-VM` |
| **Lane 5: Settings Shell, Dictation Widget & Dynamic Island** | Декомпозиция `SettingsDrawer` на 4 вкладки, защита `draft` и dirty-close, удаление дубля STT Endpoint, чек-лист `dictationPrereqs`, `z-[55]` и вкладка `'speech'` для `DictationWidget`, фиксы `DynamicIslandView` (`selectedBotId`, resize, confirm-leave) | `apps/desktop/src/components/SettingsDrawer.tsx`<br>`apps/desktop/src/components/settings/*` *(новые)*<br>`apps/desktop/src/components/DictationWidget.tsx`<br>`apps/desktop/src/components/DynamicIslandView.tsx`<br>`apps/desktop/src/utils/qrSvg.ts` | `FE-009`, `FE-010`, `FE-011`, `FE-012`, `FE-014`, `FE-015`, `FE-039`, `FE-040`, `FE-041`, `FE-042-SD`, `FE-043-SD`, `FE-048`, `FE-049`, `FE-050-DI`, `FE-051`, `FE-067`, `FE-068`, `FE-072` |

### Межтрековый контракт (минимальные стыки)
1. **Lane 1 → Lanes 3/4/5:** новые CSS-переменные (`--focus-ring`, `--shadow-card`) и `@layer components` сохраняют все существующие имена классов (`.icon-btn`, `.danger-icon`, `.v2-*`, `.v3-*`, `.v4-*`), так что остальные треки не ломаются.
2. **Lane 2 → Lane 3:** опциональные пропсы в `FarmWorkspace`/`MeetingDetailView`: `loadingMeetingId?: string | null`, `audioLevelsByMeeting?: Record<string, SpeakerLevel[]>`, `onSearchTranscripts?: (q: string) => Promise<TranscriptSearchHit[]>`.
3. **Lane 2 → Lane 5:** опциональный проп `onOpenSpeechSettings?: () => void` и `detailViewOpen?: boolean` для `DictationWidget`; `onLoadMcpSnippets?: () => Promise<McpSnippetsResponse>` для `SettingsDrawer`.

---

## 5. Чек-лист покрытия аудита (30/30 файлов прочитано и проверено)

- `apps/desktop/index.html` (32 стр.)
- `apps/desktop/src/main.tsx` (54 стр.)
- `apps/desktop/src/App.tsx` (1 622 стр.)
- `apps/desktop/src/styles/tokens.css` (1 257 стр.)
- `apps/desktop/src/api/client.ts` (836 стр.)
- `apps/desktop/src/api/tauriBridge.ts` (242 стр.)
- `apps/desktop/src/api/types.ts` (810 стр.)
- `apps/desktop/src/data/demoData.ts` (611 стр.)
- `apps/desktop/src/utils/voicePresets.ts` (835 стр.)
- `apps/desktop/src/utils/exportShare.ts` (221 стр.)
- `apps/desktop/src/utils/botAvatar.ts` (177 стр.)
- `apps/desktop/src/utils/qrSvg.ts` (285 стр.)
- `apps/desktop/src/utils/audioFeedback.ts` (77 стр.)
- `apps/desktop/src/utils/dictationHotkeys.ts` (175 стр.)
- `apps/desktop/src/utils/urlValidation.ts` (141 стр.)
- `apps/desktop/src/components/TopHeader.tsx` (192 стр.)
- `apps/desktop/src/components/CallegaLogo.tsx` (23 стр.)
- `apps/desktop/src/components/BotAvatar.tsx` (341 стр.)
- `apps/desktop/src/components/FarmWorkspace.tsx` (1 483 стр.)
- `apps/desktop/src/components/MeetingDetailView.tsx` (971 стр.)
- `apps/desktop/src/components/AiBriefingView.tsx` (528 стр.)
- `apps/desktop/src/components/BotCreatorModal.tsx` (678 стр.)
- `apps/desktop/src/components/BotSettingsModal.tsx` (811 стр.)
- `apps/desktop/src/components/BotProfilesView.tsx` (955 стр. — **orphan**)  
- `apps/desktop/src/components/VoiceModeEditor.tsx` (920 стр.)
- `apps/desktop/src/components/SettingsDrawer.tsx` (2 590 стр.)
- `apps/desktop/src/components/DynamicIslandView.tsx` (592 стр.)
- `apps/desktop/src/components/DictationWidget.tsx` (313 стр.)
- `apps/desktop/src/components/ExportShareMenu.tsx` (223 стр.)
- `apps/desktop/src/components/HistoryAuditView.tsx` (456 стр. — **orphan**)  
- Документы сравнения: `docs/brand/DESIGN_SYSTEM.md` (114 стр.), `docs/UI_UX_BEGINNER_REVIEW.md` (103 стр.)
