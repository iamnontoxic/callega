# Callega v1 — конкурентный бенчмарк и best practices

> **Дата среза:** 11 декабря 2026 г.
> **Связь с другими документами:** углубляет [`MARKET_RESEARCH.md`](MARKET_RESEARCH.md) (там — конкурентная матрица, цены, MCP-экосистема, общие UX-паттерны) и опирается на [`ARCHITECTURE.md`](ARCHITECTURE.md) (BotSupervisor, DialogueEngine, ServiceOrchestrator, meetbot-core). Этот документ **не повторяет** базовое исследование: в нём пять прикладных направлений доведены до паттернов и конкретных рекомендаций для v1.
> **Метод:** публичные доки, репозитории и postmortem-практики конкурентов (Recall.ai, Vexa, MeetingBaas, Granola, Anarlog/Hyprnote, Meetily, Screenpipe, Cluely, Circleback, MCP-серверы), плюс эталонные фреймворки voice-агентов (Pipecat, LiveKit, OpenAI Realtime) и песочниц агентов (Codex Sandbox, Vexa Runtime, Hermes terminal backends). Все ссылки — в разделе «Источники».

---

## 0. Executive Summary — 10 выводов

1. **Ферма ботов — это событийная машина состояний, а не «кнопка запуска».** Recall.ai: single-use боты, 12+ статусов с `fatal` + `sub_code`, webhooks вместо поллинга (поллинг назван антипаттерном), explorer-дашборд и MCP для дебага ботов. MeetingBaas разделяет **статус бота** и **статус транскрипции**. Callega должна скопировать обе модели в `BotSupervisor`.
2. **Vexa задала ресурсный ориентир «1 бот = 1 эфемерный воркер»:** Chromium-контейнер на встречу, 250m CPU / 600 Mi RAM request (пик 1 Gi) + 2 GB `/dev/shm`, 4–8 ботов на узле 4 CPU / 8 GB, TTL-on-idle, lifecycle `starting → running → stopping → stopped → destroyed`. Это прямой аналог callega-связки «Rust-супервизор + Python WebRTC worker на встречу».
3. **1-click local STT — главный рыночный разрыв на Windows.** Anarlog даёт on-device только на Apple Silicon (Windows — бета без локального STT), Meetily требует AVX2 и прячет MCP за PRO ($10/мес), Granola вообще обрабатывает аудио в облаке. Связка «GigaAM-v4 + faster-whisper, 1 клик, Windows» в Callega — уникальное предложение, но UX установки надо делать по эталону Anarlog, а не по своему вкусу.
4. **Anarlog задаёт эталон UX локальности:** честные метки **«Live» vs «After recording»** у каждой модели, раздельные настройки Transcription и Intelligence, панель проверки «что реально уходит в сеть». У Callega это должен быть единый **Privacy Status** (STT / LLM / TTS / search — в одном месте).
5. **Barge-in имеет измеримые бюджеты.** LiveKit: 9,9% ложных обрывов при 300 ms; 295 ms при 10% и 543 ms при 5% false-cutoff. Pipecat: Silero VAD <1 ms на 30-мс чанк, Smart Turn по умолчанию, `MinWords=3` для «грязных» линий, сброс TTS-буферов «примерно за один audio write». Ориентир Callega: тишина бота ≤300–500 ms после начала речи человека.
6. **Ключевая архитектурная фишка Callega для barge-in — поканальный WebRTC-тап.** Детект перебивания можно считать только на человеческих каналах; собственный голос бота не триггерит интенты. Это снимает главную боль voice-ботов в звонках (собственное эхо) без AEC-гимнастики — уже есть `is_echo_of_spoken` в `DialogueEngine`, его надо сделать осью стратегии barge-in.
7. **Индустрия сошлась на принципе «enforced by the substrate, not by instructions to the model»** (Vexa Runtime). Codex: 3 режима sandbox, защищённые пути (`.git`, `.codex`, `.aws`), сеть off по умолчанию + прокси-allowlist (deny бьёт allow, loopback закрыт), чистка env от `*KEY*`/`*SECRET*`/`*TOKEN*`. CE Sandbox Callega должен быть **default-deny с одной монтируемой папкой**.
8. **Windows-реалии песочниц:** MXC (нативная изоляция) требует Windows 11 24H2+; restricted token слабее по сети. Для v1: restricted token/AppContainer + отдельная папка + allowlist инструментов; MXC — опция «для продвинутых».
9. **Проактивный коллега уже имеет отработанные паттерны:** AWS LMA (карточки `ask_question` / `uncovered_topic` / `action_missing_owner`, evidence-цитаты, off by default, не трогать user-set статус), meeting-copilot (пауза 1,5 с, ≤2 подсказки, dedup 60 с, 10 с на чтение), JoinIn Pulse (режимы Hold / Called On / Interject). Научная работа: бюджет 8 с, параллельные SUGGESTER + EXECUTOR, 4,4 с фактически.
10. **Action items — дешёвые правила, дающие ощущение «коллеги»:** 5 обязательных полей (owner / verb / due date / context link / done criteria), «confirm» вместо угадывания, read-back в конце встречи, follow-up ≤200 слов в течение часа. Это ровно то, чего нет у read-only MCP-конкурентов.

### Топ-7 рекомендаций (если читать только один раздел)

