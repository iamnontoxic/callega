# Исследование рынка: AI Meeting-ассистенты и Meeting MCP-экосистема для MeetBot

> Дата среза данных: декабрь 2026 г. Все цены, лицензии, звёзды GitHub и технические ограничения основаны на публичной документации, репозиториях и актуальных обзорах (ссылки приведены в тексте и в разделе «Источники»).

---

## 1. Executive Summary

### Позиционирование MeetBot

**MeetBot** — это open-source, local-first meeting-агент и универсальный MCP-сервер (`stdio` + `Streamable HTTP/SSE`) с нативным Windows-приложением в 1 клик, который даёт любому AI-агенту (Hermes Agent, Claude Desktop/Code, Cursor, Windsurf и др.) полноценные «уши, глаза и голос» на созвонах в **Google Meet** и **Яндекс Телемосте** (с расширяемой архитектурой под Zoom, Teams и Jitsi) — без виртуальных аудиодрайверов, без облачной зависимости и без платного paywall на MCP. В отличие от пассивных локальных блокнотов (Anarlog/Hyprnote, Meetily, Minutes), которые лишь читают системный звук и отдают read-only текст, и в отличие от тяжёлых Docker-ферм ботов (Vexa) или закрытых SaaS с почасовой оплатой (Recall.ai, Fireflies, Otter), MeetBot объединяет driverless WebRTC-перехват поканального аудио, событийный захват демонстрации экрана и прозрачный Agent Audit Trail в одном лёгком инструменте для Windows.

### 3 главных дифференциатора

1. **Driverless WebRTC + полноценный Windows-first стек с локальным RU/EN STT/TTS (без Docker и виртуальных кабелей).** На Windows у ключевых open-source лидеров критические пробелы: Anarlog (бывш. Hyprnote) на Windows всё ещё в бете и вообще не поддерживает встроенную on-device транскрибацию вне Apple Silicon; Vexa требует Docker/Linux-стек; Krisp требует установки и выбора виртуального аудиодрайвера в каждом приложении. MeetBot перехватывает WebRTC-треки напрямую (поканально по спикерам) и инжектирует звук через виртуальный WebAudio-микрофон без VB-Cable/BlackHole/PulseAudio, обеспечивая локальное распознавание RU+EN (GigaAM-v4 / faster-whisper) из коробки и нативную поддержку **Яндекс Телемоста** (рынок, где на GitHub буквально 0 зрелых MCP-решений).
2. **Event-driven Screen-Share Vision (0 FPS в простое) вместо 24/7-слежки или слепого аудио.** Подавляющее большинство meeting-ассистентов либо вообще не видят демонстрацию экрана (Krisp, Meetily, Anarlog, Vexa), либо ведут тяжёлую непрерывную запись всего рабочего стола (Screenpipe), либо шлют скриншоты в облако по горячей клавише (Cluely). Пайплайн MeetBot (`0 FPS в простое → Luma-Diff 160×90 → debounce → 64-bit dHash → WebP ring-buffer + Tier-1 текстовый дайджест`) даёт AI-агентам контекст слайдов, кода и дашбордов с минимальной нагрузкой на CPU/диск и без утечки приватных окон.
3. **Universal Active MCP Server + Agent Audit Trail бесплатно в open-source.** К концу 2026 года почти все коммерческие игроки выкатили MCP-серверы (Granola, Krisp, Fireflies, Otter, Recall.ai, Meetily Pro), но они либо закрыты paywall’ом (Meetily Pro — $10/мес, сырые транскрипты Granola MCP — только на платных тарифах), либо работают исключительно в режиме **read-only по прошедшим записям** (Recall.ai, Granola, Auricle, Minutes), либо привязаны к облаку. MeetBot предоставляет бесплатный open-source MCP (`stdio` + `Streamable HTTP/SSE`) с активным управлением присутствием на созвоне (в Phase 2 — двусторонний голос через TeraTTS v2 + barge-in ~1 мс) и встроенным **Agent Audit Trail**, показывающим, какой именно AI-агент подключался к какому созвону, что читал и какие действия совершал.

---

## 2. Конкурентная матрица