| # | Рекомендация | Приоритет |
| :--- | :--- | :--- |
| 1 | Машина состояний фермы + event-driven UI + логи per bot (по канону Recall/MeetingBaas) | **P0** |
| 2 | 1-click установка модели с аппаратным подбором + панель Privacy Status (по канону Anarlog) | **P0** |
| 3 | CE Sandbox default-deny: бот видит только свою папку, остальное — через allowlist | **P0** |
| 4 | Barge-in на поканальном тапе: VAD на человеческих каналах + MinWords/Smart Turn + TTS flush | **P1** |
| 5 | Summary + Action Plan с 5 полями, цитатами-источниками и «confirm»-флагами | **P1** |
| 6 | Три режима автономии проактивного коллеги: Hold / Called On / Interject | **P1** |
| 7 | Read-back action items в конце встречи + follow-up draft за 1 час | **P2** |

---

## 1. Карта конкурентов по 5 направлениям

Оценки: **эталон** (задают стандарт), **сильно** (готовое решение), **средне**, **слабо**, **нет**.

| Конкурент | Bot Farm UX | 1-click Local STT | Voice / Barge-in | Sandbox изоляция | Proactive Summary & Action Plan |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Recall.ai** | **эталон** (lifecycle, webhooks, explorer, dedup) | нет (облако, +$0,15/ч STT) | **сильно** (Meeting Agent API) | нет | слабо (read-only MCP) |
| **Vexa** | **эталон OSS** (1 browser/bot, runtime.v1, TTL) | **сильно** (self-host faster-whisper) | средне (`speak_in_meeting` только hosted; TTS нет в open-core) | **эталон** (substrate-enforced grants) | нет |
| **MeetingBaas** | **сильно** (статусы, WS-стриминг, Speaking Bots) | нет | **сильно** (Speaking Bots на Pipecat) | нет | нет |
| **Granola** | нет ботов (device capture) | нет (облако) | нет | нет | **эталон** notes + human-in-the-loop |
| **Anarlog (ex-Hyprnote)** | нет | **эталон UX** (Apple Silicon; Windows — бета) | нет | нет | **сильно** (кастомные summaries) |
| **Meetily** | нет | **сильно** (Whisper.cpp/Parakeet, AVX2) | нет | нет | средне (follow-up email draft) |
| **Screenpipe** | нет | средне (24/7 локальный Whisper) | нет | нет | нет |
| **Cluely** | нет | нет | нет (доки: «no voice assistant») | нет | **эталон live-подсказок** (Live Insights) |
| **Circleback** | средне (бот) | нет | нет | нет | **эталон action items** + automations + CRM sync |
| **MCP meeting servers** | обёртки | — | — | — | read-only архив |

**Белые пятна, которые закрывает Callega v1:** (1) ферма параллельных ботов с локальным RU STT и Телемостом — нет ни у кого; (2) 1-click локальный STT на Windows — только беты и paywall; (3) голосовой диалог с barge-in в open-source на Windows — Vexa без TTS, Cluely без голоса; (4) sandbox-изоляция встроенного бота по умолчанию — нет ни у одного meeting-продукта; (5) проактивный коллега с read-back и action plan — есть только у облачных LMA/Pulse.

---

## 2. Направление 1. Bot Farm UX

### 2.1 Эталонные паттерны

**Recall.ai — операционная модель фермы.**
- **Single-use боты:** каждый бот живёт одну встречу и не может перезайти (даже по тому же URL). Планирование заранее (>10 мин) — «scheduled», меньше 10 мин — «ad-hoc» из тёплого пула, который может опустеть (HTTP 507, ретрай каждые 30 с).
- **Машина состояний:** `ready → joining_call → in_waiting_room → in_call_not_recording → recording_permission_allowed/denied → in_call_recording → recording_done → call_ended → done | fatal | media_expired | analysis_done/failed`. У `fatal` есть машинно-читаемый `sub_code` — по нему строится диагностика.
- **События, а не поллинг:** webhooks через Svix, ретраи 24 ч, таймаут 15 с. В доксах прямо сказано: «Polling for bot status changes is an anti-pattern and must not be used in production». REST `Get bot status` — только для reconciliation.
- **Dedup:** без Calendar Integration Recall не дедуплицирует ботов — нужно своё отображение `dedup_key → bot_id` (`{meeting_start_time}-{meeting_url}`).
- **Дебаг:** explorer-дашборд по bot_id (статусы, запись, транскрипт, логи), MCP-сервер как рекомендуемый способ дебага ботов.

**Vexa — ресурсная модель.**
- One-browser-per-bot: Chromium (Playwright) в эфемерном контейнере, 250m CPU / 600 Mi RAM (пик 1 Gi) + 2 GB shm; 4 CPU / 8 GB → 4–8 ботов. Бэкенды: Kubernetes (прод), Docker (single-host), Process (Vexa Lite — без Docker socket).
- Runtime `runtime.v1`: `starting → running → stopping → stopped → destroyed`, событие на каждом переходе; TTL-on-idle; воркеры не «тёплые», а spawn по запросу.
- MCP-инструменты: `request_meeting_bot`, `get_bot_status` («статус ботов под вашим ключом»), `update_bot_config`, `stop_bot`, `get_meeting_transcript`, `get_meeting_chat`, `speak_in_meeting` (только hosted, с предупреждением «irreversible and visible to real people»), `annotate_meeting`, `search_transcripts`. Промпты: `meeting_prep`, `during_meeting`, `post_meeting`.

**MeetingBaas — разделение статусов и стриминг.**
- Статусы бота: `queued → joining → in_call_recording → retrying → transcribing → completed | failed`. **Отдельно** `transcription_status`: `not-applicable / not-started / queued / processing / done / error` — транскрипция живёт своей жизнью.
- Стриминг: WebSocket `output_url` (аудио или режим `transcription`) + `input_url`; PCM 16-bit mono 24 kHz, чанки 100 мс, speaker state updates. Speaking Bots: hosted API, один Pipecat-процесс на бота (STT → LLM → TTS), BYOK, self-host.

### 2.2 Рекомендации для Callega v1 (ферма)

1. **[P0] Единая машина состояний бота в `BotSupervisor`.** Завести в EventBus события `bot.spawn → bot.joining → bot.waiting_room → bot.in_call → bot.recording → bot.done | bot.fatal(sub_code)`, где `sub_code` — машинно-читаемая причина (auth_failed, browser_crashed, mic_blocked, telemost_captcha, …). Это фундамент для UI, MCP и дебага.
2. **[P0] «Farm View» в Desktop — сетка карточек ботов.** На карточке: платформа (Meet/Телемост), имя встречи, живой статус-чип с цветом, счётчик спикеров/слайдов, длительность, кнопки `Mute / Leave / Open logs`. Клик — панель с timeline переходов и логом воркера. Не «50 вкладок браузера» (урок Granola), а один calm-canvas.
3. **[P0] Event-driven, не поллинг.** UI и MCP-подписки слушают EventBus; REST-эндпоинты (`GET /api/v1/bots/{id}`) — только для reconciliation после переподключения. Это соответствует выводу Recall и экономит ресурсы воркеров.
4. **[P0] Dedup на уровне супервизора.** Ключ `{meeting_url}-{start_time-округление}` → один активный воркер на встречу; повторный spawn → возврат существующего `bot_id` + событие `bot.dedup_hit`. Защита от «двух ботов в одном звонке» — самый частый инцидент ферм.
5. **[P1] Адмиссия из waiting room как отдельный UX-флоу.** Событие `bot.waiting_room` → тост/трей-уведомление с кнопкой «Admit» (для Телемоста — с fallback на инструкцию «впустить вручную»). Recall показывает, что `in_waiting_room` — нормальное долгоживущее состояние, а не ошибка.
6. **[P1] Warm-пул воркеров.** Аналог ad-hoc pool Recall: держать 1–2 предзапущенных Python-воркеров с прогретым Chrome/STT, чтобы время до входа в звонок было <10 с. На v1 — опция, не обязательство.
7. **[P1] Bulk-операции и календарь.** «Leave all», «Mute all», автоспавн из календаря за 5 минут до встречи (сейчас — ручной ввод ссылки). Это переводит ферму из «devtool» в «продукт для операций».
8. **[P2] Метрики фермы в UI:** active bots, failure rate по `sub_code`, time-to-join (spawn → in_call), p95 длительности. Recall продаёт 99,9% SLA — Callega может честно показывать свои метрики локально.

---

## 3. Направление 2. 1-click Local STT

### 3.1 Эталонные паттерны

**Anarlog (ex-Hyprnote) — лучший UX локальности.**
- Модели: **Soniqo** (скачивается из настроек), **On-device file** (`.bin` whisper.cpp, только Apple Silicon), **Apple Speech** (macOS 26+). У каждой модели метка **«Live» или «After recording»** — пользователь заранее знает, когда появится текст.
- Раздельные настройки: `Settings → Transcription` и `Settings → Intelligence` (LM Studio / Ollama / Unsloth / Apple Intelligence). В доксах прямым текстом: «Choosing a local model for only one setting does not make the other setting local» — и отдельный чеклист «проверьте оба», плюс предупреждение, что web search в чате всегда уходит на hosted endpoint.
- Windows: бета, без on-device STT (нужен внешний Deepgram-сервер или облако) — подтверждено и в базовом исследовании.

**Meetily.** Whisper.cpp / Parakeet, Windows x64 `.exe` с требованием **AVX2** (CUDA — сборка из исходников), 15-минутный сетап. Локальная транскрипция по умолчанию, LLM — локальный или BYOK. MCP, CLI и speaker ID — только в PRO.

**Granola.** Device capture без бота, но **транскрипция и summaries — в облаке**; аудио удаляется сразу после транскрипции, хранятся только текст и notes (US AWS, SOC 2 Type II). Прозрачность: сообщение в чат встречи + video watermark. То есть «local-first» ≠ «local processing» — Granola честно об этом пишет, и это снимает вопросы security-ревью.

**Screenpipe.** Локальный Whisper (EN/RU), но 24/7 запись всего экрана + OCR — тяжёлый режим, не событийный.

### 3.2 Рекомендации для Callega v1 (1-click STT/TTS)