| Продукт | Модель / Лицензия | Бот vs локальный захват | Windows / Драйверы | RU/EN локальный STT / TTS | Screen-Share Vision | MCP & Agent Audit | Цена / Лимиты (дек. 2026) | Ключевые слабые места |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **MeetBot (наш продукт)** | Open-source, local-first | WebRTC-бот (driverless tap + WebAudio mic) | **Windows-first (1 клик)**, без VB-Cable / BlackHole / Docker | **Да:** локальный GigaAM-v4 / faster-whisper (RU+EN); Phase 2: TeraTTS v2 + barge-in ~1 мс | **Да:** Event-driven (0 FPS idle → Luma-Diff → dHash → WebP + Tier-1 дайджест) | **Да (бесплатно):** `stdio` + `Streamable HTTP/SSE`, активное управление + **Agent Audit Trail** | Бесплатно (open-source), без лимита минут | Новый бренд; на v1.0 фокус на Google Meet и Яндекс Телемост (Zoom/Teams/Jitsi — далее по roadmap) |
| **Granola** ([granola.ai](https://granola.ai)) | Закрытый SaaS | Локальный захват (без бота), системный звук + микрофон | macOS & Windows (без виртуального драйвера) | **Нет:** только облачный STT (31 язык), TTS нет | Частично: снимки shared-screen (напр. в Teams, Win11/macOS 14+) | Официальный hosted MCP (`mcp.granola.ai/mcp`, OAuth). Audit Trail агентов нет | Basic $0 (MCP: 30 дней, без сырых транскриптов); Business $14/мес; Enterprise $35/мес | Закрытый код; облачный STT; сырые транскрипты через MCP только платно; нет Телемоста и активного агента |
| **Krisp** ([krisp.ai](https://krisp.ai)) | Закрытый SaaS | Локальный захват (без бота) через виртуальный драйвер | Windows & macOS; **требует виртуальный аудиодрайвер** (выбор Krisp mic/speaker) | **Нет:** облачный STT (17+ языков); локально только шумодав/акцент | **Нет** | Официальный hosted MCP (`mcp.krisp.ai/mcp`, Streamable HTTP, 29 tools). Audit агентов нет | 7-day trial; Core $8/мес (год) / $16/мес; Advanced $15/мес (год) / $30/мес | Обязателен виртуальный драйвер; облачные транскрипты; нет Screen-Share vision; нет локального RU STT/TTS |
| **Hyprnote → Anarlog** ([fastrepl/anarlog](https://github.com/fastrepl/anarlog), 10.1k★) | Open-source (**MIT**) + Cloud Pro | Локальный захват (без бота), системный звук + микрофон | macOS стабилен; **Windows в бете**, без auto-stop/mic-detect | **На Windows — НЕТ встроенного on-device STT** (только Apple Silicon Mac; на Win нужен внешний Deepgram-сервер или облако); TTS нет | **Нет** | Локальный MCP + CLI на Free-тарифе (чтение БД + staged pending edits). Audit Trail нет | Free $0 (unlimited local/BYOK); Pro $14/мес ($140/год); Enterprise custom | Слабая поддержка Windows (beta, нет on-device STT); нет Screen-Share vision; нет активного бота/голоса |
| **Meetily** ([Zackriya-Solutions/meetily](https://github.com/Zackriya-Solutions/meetily), 33.4k★) | Open-source (**MIT** Community) + платный PRO | Локальный захват (без бота) | Windows x64 (`.exe`, Vulkan Whisper, нужен AVX2; CUDA — сборка из исходников) & macOS | **Да (STT):** локальный Whisper / Parakeet (RU через Whisper); TTS нет | **Нет** | **MCP (`meetily-pro mcp`, только `stdio`), CLI, API и speaker ID закрыты в PRO** | Community $0; PRO $10/user/мес (год, базовая $25/мес) | MCP и diarization/speaker ID за paywall; только `stdio`; нет Screen-Share; нет активного бота/голоса |
| **Screenpipe** ([screenpipe/screenpipe](https://github.com/screenpipe/screenpipe), 22.7k★, YC S26) | **Source-available** (Screenpipe Commercial License, не MIT для бизнеса) | Локальный 24/7 захват экрана + системного аудио | macOS, Windows, Linux | Частично: локальный Whisper (EN/RU), TTS нет | **Да (24/7):** непрерывный OCR/запись всего экрана, не event-driven для созвонов | Локальный REST API + MCP-сервер (поиск по истории). Audit агентов нет | Free (личное/некомм., лимит истории, 7 дней eval для бизнеса); от $21/мес | Смена лицензии на коммерческую source-available; тяжёлый 24/7 захват (CPU/диск/приватность); нет поканального WebRTC |
| **Fireflies.ai** ([fireflies.ai](https://fireflies.ai)) | Закрытый SaaS | Преимущественно бот (есть Chrome/desktop botless) | Веб + Desktop app + Chrome ext. | **Нет:** облачный STT (100+ языков, RU в beta); есть облачные Voice Agents на Pro | **Нет** (видеозапись с Pro, без keyframe-дайджеста для агентов) | Hosted MCP (`api.fireflies.ai/mcp`, OAuth). Audit Logs API только на Enterprise ($39) | Free (400 мин/команда, 20 one-time AI credits); Pro $10/мес (год); Business $19; Enterprise $39 | Облако в США; иски по BIPA (2026); «усталость от ботов»; разовые AI-кредиты; нет локального STT и Телемоста |
| **Otter.ai** ([otter.ai](https://otter.ai)) | Закрытый SaaS | Бот + Desktop app (Win/Mac) | Windows & macOS desktop app | **Нет:** облачный STT (~17 live-языков, слабая поддержка RU); TTS нет | **Нет** (слайды только частично в веб-конспектах) | Hosted Otter MCP на всех планах; API/webhooks только на Enterprise | Basic $0 (300 мин/мес, 30 мин/звонок); Pro $8.33/мес (год); Business $19.99/мес | Федеральный коллективный иск (wiretap/CIPA/BIPA — 13 авг. 2026 суд дал делу ход); жёсткие лимиты минут; нет локального STT |
| **Recall.ai** ([recall.ai](https://www.recall.ai)) | Закрытый B2B API/SDK | **Оба:** Meeting Bot API + Desktop Recording SDK | Desktop SDK поддерживает Windows & macOS | **Нет из коробки:** облачный STT (+$0.15/ч) или свой провайдер; output-media GPU-боты (+$1/ч) | Видеопоток / скриншоты через API (нужна своя обработка) | Hosted **read-only** MCP (`us-east-1.recall.ai/mcp`). Нет локального Agent Audit | 5 часов бесплатно, далее **$0.50/ч** (+$0.15/ч STT = $0.65/ч; +$1/ч GPU-бот) | Почасовая оплата масштабируется в большие счета; закрытый код; нет Яндекс Телемоста; нет готового Windows-приложения |
| **Vexa** ([Vexa-ai/vexa](https://github.com/Vexa-ai/vexa), 3.1k★) | Open-source (**Apache-2.0**) + Cloud SaaS | Авто-бот (Meet, Teams, Zoom; Jitsi WIP) | **Linux / Docker Engine ≥ 26** (контейнер на бота); Windows только через Docker Desktop | **Да (STT):** self-hosted faster-whisper; **TTS (`POST /speak`) возвращает 404 в open-core** | **Нет** | Встроенный MCP (`/mcp`) + REST + WebSocket. Audit Trail агентов нет | Бесплатно (self-hosted); платный Cloud SaaS | Тяжёлый Docker/k8s порог входа; нет 1-click Windows UI; ~4–7% строк без спикера при перебивании; нет TTS в open-core; нет Телемоста |
| **Cluely** ([cluely.com](https://cluely.com)) | Закрытый SaaS | Локальный захват аудио + скриншот по запросу (overlay) | Windows & macOS | **Нет:** облачный STT/LLM; TTS нет | По запросу: скриншот активного экрана в облачный LLM | **Нет MCP** и нет Audit Trail | Free Starter; Pro $19.99/мес; Pro + Undetectability **$149.99/мес** | Аудио и скриншоты уходят в облако (острые претензии по compliance/приватности); нет MCP; дорогой stealth-тариф |
| **Meeting MCP (GitHub-экосистема)** | Разрозненные OSS (MIT / GPL / AGPL) | В основном read-only доступ к локальным файлам или обёртки над API | Преимущественно macOS/Linux CLI или веб-токены | Только у части локальных (Whisper/Parakeet); TTS почти отсутствует | Редко (OCR активного окна в LokalBot/Auricle; нет WebRTC keyframe-пайплайна) | Read-only MCP (`stdio` или локальный HTTP); единичные зачатки аудита (`Auricle`) | Бесплатно (OSS) | Фрагментация, заброшенность, сложная настройка OAuth/CLI, отсутствие активных ботов, голоса и Яндекс Телемоста |

### Ключевые наблюдения по конкурентам
- **Юридическое давление на облачные боты (2026):** 13 августа 2026 года федеральный суд США (Northern District of California) разрешил продолжить рассмотрение ключевых претензий в коллективном иске против **Otter.ai** (федеральный Wiretap Act, CIPA, BIPA); параллельно развиваются BIPA-иски против **Fireflies.ai** ([RecordingLaw](https://www.recordinglaw.com/news/otter-ai-wiretap-lawsuit-explained/), [tl;dv](https://tldv.io/blog/ai-meeting-recorder-lawsuits/)). Это резко ускорило спрос на **local-first и self-hosted** решения с явным контролем пользователя.
- **«Стеклянный потолок» Windows у open-source лидеров:** **Anarlog (ex-Hyprnote)** честно документирует, что встроенный on-device STT работает только на Apple Silicon, а Windows-сборка находится в бете без авто-детекта микрофона ([docs.anarlog.so](https://docs.anarlog.so/help)). **Meetily** даёт Windows-инсталлятор, но закрыл MCP и speaker ID за подпиской PRO ([meetily.ai/mcp](https://meetily.ai/mcp)). **Screenpipe** перешёл на проприетарную source-available лицензию для коммерческого использования ([screenpipe/LICENSE.md](https://github.com/screenpipe/screenpipe/blob/main/LICENSE.md)).

---

## 3. Анализ Meeting MCP-экосистемы на GitHub

По состоянию на декабрь 2026 года поиск на GitHub по запросу `meeting mcp` находит **911 публичных репозиториев**, однако экосистема сильно фрагментирована и распадается на 4 неравномерных кластера:

### Кластер A: Официальные облачные MCP от SaaS-вендоров (закрытые, read-heavy)
- **Granola MCP** (`https://mcp.granola.ai/mcp`), **Krisp MCP** (`https://mcp.krisp.ai/mcp`, 29 инструментов, только Streamable HTTP), **Fireflies MCP** (`https://api.fireflies.ai/mcp`), **Otter MCP**, **Zoom MCP** ([developers.zoom.us/docs/mcp](https://developers.zoom.us/docs/mcp/)), **Recall.ai MCP** (`https://us-east-1.recall.ai/mcp`, read-only).
- **Проблема:** работают как «архивариусы» поверх чужого облака — привязаны к платным подпискам, не дают локального контроля над данными, не позволяют агенту активно участвовать в звонке.

### Кластер B: Open-source Meeting Bot API с MCP
- **[Vexa-ai/vexa](https://github.com/Vexa-ai/vexa)** (3 074★, Apache-2.0) — самый зрелый OSS-бот (Meet, Teams, Zoom) с `/mcp` и WebSocket-стримом. Но это серверный Docker/k8s-стек под Linux, а не настольное приложение, и голосовая озвучка (`POST /speak`) в open-core возвращает `404`.
- **[Meeting-BaaS/meeting-mcp](https://github.com/Meeting-BaaS/meeting-mcp)** (30★, MIT) — MCP-обёртка над платным Meeting BaaS.
- **[wanderingstan/vibeconf-app](https://github.com/wanderingstan/vibeconf-app)** (46★, MIT) — ранняя попытка сделать AI-агентов активными участниками звонков.

### Кластер C: Локальные пассивные notetakers с read-only MCP
- **[silverstein/minutes](https://github.com/silverstein/minutes)** (1 645★, MIT) — отличный local-first проект (Markdown в `~/meetings/`, `npx minutes-mcp`), но фокус на macOS/Linux CLI; нет нативного Windows-инсталлятора, нет Screen-Share и нет активного бота.
- **[Knuckles92/OpenWhisper](https://github.com/Knuckles92/OpenWhisper)** (333★, MIT) — локальная диктовка и заметки с MCP.
- **[stevyhacker/LokalBot](https://github.com/stevyhacker/LokalBot)** (141★, GPL-3.0) — локальные заметки, screen recall и read-only MCP.
- **[Valtora/Nojoin](https://github.com/Valtora/Nojoin)** (90★, AGPL-3.0) — self-hosted запись из браузера без бота.
- **[ManeeshJupalle/Auricle](https://github.com/ManeeshJupalle/Auricle)** (2★, MIT, ранний v0.5.5) — примечателен тем, что первым для Windows попытался совместить локальный MCP (4 read-only инструмента) с журналом обращений агентов (`AGENT` badge в ledger) и локальным OCR активного окна (`Windows.Graphics.Capture` + `Windows.Media.Ocr`).

### Кластер D: Тонкие обёртки над Google Meet / Zoom / Granola и «пустыня» Яндекс Телемоста
- **Google Meet / Zoom MCP** (`echelon-ai-labs/zoom-mcp`, `ajramos/mcp-gsuite-enhanced` — 12★, `DuongNAD/google-meet-mcp` — 7★, `dtannen/google-meet-mcp` — 0★): в основном это обёртки над календарём/REST API (создать ссылку, получить список встреч), требующие ручной возни с Google Cloud Console OAuth JSON и **не умеющие слушать реальный аудиопоток или видеть экран**.
- **Неофициальные Granola MCP** (`proofsh/granola-mcp-server` — 94★, `pedramamini/GranolaMCP` — 47★, `varadhjain/granola-claude-plugin` — 51★, уже deprecated после шифрования кэша Granola).
- **Яндекс Телемост MCP:** по поиску `telemost mcp` на всём GitHub всего **5 репозиториев** с максимумом **1 звезда** (`mikhaylov-ya/telemost-mcp` — 1★, остальные 0★). Для русскоязычного корпоративного и инженерного сегмента это полностью свободная ниша.

### Какие UX/DX дыры закрывает MeetBot
1. **Нулевой DevOps-порог на Windows:** вместо `Docker ≥ v26 + make all + .env` (Vexa) или ручного Google Cloud OAuth JSON (google-meet-mcp) — один Windows-инсталлятор и копирование одной строчки MCP-конфига (`stdio` или `Streamable HTTP/SSE`).
2. **От read-only архива к real-time присутствию и действию:** существующие локальные MCP читают вчерашние заметки; MeetBot даёт агенту живой поканальный транскрипт, свежие keyframes демонстрации экрана и (в Phase 2) двусторонний голос с barge-in ~1 мс.
3. **Бесплатный MCP без paywall и с Agent Audit Trail:** закрывает главную боль пользователей Meetily (где MCP платный) и страх корпоративных команд перед бесконтрольным доступом AI-агентов к созвонам.
4. **Нативный RU+EN локальный STT + Яндекс Телемост:** закрывает разрыв для СНГ/RU-команд, которым Whisper-only или облачные US-сервисы не подходят по качеству русской речи и требованиям безопасности.

---

## 4. UX-паттерны лидеров: что взять в Windows UI, а чего избегать

Анализ публичных UX-разборов **Granola** ([AI UX Playground](https://aiuxplayground.com/teardowns/granola/meeting-notes), [OpenSourceCEO](https://www.opensourceceo.com/p/granola-zero-to-one), [How I Design at Granola](https://www.youtube.com/watch?v=4-l_s0TiddE)), **Anarlog/Hyprnote** ([docs.anarlog.so](https://docs.anarlog.so/help)) и **Linear / Raycast** ([Setproduct Command Palette Guide](https://www.setproduct.com/blog/command-palette-ui-design-guide)) показывает, почему пользователи влюбляются в быстрые desktop-утилиты и бросают перегруженные «комбайны».

### Что взять в Windows UI MeetBot
1. **Кнопка «Crisis Averted» (Granola):** компактное системное уведомление за 1 минуту до созвона (или автодетект открытой ссылки Meet/Телемост) — **1 клик** подключает MeetBot, открывает компактную панель статуса и сразу ставит фокус на работу. Никаких «50 вкладок браузера».
2. **Спокойный, незахламлённый canvas с цитированием источников (Granola):** во время звонка пользователь не должен «управлять интерфейсом». Компактный индикатор живого захвата (спикеры + счётчик захваченных слайдов/keyframes), а после звонка — структурированный дайджест, где наведение/клик на тезис или действие показывает точную реплику спикера и миниатюру экрана (source-grounded citations).
3. **Контроль агентских правок — `Pending Edit` и прозрачный Audit Ledger (Anarlog + Auricle):** если MCP-агент предлагает изменить конспект, создать задачу или зайти на звонок, UI показывает чёткий бейдж агента (`Hermes`, `Cursor`, `Claude`) и временную шкалу: *кто, когда, какой инструмент вызвал и что прочитал*. Это превращает «чёрный ящик» MCP в управляемый пульт доверия.
4. **Command Palette `Ctrl+K` по канону Linear и Raycast:**
   - Мгновенный вызов из любой точки приложения, фокус сразу в строке ввода, **fuzzy-поиск с подсветкой совпавших символов** и ранжирование по **frecency** (частота + недавность).
   - Вложенные подстраницы с хлебными крошками (`Backspace` на пустом поле = шаг назад, `Esc` = закрыть; никогда не путать «назад» и «закрыть»).
   - **Action Panel** (как в Raycast): `Enter` — главное действие (напр. открыть созвон / скопировать MCP-ссылку), `Ctrl+Enter` — вторичное (напр. экспортировать Markdown с keyframes).
   - Режимные префиксы (`>` команды, `@` спикеры, `#` теги/агенты).
5. **Zero-account local-first старт (Anarlog / Meetily):** первый запуск не требует регистрации и кредитной карты — мастер в 3 шага проверяет железо, скачивает выбранную локальную модель (GigaAM-v4 / faster-whisper) с прогресс-баром и в 1 клик генерирует конфиг для Claude Desktop / Cursor / Windsurf / Hermes.

### Чего категорически избегать
1. **Командный UI «в реальном времени» и автодополнение во время разговора (урок Granola):** основатели Granola выбросили первые два прототипа (live-команды «зафиксируй это» и Tab-autocomplete), потому что в живом разговоре у человека нет когнитивного ресурса управлять AI-интерфейсом.
2. **Сложное совместное редактирование в стиле Google Docs внутри desktop-клиента (урок Granola):** команда Granola удалила уже готовый collaborative editing после месяцев разработки — в спешке перед созвоном пользователи не понимали границы «приватное vs общее».
3. **Перегруженность системными настройками в Command Palette (антипаттерн Raycast):** в `Ctrl+K` должны быть только действия по созвонам, моделям, агентам и MCP, а не десятки мелких чекбоксов.
4. **Навязчивый 24/7-захват и скрытность без явного согласия (антипаттерны Screenpipe и Cluely):** пользователь должен в любой момент видеть, идёт ли запись/захват экрана, и иметь одну заметную кнопку **Pause / Mute / Leave** + явную политику приватности (всё хранится локально по умолчанию).
5. **Тихий сбой при офлайне или отсутствии модели:** если локальная модель ещё качается или MCP-порт занят, UI обязан показывать точную причину и 1-клик действие восстановления (как в 8 обязательных состояниях палитры Linear).

---

## 5. Killer-фичи v1.0 (MVP) vs v2.0 (Phase 2) и позиционирование для GitHub README

### Матрица фич: v1.0 (MVP) vs v2.0 (Phase 2)

| Направление | **v1.0 (MVP — «Уши, глаза и MCP-мост»)** | **v2.0 (Phase 2 — «Голос и автономный участник»)** |
| :--- | :--- | :--- |
| **Платформы созвонов** | **Google Meet** + **Яндекс Телемост** (driverless WebRTC tap) | Расширение адаптеров на **Zoom, Microsoft Teams, Jitsi** |
| **Аудио и STT** | Поканальный захват по спикерам + локальный real-time STT (**GigaAM-v4** для RU, **faster-whisper** для EN/multilingual), без виртуальных драйверов | Адаптивный выбор модели на лету, кастомный словарь терминов команды, локальная постобработка шумов |
| **Screen-Share Vision** | Event-driven Keyframe Capture (`0 FPS idle → Luma-Diff 160×90 → debounce → 64-bit dHash → WebP ring-buffer`) + **Tier-1 текстовый дайджест** через MCP | Интерактивный визуальный Q&A по слайдам/коду в реальном времени, экспорт Markdown-конспекта со встроенными кадрами |
| **MCP & Agent Audit** | Универсальный MCP (`stdio` + `Streamable HTTP/SSE`), 1-клик автоконфиг для Hermes / Claude / Cursor / Windsurf, **Agent Audit Trail** (кто, когда, что читал/делал) | Гранулярные политики доступа по агентам (RBAC/scopes: read-only vs speak), webhook-триггеры и live-подписки на события звонка |
| **Голосовой диалог** | Базовый `say` / диагностика WebAudio-микрофона (опционально) | **Full-duplex Voice Dialogue:** локальный **TeraTTS v2** + streaming LLM + **barge-in ~1 мс** (перебивание голосом в реальном времени) |
| **Windows UX** | Быстрый нативный/лёгкий Windows-инсталлятор (1 клик), `Ctrl+K` Command Palette, живая карточка созвона, экспорт Markdown/JSON | Интеграция с календарём («Crisis Averted» уведомление за 1 мин), кросс-митинг поиск и локальный RAG-чат |

### Формула позиционирования для GitHub README

#### Tagline (варианты для шапки README)
- **EN (основной для GitHub):** *«Open-source, local-first meeting agent & universal MCP server for Windows — give Claude, Cursor, Windsurf, and Hermes real-time ears, screen-share vision, and voice in Google Meet & Yandex Telemost. Zero virtual audio drivers. Zero cloud lock-in.»*
- **RU:** *«Open-source, local-first meeting-агент и универсальный MCP-сервер для Windows: поканальная локальная транскрибация (RU+EN), событийный захват демонстрации экрана и Agent Audit Trail для Google Meet и Яндекс Телемоста — без виртуальных драйверов и облачной подписки.»*

#### Целевые аудитории (ICP)
1. **AI-разработчики и пользователи агентных IDE (Cursor, Windsurf, Claude Code, Hermes Agent):** хотят, чтобы их агент прямо во время или сразу после созвона видел обсуждённые экраны/архитектуру, читал точный транскрипт по спикерам и создавал PR/тикеты — без оплаты $10–$39/мес за закрытый SaaS.
2. **Инженерные и продуктовые команды в РФ/СНГ (Яндекс Телемост + Google Meet):** нуждаются в качественном **локальном русском STT** (GigaAM-v4) и поддержке Телемоста, которых нет ни у Granola, ни у Otter, ни у Recall.ai, ни у Vexa.
3. **Privacy-conscious специалисты на Windows (консалтинг, финтех, R&D, Enterprise):** не могут отдавать созвоны в облака США (на фоне исков к Otter/Fireflies и коммерциализации Screenpipe), но при этом «выпали» из Apple-Silicon-ориентированной экосистемы (Anarlog/Hyprnote, Minutes).

#### Почему люди поставят звезду на GitHub (Star-Magnets)
1. **«It actually works on Windows in 1 click»:** на фоне беты Anarlog без локального STT на Windows и Docker-монстра Vexa — чистый Windows-инсталлятор без VB-Cable/BlackHole вызывает немедленный вау-эффект.
2. **Бесплатный универсальный MCP без paywall:** прямой контраст с Meetily Pro ($10/мес за MCP) и Granola (платный доступ к сырым транскриптам).
3. **Уникальный технический «крючок» в README:** честная архитектурная схема driverless WebRTC tap + `0 FPS → Luma-Diff → dHash` Screen-Share pipeline + живой скриншот **Agent Audit Trail** (разработчики ставят звёзды за инженерную элегантность и прозрачность безопасности).
4. **Демо-гифка за 15 секунд:** *ссылка на Meet/Телемост → 1 клик → живой транскрипт по спикерам + захваченный слайд → запрос из Cursor/Claude по MCP → ответ со ссылкой на спикера и кадр*.

---

## Источники

1. Granola Pricing & MCP Docs — [granola.ai/pricing](https://granola.ai), [docs.granola.ai/help-center/sharing/integrations/mcp](https://docs.granola.ai/help-center/sharing/integrations/mcp), [granola.ai/integrations/microsoft-teams](https://granola.ai/integrations/microsoft-teams), [aicraftbook.com/mcp/granola-mcp](https://aicraftbook.com/mcp/granola-mcp)
2. Krisp Pricing & MCP — [krisp.ai/pricing](https://krisp.ai/pricing/), [help.krisp.ai/hc/en-us/articles/25396920405148-Krisp-MCP](https://help.krisp.ai/hc/en-us/articles/25396920405148-Krisp-MCP), [krisp.ai/ai-note-taker/mcp](https://krisp.ai/ai-note-taker/mcp)
3. Anarlog (ex-Hyprnote) — [github.com/fastrepl/anarlog](https://github.com/fastrepl/anarlog), [anarlog.so/about](https://anarlog.so/about), [docs.anarlog.so/help](https://docs.anarlog.so/help), [parrotnotes.app/blog/hyprnote-review](https://parrotnotes.app/blog/hyprnote-review)
4. Meetily — [github.com/Zackriya-Solutions/meetily](https://github.com/Zackriya-Solutions/meetily), [meetily.ai/pricing](https://meetily.ai/pricing), [meetily.ai/mcp](https://meetily.ai/mcp), [docs.meetily.ai/developers/mcp](https://docs.meetily.ai/developers/mcp)
5. Screenpipe — [github.com/screenpipe/screenpipe](https://github.com/screenpipe/screenpipe), [github.com/screenpipe/screenpipe/blob/main/LICENSE.md](https://github.com/screenpipe/screenpipe/blob/main/LICENSE.md), [promptquorum.com/power-local-llm/screenpipe-review](https://www.promptquorum.com/power-local-llm/screenpipe-review)
6. Fireflies.ai & Otter.ai — [fireflies.ai/pricing](https://fireflies.ai/pricing), [docs.fireflies.ai/getting-started/mcp-configuration](https://docs.fireflies.ai/getting-started/mcp-configuration), [otter.ai/pricing](https://otter.ai/pricing), [superdupr.com/blog/otter-ai-pricing](https://superdupr.com/blog/otter-ai-pricing), [recordinglaw.com/news/otter-ai-wiretap-lawsuit-explained](https://www.recordinglaw.com/news/otter-ai-wiretap-lawsuit-explained/), [tldv.io/blog/ai-meeting-recorder-lawsuits](https://tldv.io/blog/ai-meeting-recorder-lawsuits/)
7. Recall.ai — [recall.ai/pricing](https://www.recall.ai/pricing), [docs.recall.ai/docs/mcp](https://docs.recall.ai/docs/mcp)
8. Vexa — [github.com/Vexa-ai/vexa](https://github.com/Vexa-ai/vexa)
9. Cluely — [cluely.com/pricing](https://cluely.com/pricing), [renekin.com/blog/cluely-pricing](https://renekin.com/blog/cluely-pricing), [proctor360.com/blog/is-cluely-safe-data-privacy-risks](https://proctor360.com/blog/is-cluely-safe-data-privacy-risks)
10. GitHub Meeting MCP Ecosystem — [silverstein/minutes](https://github.com/silverstein/minutes), [Knuckles92/OpenWhisper](https://github.com/Knuckles92/OpenWhisper), [stevyhacker/LokalBot](https://github.com/stevyhacker/LokalBot), [Valtora/Nojoin](https://github.com/Valtora/Nojoin), [ManeeshJupalle/Auricle](https://github.com/ManeeshJupalle/Auricle), [Meeting-BaaS/meeting-mcp](https://github.com/Meeting-BaaS/meeting-mcp), [echelon-ai-labs/zoom-mcp](https://github.com/echelon-ai-labs/zoom-mcp), [developers.zoom.us/docs/mcp](https://developers.zoom.us/docs/mcp/)
11. UX Teardowns — [aiuxplayground.com/teardowns/granola/meeting-notes](https://aiuxplayground.com/teardowns/granola/meeting-notes), [opensourceceo.com/p/granola-zero-to-one](https://www.opensourceceo.com/p/granola-zero-to-one), [setproduct.com/blog/command-palette-ui-design-guide](https://www.setproduct.com/blog/command-palette-ui-design-guide)