1. **[P0] Мастер первого запуска — 3 шага, без аккаунта.** (a) Проверка железа: AVX2/AVX-512, VRAM, свободные ГБ; (b) Подбор модели из `%LOCALAPPDATA%/callega/models/`: `GigaAM-v4` (RU, дефолт), `faster-whisper` (EN/multi), whisper.cpp как fallback; показать размер, скорость и качество на примере фразы. (c) Скачивание с прогрессом, resume и checksum + фоновая загрузка STT/TTS-серверов.
2. **[P0] Честные метки «Live» vs «After recording».** Как у Anarlog: пользователь видит до встречи, будет ли транскрипция потоковой или пост-обработкой. Нельзя продавать «реалтайм», если модель на CPU не успевает.
3. **[P0] Privacy Status — одна панель для всего конвейера.** STT / LLM / TTS / web search — построчно: `local (model)` или `cloud (endpoint)`, что именно уходит в сеть и что хранится. Это главный корпоративный триггер доверия: Recall/Granola отвечают на этот вопрос страницами доков, Callega — одним экраном.
4. **[P1] Ручной режим как первый класс.** Расширенные настройки: свои пути к моделям, внешний Ollama/LM Studio, кастомный endpoint, прокси. Это аудитория Anarlog power users и единственный способ встать в enterprise-среды с запретом докачки моделей.
5. **[P1] Preflight как продукт.** `GET /api/v1/services/probe` уже есть в ARCHITECTURE — обернуть его в UI «проверить всё»: Chrome, Playwright, STT, TTS, Docker, auth Google/Яндекс. Каждая проверка — зелёная/красная с 1-клик действием (переустановить, докачать, перезапустить).
6. **[P2] Тестовая запись в мастере.** 10-секундный диктонт → сравнение с эталоном → «качество ок / попробуйте другую модель». Anarlog прямо рекомендует «run a short test recording before going offline».
7. **[P2] Автовыгрузка Docker STT/TTS по простою** — уже заложено в ARCHITECTURE; подчеркнуть в UI («STT спит, разбудится при входе в звонок»), чтобы не пугать расходом RAM.

---

## 4. Направление 3. Voice Barge-in

### 4.1 Эталонные паттерны и цифры

**Pipecat (фреймворк, на котором собраны Speaking Bots у MeetingBaas).**
- VAD: Silero, **<1 мс на 30-мс чанк**, один CPU-поток. `start_secs=0.2`, `stop_secs=0.2` (низкий stop_secs ускоряет финализацию STT).
- Конец реплики: **Smart Turn** (ML-модель «закончил ли мысль») — по умолчанию; альтернативы — speech timeout, turn completeness через LLM/классификатор.
- **MinWords-стратегия** для «грязных» линий (телефон, эхо): прерывать только после N реальных слов (рекомендация Plivo — `min_words=3`), иначе кашель и «мм» режут бота.
- Механика interruption: `InterruptionFrame` обходит очереди, **отменяет LLM-стрим**, **очищает TTS-буферы**, транспорт **сбрасывает непроигранное аудио** — «бот замолкает примерно за один audio write». Отдельная политика `empty_user_turn`: если перебили, но текста нет — бот переспрашивает или продолжает, а не виснет.

**LiveKit Turn Detector (end-of-turn).**
- При бюджете **300 мс** — **9,9%** ложных обрывов (Deepgram Flux 12,9%, ultraVAD 27,7%); при 5% false-cutoff — 543 мс, при 10% — 295 мс. v1.1 определяет конец реплики на 15–34% быстрее при том же false-interruption rate. Есть открытый лидерборд eot-bench по 14 языкам.

**OpenAI Realtime.** `server_vad` по умолчанию; semantic VAD — «с semantic эвристикой» для сложных пауз. Общий тренд: чистый VAD → VAD + turn-модель.

**Meeting-боты.** Recall Meeting Agent API: голос/аватар-агент внутри встречи (в т.ч. через Phonic speech-to-speech). MeetingBaas Speaking Bots: Pipecat-процесс на бота, bidirectional WS (PCM 24 кГц, чанки 100 мс), bot ждёт адмиссии, произносит entry message, ведёт диалог. Vexa: `speak_in_meeting` — «необратимо и видно реальным людям» — с явным предупреждением вызывать только по просьбе человека.

### 4.2 Проблема собственного голоса (главная ловушка)

В звонке бот слышит **смесь** (meeting mixed audio), в которой есть его собственная речь. Без обработки он будет перебивать сам себя. Варианты индустрии: AEC3 с reference-сигналом (WebRTC), полудуплекс (mute во время своей речи), отдельный «бот-канал». **Преимущество Callega:** поканальный WebRTC-тап (`participants/*.wav`) уже разделяет спикеров — детект barge-in надо считать **только на человеческих каналах**, а канал бота вычитать из VAD. Это дешевле и надёжнее AEC и уже частично реализовано (`is_echo_of_spoken`).

### 4.3 Рекомендации для Callega v1 (голосовой диалог)

1. **[P0] Barge-in на поканальном тапе.** VAD/MinWords — по человеческим каналам; собственный канал бота в ignore-list. Целевые метрики: `bargeInStopLatencyMs` (уже есть в ARCHITECTURE) ≤ **300 мс** p95, `speechEndToFirstAudioMs` ≤ **800 мс**.
2. **[P0] TTS flush как гражданин первого класса.** Прерывание = cancel LLM-стрима + очистка TTS-очереди + сброс буфера WebAudio `micBus`. Проверять на живом звонке, что бот реально замолкает, а не «договаривает в буфере».
3. **[P1] Короткие реплики под диалог.** Лимит 1–2 предложения на реплику; sentence-level chunking и prefetch уже есть в `DialogueEngine` — зафиксировать в промпте и в коде (обрезка по предложению, а не по символам). Длинные монологи убивают barge-in.
4. **[P1] Smart Turn на конце реплики.** VAD-таймаут 0,2 с + turn-модель (или эвристика «вопросительный тон/запятая») — чтобы бот не влезал в паузы «эээ». Бюджет: 300–500 мс на решение.
5. **[P1] Политика empty turn.** Перебили, но текст пустой (кашель/шум) → бот молчит или коротко переспрашивает, но не запускает LLM «в никуда» (Pipecat: `empty_user_turn`).
6. **[P1] Явные органы управления.** В трее/карточке встречи: «Тихий / Голос» (уже в ARCHITECTURE), кнопка mute бота, индикатор «listening/speaking». Правило Vexa `speak_in_meeting` — «только когда человек попросил» — должно быть дефолтом для встроенного бота: реплики только по включённому диалогу или явной команде.
7. **[P2] Entry message и первые секунды.** Бот входит, ждёт адмиссии, произносит короткое представление — и **не перебивает** первые ~10 с, даже если слышит речь (защита от «привет-привет» и ответа на своё же эхо).
8. **[P2] Локальный TTS с быстрым first-chunk.** TeraTTS v2 (`/warmup`) уже прогревается при старте; добавлять prefetch первой фразы сразу после LLM-токена, чтобы first audio был <500 мс.

---

## 5. Направление 4. Agent Sandbox Isolation (CE Sandbox)

### 5.1 Эталонные паттерны

**Codex Sandbox (OpenAI) — самая проработанная модель.**
- Три режима: `read-only` (читать, без команд), `workspace-write` (писать в workspace; сеть off), `danger-full-access` (всё, только в одноразовой VM). Дефолт в git-репозитории — `workspace-write` + `approval on-request`; вне репо — `read-only` до явного доверия.
- **Защищённые пути внутри writable root:** `.git`, `.codex`, `.agents`, `.aws` — read-only рекурсивно, чтобы prompt-injection не переписал конфиг/хуки/креды.
- **Сеть:** off по умолчанию; включение — через прокси с domain-правилами (`*.example.com`, `**.example.com`), **deny всегда бьёт allow**, loopback/link-local закрыты (`allow_local_binding=false`). MCP-соединения и web search прокси не видят — это отдельные границы.
- **Env-гигиена:** `shell_environment_policy` с `inherit="core"` и `ignore_default_excludes=false` вычищает переменные, содержащие `KEY`, `SECRET`, `TOKEN`, из окружения каждой команды.
- **Windows:** MXC (нативная изоляция, требует Win11 24H2 build 26100.9278+), `elevated` (отдельные sandbox-пользователи + firewall rules), `unelevated` (restricted token; слабее сеть, нет deny-read). Linux: bubblewrap + seccomp, `--ro-bind /`, PID-неймспейсы.

**Vexa Runtime — принцип субстрата.**
- «The workspace grant is **enforced by the substrate**, not by instructions to the model»: docker биндит один volume subpath на грант (`:ro` для read-only), K8s — `subPath` + `readOnly`, lite-process — per-subject uid с `0700`. «Another tenant's workspace isn't merely off-limits — it is **not in the worker's filesystem at all**».
- TTL-on-idle, эфемерность, один lifecycle `runtime.v1` для всех бэкендов; агенты и боты — один и тот же тип workload.
- Дополнительно Vexa прячет окружение бота: «Chromium runs with sandbox and none of the bot's own environment».

**Hermes terminal backends — контекст для MCP-режима.** `local` (без изоляции), `docker` (namespaces, cap-drop, per-session option), `modal`/`vercel_sandbox` (microVM), `bubblewrap` (ro-bind, скрытые dot-entries, pid-ns, чистка `SSH_AUTH_SOCK`/`GPG_AGENT_INFO`). Для MCP-агента вне CE Sandbox это реалистичный диапазон: от «ничего» до «microVM».

### 5.2 Рекомендации для CE Sandbox Callega v1

1. **[P0] Default-deny, одна папка.** Бот видит только `%LOCALAPPDATA%/callega/sandboxes/<bot-id>/` с подпапками `config/` (read-only: persona, инструкции), `tools/` (read-only: allowlist-скрипты), `out/` (write: артефакты). Всё остальное — «not in the filesystem at all», а не «запрещено инструкцией».
2. **[P0] Инструкции read-only.** `config.md`/`instructions.md` монтируются только на чтение; агент не может переписать собственные правила. Это аналог защищённых путей Codex (`.codex`, `.aws`) — прямой ответ на prompt-injection.
3. **[P0] Инструменты как allowlist, а не как shell.** Встроенному боту — конечный набор инструментов (`web_search`, `say`, `create_task`, `read_transcript`), каждый — отдельный бинарник/модуль с валидацией входов. Свободный `terminal` в CE Sandbox — только по явному включению (как `danger-full-access` в Codex).
4. **[P1] Env-чистка.** Наследовать минимальный `core`-набор; вычищать `*KEY*`, `*SECRET*`, `*TOKEN*`, `*_PROXY` из окружения воркера. Секреты — через брокер (short-lived), не через env бота.
5. **[P1] Сеть — только через MCP-брокер.** Прямой egress бота закрыт; внешние вызовы (LLM, поиск) идут через локальный шлюз с логированием. Это одновременно и безопасность, и audit trail.
6. **[P1] Windows-профиль v1:** restricted token / AppContainer + отдельная папка + ACL. MXC — опция «включить усиленную изоляцию» с проверкой версии Windows (24H2+). Честно писать в доках, что restricted token слабее по сети (как Codex про `unelevated`).
7. **[P1] Два контура доверия.** (a) **Встроенный бот Callega** — CE Sandbox по умолчанию, полный аудит. (b) **Внешний MCP-агент (Hermes)** — scopes `read` / `speak` / `act`, write-действия за явным approval (по модели Recall MCP: OAuth read-only по умолчанию, write — отдельный scope; инструменты без scope не показываются клиенту).
8. **[P2] Audit log как продукт.** Кто/когда/какой инструмент/какие файлы — уже есть Agent Audit в ARCHITECTURE; связать с sandbox-событиями (mount, deny, allow), чтобы security-ревью было одним кликом.

---

## 6. Направление 5. Proactive Summary & Action Plan

### 6.1 Эталонные паттерны

**Circleback — эталон action items.** AI notes + action items + automations + search; синхронизация с CRM (HubSpot), «company brain» — поиск по прошлым встречам. Ценность не в тексте саммари, а в **замкнутом цикле**: встреча → action → задача в системе → проверка на следующей встрече.

**Cluely — эталон live-подсказок (но не голоса).** Live Insights: детект вопросов/ключевых слов/объекций из транскрипта, карточки «What should I say next», «Follow-up questions», «Fact check», «Recap»; `Cmd/Ctrl+Enter` — контекстный ответ; Tab — верхняя suggestion. Заявленный response time — 300 мс. Важно: в доксах прямо сказано **«Cluely does not have a voice assistant»** — то есть live-подсказки и голосовой диалог разведены, и Callega с голосом здесь впереди.

**AWS LMA Live Guidance — эталон «проактивного коллеги».**
- Типы карточек: `ask_question`, `uncovered_topic`, `clarify`, `risk_probe`, `action_missing_owner`, `action_missing_due_date`, `time_check`, `next_best_question`, `fact_check`, `lookup`.
- Checklist с **evidence-цитатами** (сегмент, время, цитата ≤300 символов); статус, выставленный пользователем, **никогда не меняется** ассистентом; двигает только вперёд (open → partial → covered).
- **Off by default**, не более одной карточки за раз, «с ума не сходит»: сначала — проактивный режим включается явно.

**meeting-copilot — эталон дисциплины проактивности.** Реагирует только на речь участников после конца реплики: `PROACTIVE_PAUSE` 1,5 с без речи, монолог — не позже 15 с; **не более 2 подсказок**; «silent» при `trigger: None`; дедуп триггера в окне 60 с; карточка висит ≥10 с и пока говорит пользователь; **собственная речь пользователя не триггерит** подсказку.

**JoinIn Pulse — режимы автономии.** Proactive insights: unanswered questions, silent participants, objective gaps, time warnings, contradiction alerts. Три режима: **Hold** (каждую реплику одобряет человек), **Called On** (отвечает, когда обратились), **Interject** (hands-free). Turn-taking движок «Baton».

**Научная работа (PORTO, 2025–2026).** Архитектура с **параллельными SUGGESTER + EXECUTOR** на общем трёхуровневом memory: SUGGESTER отвечает за информационные подсказки через hybrid retrieval, EXECUTOR накапливает evidence across chunks и превращает скрытый операционный интент в structured output (email/calendar/task). End-to-end бюджет **8 секунд** — first-class constraint; фактически 4,4 с против 15–19 с у baseline.

**Практика action items (Zoho /ONES / AI Productivity Wizard).** 5 обязательных полей: owner (один человек), verb + deliverable, due date (календарная дата), context link (на встречу/запись), done criteria. Три частых отказа: **no owner, no date, no home** (задача осталась в саммари, а не в трекере). Ревью в течение 24 ч; **read-back в конце встречи** резко повышает качество извлечения. Приём «confirm»: если owner/date не названы — писать `confirm`, а не угадывать.

### 6.2 Рекомендации для Callega v1

1. **[P0] Summary фиксированной структуры:** `Decisions` / `Action Items` / `Open Questions` / `Risks` — каждый пункт с цитатой-источником и таймкодом (клик — переход в транскрипт/слайд). Это одновременно доверие и audit.
2. **[P0] Action Plan с 5 полями + confidence.** owner, verb+deliverable, due date, context link, done criteria; для отсутствующих полей — явное `confirm` (не выдумывать). Поля хранить структурно (не prose), чтобы экспортировать в JSON/Markdown и отдавать MCP-агенту.
3. **[P1] Три режима автономии (Hold / Called On / Interject)** — прямо по паттерну Pulse. Дефолт — **Called On** (бот отвечает, когда к нему обратились), Interject — явный включатель. Это снимает страх «бот будет перебивать всех» и даёт corporate-безопасный дефолт.
4. **[P1] Карточки проактивного коллеги по канону LMA/meeting-copilot:** ≤1 карточка за раз; пауза 1,5 с после реплики; дедуп 60 с; карточка ≥10 с; «own speech never triggers». Типы для v1: `action_missing_owner`, `action_missing_due_date`, `uncovered_topic` (по повестке), `clarify`, `time_check`.
5. **[P1] Read-back в конце встречи.** За 2–3 минуты до конца (или по команде) бот зачитывает action items вслух: «Итого: Аня —draft к пятнице, Миша — sent RFC…» Это дешёвый способ превратить сырой транскрипт в подтверждённые обязательства.
6. **[P1] Follow-up draft ≤200 слов** в течение часа после встречи: one-line summary → decisions → actions grouped by owner → «reply by [date] if wrong». Кнопки: скопировать, открыть в почте, отправить в MCP-агента.
7. **[P2] SUGGESTER + EXECUTOR как два независимых пути** (из научной работы): информационные подсказки (по базе знаний) отдельно от операционных действий (email/calendar/task). Не смешивать в одном промпте — так легче держать бюджет 8 с и легче аудитить.
8. **[P2] Замкнутый цикл:** на следующей встрече по той же ссылке/повестке бот проверяет незакрытые action items («в прошлый раз договорились к 12-му — статус?»). Это то, за что платят за Circleback, и то, чего нет у read-only MCP.

---

## 7. Сводная матрица «кто что уже умеет» (детализация)

| Возможность | Recall | Vexa | MeetingBaas | Granola | Anarlog | Meetily | Screenpipe | Cluely | Circleback | **Callega v1 (цель)** |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Параллельные боты | + (single-use, VM) | + (browser/bot) | + | — | — | — | — | — | + | **+ (ферма, Meet+Телемост)** |
| Lifecycle-статусы + sub_code | **эталон** | + | + | — | — | — | — | — | н/д | **+ (P0)** |
| Event-driven (webhooks/WS) | + | + | + | — | — | — | — | — | н/д | **+ (EventBus)** |
| Локальный STT | — | + (self-host) | — | — (облако) | + (Apple) | + (AVX2) | + | — | — | **+ (1-click, Windows)** |
| Локальный TTS | — | — (404) | — | — | — | — | — | — | — | **+ (TeraTTS v2)** |
| Голос в звонке | + (Agent API) | hosted only | + (Speaking Bots) | — | — | — | — | — | — | **+ (встроенный бот)** |
| Barge-in | н/д | н/д | н/д | — | — | — | — | — | — | **+ (поканальный, P1)** |
| Sandbox изоляция бота | — | + (runtime) | — | — | — | — | — | — | — | **+ (CE Sandbox, P0)** |
| MCP | read-only | **21/17 tools** | + | hosted, платно | local | PRO | + | — | — | **+ (read/speak/act)** |
| Action items | — | — | — | + | + | + | — | + | **эталон** | **+ (5 полей, P1)** |
| Проактивные подсказки | — | — | — | — | — | — | — | **Live Insights** | н/д | **+ (Hold/Called On/Interject)** |

**Вывод по матрице:** у Callega нет ни одного направления, где нужно изобретать с нуля, — но нет ни у кого **одновременной** связки «ферма + локальный RU STT + голос + sandbox + action plan». Именно пересечение, а не отдельные фичи, — позиция v1.

---

## 8. Анти-паттерны (что НЕ делать в v1)

1. **Поллинг статусов ботов** — Recall прямо называет антипаттерном; только события.
2. **Скрытный 24/7-захват экрана** (Screenpipe/Cluely-style) без явного индикатора — репутационный и юридический риск; Callega держит event-driven захват и видимый статус.
3. **Живой UI, которым надо управлять во время разговора** (урок Granola: live-команды и Tab-autocomplete выброшены) — во время звонка только пассивные карточки и горячие клавиши.
4. **Коллаборативное редактирование в desktop-клиенте** (второй урок Granola) — не для v1.
5. **Paywall на MCP** (Meetily PRO, Granola raw transcripts) — Callega делает MCP бесплатным и открытым, это дифференциатор.
6. **«Умные» догадки в action items** (owner/date, которых не было) — только `confirm` и проверка человеком; иначе подрыв доверия.
7. **Перебивание с первых секунд и на своё же эхо** — мин-словия + ignore собственного канала.
8. **Свободный shell внутри CE Sandbox** — только allowlist инструментов; shell за явным включением.

---

## 9. Приоритеты для v1 и метрики

| Приоритет | Что входит | Метрика успеха |
| :--- | :--- | :--- |
| **P0** | Машина состояний фермы + Farm View + dedup + event-driven | time-to-join < 10 с; 0 двойных ботов; failure rate по sub_code |
| **P0** | 1-click STT/TTS с подбором модели + Privacy Status + preflight | setup < 5 мин; «Live»-метка честная; 0 скрытых cloud-переходов |
| **P0** | CE Sandbox default-deny + audit log | бот не читает ничего вне своей папки (проверяется тестом) |
| **P1** | Barge-in на поканальном тапе + short replies + Smart Turn | `bargeInStopLatencyMs` ≤ 300 мс p95; ложные прерывания < 10% |
| **P1** | Summary + Action Plan (5 полей, цитаты, confirm) | ≥90% action items с owner/date/quote; ревью < 5 мин |
| **P1** | Режимы Hold/Called On/Interject + карточки ≤1 | 0 «болтливых» инцидентов; CTR подсказок |
| **P2** | Read-back + follow-up draft + замкнутый цикл | follow-up отправлен < 1 ч; повторные незакрытые items < 20% |

---

## 10. Источники

1. **Recall.ai** — [Creating and scheduling bots](https://docs.recall.ai/docs/creating-and-scheduling-bots) (single-use, ad-hoc pool, dedup, 30 ad-hoc bots), [Bot Webhooks](https://docs.recall.ai/docs/bot-status-change-events) (статусы, Svix, ретраи), [List Bots](https://docs.recall.ai/reference/bot_list) (антипаттерн поллинга), [Debugging Bots](https://docs.recall.ai/docs/debugging-bots) (explorer, MCP), [MCP](https://docs.recall.ai/docs/mcp) (OAuth read-only, scopes, write-разрешения), [Meeting Agents](https://www.recall.ai/agents), [Meeting Agent API overview](https://docs.recall.ai/docs/meeting-agents-overview), [Real-time transcription](https://docs.recall.ai/docs/bot-real-time-transcription).
2. **Vexa** — [Scaling & Architecture](https://docs.vexa.ai/scaling) (250m/600Mi, 4–8 ботов, бэкенды), [Deployment](https://docs.vexa.ai/deployment), [Runtime](https://docs.vexa.ai/core/runtime) (substrate enforcement, runtime.v1, TTL), [Vexa Lite](https://github.com/Vexa-ai/vexa/blob/main/deploy/lite/README.md), [MCP server](https://docs.vexa.ai/vexa-mcp) (21/17 tools, speak_in_meeting, промпты).
3. **MeetingBaas** — [Get bot status](https://docs.meetingbaas.com/api-v2/reference/bots/getBotStatus) (статусы, transcription_status, поллинг), [Streaming](https://docs.meetingbaas.com/api-v2/streaming) (WS, PCM 24 кГц, 100 мс), [Speaking Bots](https://docs.meetingbaas.com/speaking-bots) (Pipecat на бота, BYOK, self-host).
4. **Granola** — [Where Granola runs](https://www.granola.ai/blog/local-first-ai-notetaker-vs-cloud) (device capture, облако, удаление аудио), [How transcription works](https://docs.granola.ai/help-center/taking-notes/transcription), [Granola for Windows](https://www.granola.ai/blog/granola-for-windows-setup-teams-and-zoom-capture-and-what-it-controls).
5. **Anarlog (ex-Hyprnote)** — [Use Anarlog offline](https://docs.anarlog.so/offline) (Soniqo, .bin, Live/After recording, LM Studio/Ollama), [Models and providers](https://docs.anarlog.so/models-and-providers), [Help](https://docs.anarlog.so/help) (Windows beta).
6. **Meetily** — [GitHub](https://github.com/Zackriya-Solutions/meetily), [Downloads](https://meetily.ai/downloads), [Install guide](https://meetily.ai/blog/how-to-install-meetily-complete-desktop-setup-guide) (AVX2, 15 мин).
7. **Screenpipe** — [GitHub](https://github.com/screenpipe/screenpipe), [LICENSE](https://github.com/screenpipe/screenpipe/blob/main/LICENSE.md).
8. **Cluely** — [Homepage](https://cluely.com/) (300 мс, Live Insights), [Live Insights docs](https://docs.cluely.com/feature/liveinsights), [Limitations](http://docs.cluely.com/feature/limitations) («no voice assistant»).
9. **Circleback** — [Homepage](https://circleback.ai/), [Action Items](https://circleback.ai/action-items), [HubSpot listing](https://ecosystem.hubspot.com/marketplace/listing/circleback).
10. **Voice-агенты** — Pipecat: [Speech Input & Turn Detection](https://docs.pipecat.ai/pipecat/learn/speech-input), [Interruptions](https://docs.pipecat.ai/pipecat/fundamentals/interruptions), [Plivo: Tune Barge-In](https://docs.plivo.com/docs/voice-agents/audio-streaming/integration-guides/pipecat/advanced-features); LiveKit: [Solving end-of-turn detection](https://livekit.com/blog/solving-end-of-turn-detection), [Turn Detector v1.1](https://livekit.com/blog/turn-detector-v1-1), [EOT leaderboard](https://livekit.com/benchmarks/eot-bench); OpenAI: [Realtime VAD](https://developers.openai.com/api/docs/guides/realtime-vad).
11. **Sandbox** — Codex: [Agent approvals & security](https://developers.openai.com/codex/sandbox), [Recommended configuration](https://developers.openai.com/codex/cyber-safety/recommended-configuration), [Inside the Codex sandbox](https://openai.com/index/inside-the-codex-sandbox), [AgentProofKit: Codex sandbox](https://agentproofkit.com/codex-sandbox) (Windows MXC/elevated/unelevated); Hermes: [Configuration](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/configuration.md) (terminal backends), [Bubblewrap plugin](https://hermes-agent.nousresearch.com/marketplace/bubblewrap).
12. **Проактивный коллега** — AWS LMA: [Live Guidance](https://aws-samples.github.io/amazon-transcribe-live-meeting-assistant/live-guidance/), [Meeting Assistant](https://aws-samples.github.io/amazon-transcribe-live-meeting-assistant/meeting-assistant/); [meeting-copilot](https://github.com/masrisystems/meeting-copilot); [JoinIn Pulse](https://joinin.ai/pulse/); научная работа: [Real-Time Proactive Agents for Grounded Suggestions and Action Execution in Meetings](https://hdl.handle.net/11583/3017834).
13. **Action items** — [Zoho: 7-Step Workflow](https://zoho.com/workplace/articles/ai-meeting-notes.html), [ONES: accountability](https://ones.com/blog/how-teams-can-use-ai-to-draft-meeting-action-items-and-keep-ownership-and-follow-up-accountable), [AI Productivity Wizard: 3 Passes](https://aiproductivitywizard.com/turn-meeting-notes-into-action-items-with-ai).
