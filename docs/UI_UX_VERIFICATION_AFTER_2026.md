# Форензик UI/UX-верификация Callega Desktop v2 (AFTER Overhaul — 2026)

**Дата проведения:** 16 декабря 2026  
**Базовый эталон (BEFORE):** `D:/projects/hermes-meeting-plugins/docs/UI_UX_FORENSIC_AUDIT_2026.md` (индекс качества **`6.0 / 10`**, 6 блокеров **P0**, 10 дефектов **P1**, 6 замечаний **P2**).  
**Объект верификации (AFTER):** Свежая продакшен-сборка фронтенда `D:/projects/hermes-meeting-plugins/apps/desktop/dist` (`index-DcphoG4C.js`, `index-DhMQ0eha.css`), раздаваемая свежесобранным изолированным экземпляром `callega-daemon.exe` (`C:/Users/pc/AppData/Local/hermes/cache/scratch/cargo-test-w2/debug/callega-daemon.exe`) на `http://127.0.0.1:47821` (same-origin) с чистым изолированным каталогом данных `CALLEGA_DATA_DIR=C:/Users/pc/AppData/Local/hermes/cache/scratch/callega-audit-after-data` (SQLite `user_version = 3`).  
**Инструментарий:** Python Playwright (`D:/projects/hermes-meeting-plugins/.venv/Scripts/python.exe -B`, `channel='chrome'`, Desktop `1440×900` / `1280×800`, Mobile Touch `390×844` с `is_mobile=True, has_touch=True`, Dynamic Island `/?view=island` в окнах `224×44`, `396×156`, `268×48`), полная DOM/WCAG/Focus/SQLite-телеметрия (`audit_results.json`, 46 состояний) + визуальная инспекция скриншотов через `vision_analyze`.  
**Изоляция и безопасность:** Исходный код приложения (`apps/**`, `crates/**`, `packages/**`) и пользовательский профиль `%LOCALAPPDATA%/Callega` не модифицировались. Все pairing-токены и QR-секреты замаскированы (`[REDACTED]`). Временный процесс `callega-daemon.exe` (`PID 28044`) штатно остановлен в блоке `finally:` с контрольной HTTP-проверкой освобождения порта (`daemon_stopped_verified: true`).

---

## 1. Итоговая таблица оценок: BEFORE vs AFTER (Executive Scorecard)

| Измерение (Dimension) | BEFORE (`UI_UX_FORENSIC_AUDIT_2026.md`) | AFTER (v2 Overhaul) | Дельта | Ключевой вердикт верификации |
| :--- | :---: | :---: | :---: | :--- |
| **Visual Craft** (Визуальное мастерство) | `7.8 / 10` | **`9.4 / 10`** | **`+1.6`** | Безупречная монохромная эстетика v2 в `Dark Graphite` и `Light Paper`: 3 чётких встроенных SVG-слайда `1280×720` без единой битой иконки (`P0-05`), анимированный Voice Orb в `LivePresenceHeader`, геометрические аватары с тумблером виртуальной камеры, карточка `«Статус приватности»` и ноль инженерного жаргона (`409`, `Barge-in`, `floor control`). |
| **Layout & Hierarchy** (Компоновка и иерархия) | `6.8 / 10` | **`9.3 / 10`** | **`+2.5`** | Флагманский двухколоночный режим `«Конспект + Эфир»` на `1440×900` и `1280×800`, сбалансированный стартовый экран с 3 шагами (`contentBottom: 685px` из `900px`, `P2-01`), контекстное скрытие панели `«Сказать в звонок...»` в лобби, на слайдах и в чистом конспекте (`P1-02`), устранение дубля `«Собрать отчёт»` (`P1-03`). Минус `0.7` за дублирование кнопки `«Поиск Ctrl K»` в глобальной и локальной шапках на десктопе. |
| **Polish & Micro-bugs** (Полировка и микро-баги) | `5.9 / 10` | **`9.1 / 10`** | **`+3.2`** | Динамический CTA `«Подключить бота»` → `«Подключить с голосом»` (`P1-04`), сквозной бейдж `«Демо»` во всех экранах (`P2-04`), переключение `«Скрыть QR-код»` и дедупликация тултипов острова (`P2-03`), сохранение чекбоксов задач `1 / 2 готово` после `reload()`, прыжок по таймкоду главы с подсветкой `.utterance-flash-ring`. Минус `0.9` за двойной крестик `×` в `input[type="search"]` истории встреч и нетронутый `P2-06` в `main.tsx`. |
| **Light Theme Quality** (Светлая тема `Light Paper`) | `5.8 / 10` | **`9.2 / 10`** | **`+3.4`** | Все целевые контрасты WCAG AA выведены в зелёную зону: `Ctrl+Alt+D` вырос с `3.62:1` до **`8.07:1`**, `Ctrl K` — **`9.15–16.17:1`**, зелёные статусы `«В звонке»`/`«Локально»` — с `4.49:1` до **`6.38:1`**, левые полосы спикеров `.chat-speaker-tone-*` — **`3.16:1`**, рамка QR-блока отчётливо видна (`rgba(13,14,16,0.17)`), а hover-рамка Dynamic Island темнеет до `rgba(13,14,16,0.28)`. Минус `0.8` за `opacity-80` на суффиксе таймера `· 12:11` (`4.13:1`). |
| **Narrow / Mobile (`390×844` Touch)** | `4.4 / 10` | **`9.4 / 10`** | **`+5.0`** | **100% устранение всех мобильных вылетов (`docOverflowX = 0`, `clippedOrOverflow = 0` на всех экранах):** портал `ExportShareMenu` зажат в `[8..244]×[432.5..771.3]` (`P0-01`), футер `BotSettingsModal` умещён в `16..374px` (`P0-02`), `SettingsDrawer` раскрыт на весь экран `390×844` с сеткой вкладок `2×2` (`366===366px`, `P0-03`, `P1-09`), URL запуска расширен с `65px` до **`268px`** (`P1-05`), инпут озвучки — до **`270px`** (`P1-06`), архетипы в `BotCreatorModal` перестроены в 1 колонку (`P2-05`). |
| **Island (`/?view=island`)** | `6.4 / 10` | **`9.3 / 10`** | **`+2.9`** | Полностью устранён нижний срез рамки и тени: в `224×44` капсула занимает `top: 4px..bottom: 40px` (`h=36px`), в `268×48` при диктовке — `top: 4px..bottom: 44px` (`h=40px`) (`P1-01`). На капсуле диктовки добавлены видимые и доступные с клавиатуры кнопки `«Остановить диктовку»` и `«Отменить диктовку»` (`P1-10`). Иконочные кнопки расширенного острова увеличены с `28×28px` до `32×32px`. |
| **Accessibility & Keyboard** (Доступность и клавиатура) | `4.9 / 10` | **`9.0 / 10`** | **`+4.1`** | Все **5 из 5** модальных слоёв (`BotCreatorModal`, `BotSettingsModal`, `ScreenLightbox`, `MeetingCommandPalette` `Ctrl+K`, `SettingsDrawer`) имеют `role="dialog"`, `aria-modal="true"`, строгий `useFocusTrap` (`focus_escaped: false` за 10+ нажатий `Tab`), закрытие по `Escape` с возвратом фокуса на триггер (`P0-06`), удержание фокуса при смене темы и `0` вложенных `<button>` внутри `role="button"` (`FE-006`). Минус `1.0` за компактные второстепенные мишени `<36px` (`P1-08` — `PARTIAL`). |
| **ИТОГОВЫЙ ИНДЕКС КАЧЕСТВА UI/UX** | **`6.0 / 10`** | **`9.2 / 10`** | **`+3.2`** | **Релизный уровень качества: `0` блокеров P0 (6/6 закрыто), `9/10` P1 полностью закрыты (`1` частичный по размерам мелких чипов `P1-08`), `0` ошибок рантайма/сети и полная изоляция Demo от SQLite v3.** |

### Сводка автоматизированной рантайм-телеметрии (`audit_results.json`)
- **Проверено состояний и вьюпортов:** `46` PNG-скриншотов (`01`–`45` + `35b`)
- **Ошибки `console.error` / `pageerror`:** `0` / `0`
- **Упавшие сетевые запросы (`requestfailed`) / HTTP `4xx–5xx`:** `0` / `0`
- **Горизонтальный скролл документа (`docOverflowX` / `bodyOverflowX`):** `0px` / `0px` во всех **46 из 46** состояний
- **Вылеты и обрезка элементов за вьюпорт (`clippedOrOverflow`):** `0` во всех **46 из 46** состояний
- **Утечки клавиатурного фокуса из модальных окон (`focus_escaped`):** `0` из `5` диалогов

---

## 2. Поэлементная матрица верификации дефектов P0 и P1 (и P2)

### 2.1. Блокеры P0 (`P0-01` .. `P0-06`) — **6 / 6 PASS**

| ID | Компонент / Экран | Проблема BEFORE | Статус AFTER | Точные замеры DOM + визуальное подтверждение (`vision_analyze`) |
| :--- | :--- | :--- | :---: | :--- |
| **P0-01** | `ExportShareMenu` (`390×844` Mobile) | Вылет влево (`left: -27.4px`) и вниз (`bottom: 991.5px > 844px`), обрезка иконок и текста | **PASS** | Рендер через `createPortal` с авто-переворотом вверх и зажимом по вьюпорту: `left: 8px`, `right: 244px` (`<= 390px`), `top: 432.5px`, `bottom: 771.3px` (`<= 844px`), `width: 236px`, `height: 338.8px`. Все 9 пунктов меню читаются целиком (`33_mobile_export_menu_light_390x844.png`). |
| **P0-02** | `BotSettingsModal` — футер (`390×844` Mobile) | Кнопка `«Сохранить»` вылетала за правый край экрана (`right: 404.9px > 390px`) | **PASS** | Двухъярусный адаптивный футер: ряд 1 — `«Отмена»` (`left: 16..189px`) и `«Сохранить»` (`left: 197..374px <= 390px`); ряд 2 — `«Удалить бота»` (`left: 16..374px`). Ноль обрезки (`35_mobile_bot_settings_footer_dark_390x844.png`). |
| **P0-03** | `SettingsDrawer` — вкладки (`390×844` Mobile) | Лента `514px > 348px`, `«Система и API»` скрыта за краем, соседние вкладки разрезаны по буквам | **PASS** | Перестроено в сетку `2×2` (`tablistScrollWidth: 366px === tablistClientWidth: 366px`): 4 равные вкладки по `180×36px` (`left: 12..192` и `198..378`, `top: 45` и `87`), `anyTabTextClipped: false` (`36_mobile_settings_speech_dark_390x844.png`). |
| **P0-04** | `SettingsDrawer` — Tailscale URL (`390×844` & `1440×900`) | Длинный HTTPS URL пробивал правую рамку карточки; копируемый адрес резался без `...` | **PASS** | Строгий `truncate` (`text-overflow: ellipsis`) внутри границ контейнера: на `390×844` `urlLeft: 59px`, `urlRight: 204.1px <= cardRight: 204.1px`; на `1440×900` `urlRight: 962px <= cardRight: 962px` (`29`, `38`). |
| **P0-05** | `MeetingDetailView` — вкладка `«Слайды 3»` и лайтбокс | Все 3 демо-кадра и лайтбокс рендерили пустые блоки с системной иконкой битого `<img>` | **PASS** | Все 3 встроенных SVG-кадра (`Слайд 3`, `Слайд 5`, `Терминал`) и кадр в лайтбоксе загружены с `complete: true`, `naturalWidth: 1280`, `naturalHeight: 720`, `brokenPlaceholdersCount: 0` (`14`, `15`). |
| **P0-06** | `BotCreatorModal`, `BotSettingsModal`, `ScreenLightbox` (+ `Ctrl+K` Palette) | `initialFocusInside: false`, первый же `Tab` уводил фокус в фон; у лайтбокса не было `role="dialog"` | **PASS** | Все модальные окна имеют `role="dialog"`, `aria-modal="true"`, `initialFocusInside: true`, `focus_escaped: false` на серии из 10 нажатий `Tab`, закрываются по `Escape` и возвращают фокус точно на кнопку-триггер (`«Новый бот»`, `«Настроить бота Callega Коллега»`, `«Настройки»`). |

### 2.2. Дефекты P1 (`P1-01` .. `P1-10`) — **9 PASS, 1 PARTIAL**

| ID | Компонент / Экран | Проблема BEFORE | Статус AFTER | Точные замеры DOM + визуальное подтверждение (`vision_analyze`) |
| :--- | :--- | :--- | :---: | :--- |
| **P1-01** | `DynamicIslandView` (`224×44`, `268×48`, Dark & Light) | `.island-root` давал `50px`/`54px` высоты, срезая нижнюю рамку и тень; `:hover` в Light затирал рамку белым | **PASS** | В `224×44` `.island-root` = `0..44px`, капсула = `top: 4px..bottom: 40px` (`h=36px`); в `268×48` `.island-root` = `0..48px`, капсула = `top: 4px..bottom: 44px` (`h=40px`) — симметричный отступ `4px`, ноль клиппинга. В `Light Paper` рамка при `.hover()` темнеет с `rgba(13,14,16,0.16)` до `rgba(13,14,16,0.28)` (`39`–`41`, `44`–`45`). |
| **P1-02** | `MeetingDetailView` — панель `«Сказать в звонок...»` | Отображалась в статусе ожидания в лобби и поверх вкладок слайдов / AI-отчёта | **PASS** | В карточке встречи со статусом лобби (`18`) `speakInputRendered_P102: false`; во вкладке `«Слайды 3»` (`14`) `speakBarVisibleOnSlidesTab_P102: false`; в одноколоночном режиме `«Конспект»` `speakBarVisibleOnNotesOnly_P102: false`. Панель активна только при живом голосовом эфире. |
| **P1-03** | `MeetingDetailView` + `AiBriefingView` | Две конкурирующие кнопки `«Собрать отчёт»` и `«Пересобрать»` рядом друг с другом | **PASS** | `duplicateSobratOtchetCount_P103: 0`, `summaryActionBtnsCount: 1` — управление генерацией и шаблонами сосредоточено в единой панели `AiBriefingView` (`10`, `11`). |
| **P1-04** | `FarmWorkspace` — кнопка запуска при голосовом режиме | При выборе голосового участия кнопка оставалась с подписью `«Записать»` | **PASS** | Подпись главной кнопки синхронно меняется с `«Подключить бота»` (`Только запись`) на **`«Подключить с голосом»`** (`С голосом`) вместе с подсказкой под инпутом (`05`, `09`). |
| **P1-05** | `FarmWorkspace` — инпут ссылки на `390×844` | Поле ввода URL сжималось до `~65px` (`«Вставь...»`) | **PASS** | Трёхъярусная мобильная раскладка: ширина `<input>` составляет **`268px`** (`left: 73..341px`, `>= 260px`), переключатель `«Только запись / С голосом»` на 2-й строке, кнопка `«Подключить бота»` (`308px`) на 3-й строке (`30`, `31`). |
| **P1-06** | `MeetingDetailView` — мобильная панель озвучки (`390×844`) | Нижняя панель сжимала текстовое поле реплики до `< 115px` | **PASS** | Компактная шапка и перестроенная панель ввода расширили текстовый `<input>` `«Сказать в звонок...»` до **`270px`** (`left: 12..282px`) (`34_mobile_detail_transcript_dark_390x844.png`). |
| **P1-07** | Светлая тема `Light Paper` — контрастность WCAG AA | `Ctrl+Alt+D` (`3.62:1`), `LIVE` (`4.49:1`), невидимые левые полосы реплик, сливающийся QR-код | **PASS** | Замеренный контраст в `Light Paper`: `Ctrl+Alt+D` = **`8.07:1`**; `Ctrl K` (шапка / карточка) = **`16.17:1`** / **`9.15:1`**; зелёные статусы `«В звонке»`, `«Слушает эфир»`, `«Локально»` = **`6.38:1`**; вторичная подсказка режима = **`10.07:1`**; таймкод реплики `00:12` = **`7.23:1`**; левый бордер карточки спикера `.chat-speaker-tone-*` = **`3.16:1`** (`>= 3:1` WCAG 1.4.11); QR-рамка = `1px rgba(13,14,16,0.17)` + `box-shadow 1px rgba(13,14,16,0.15)` (`11`, `28`, `29`). |
| **P1-08** | Размеры интерактивных областей (`< 36×36px` / `< 44×44px`) | Кнопки расширенного острова `28×28px`, вкладки/чипы `25–32px` | **PARTIAL** | Основные кнопки, мобильные вкладки `SettingsDrawer` (`180×36px`) и CTA увеличены, а 6 кнопок расширенного острова выросли с `28×28px` до **`32×32px`** (`h-8 w-8`). Однако автоматический аудит всё ещё фиксирует `12–25` компактных второстепенных элементов `< 36px` на экран: кнопки расширенного острова `32×32px` (чипы переключения ботов `25.3px`), кнопки стопа/отмены в капсуле диктовки `24×24px` (ограничены высотой капсулы `40px`), кнопки `«Скачать · 243 МБ»` (`32px`) и таймкод-чипы глав (`22–28px`). |
| **P1-09** | `SettingsDrawer` на `390×844` Mobile | Парящее окно с зазорами ~54px сверху и снизу и жёстким срезом контента | **PASS** | Полноэкранный мобильный sheet на весь вьюпорт: `shellTop: 0px`, `shellHeight: 844px`, `shellWidth: 390px`, единая кнопка закрытия `×` (`36`–`38`). |
| **P1-10** | `DynamicIslandView` — остановка диктовки (`268×48`) | На капсуле активной диктовки отсутствовали кнопки остановки и отмены | **PASS** | Справа от таймера `00:14` добавлены контрастные круглые кнопки `«Остановить диктовку»` (`24×24px`, `right: 217px`) и `«Отменить диктовку»` (`24×24px`, `right: 245px`), обе последовательно фокусируются по `Tab` (`tabStop1`, `tabStop2`) в Dark и Light (`44`, `45`). |

### 2.3. Проверка замечаний P2 (`P2-01` .. `P2-06`) и новых архитектурных требований v2

| ID / Проверка | Статус | Доказательства (DOM / API / SQLite v3 / Скриншоты) |
| :--- | :---: | :--- |
| **P2-01** (Пустой стартовый экран Live Home) | **PASS** | Добавлен блок `«Готово к первой встрече»` с кнопкой `«Посмотреть демо»` и 3 карточками шагов (`01 Google Meet и Телемост`, `02 Живой конспект в эфире`, `03 Экспорт в 1 клик`), ноль упоминаний `callega-daemon` (`hasDaemonJargon: false`, `01`–`04`). |
| **P2-02** (Шум `«Доступно в приложении для ПК»` ×7 + фокус смены темы) | **PASS** | `desktopOnlyRepeatCount_P202: 0`; добавлен структурированный чек-лист готовности диктовки (`28`). При переключении `Тёмная` → `Светлая` внутри `SettingsDrawer` фокус остаётся на кнопке `«Светлая»` (`resetToCloseBtn: false`). |
| **P2-03** (`«Скрыть QR-код»`, дедупликация чипов острова, терминология) | **PASS** | Кнопка при открытом QR меняет текст на `«Скрыть QR-код»` (`29`); чипы ботов в расширенном острове дедуплицированы (`["Google Meet", "Яндекс Телемост"]`); термин унифицирован до `«AI-сводка»`. |
| **P2-04** (Сквозной индикатор демо-режима в `TopHeader`) | **PASS** | Янтарный бейдж `«Демо»` отображается в `TopHeader` как на главной странице (`05`, `06`, `09`), так и внутри `MeetingDetailView` на десктопе и мобильном (`10`, `11`, `14`, `34`). |
| **P2-05** (1-колоночные архетипы `BotCreatorModal` на `390×844` + `«Сбросить к пресету»`) | **PASS** | На `390×844` архетипы рендерятся просторным одноколоночным списком (`35b_mobile_bot_creator_light_390x844.png`); в `VoiceModeEditor` присутствует кнопка `«Сбросить к пресету»`. |
| **P2-06** (`consumeAuthParamsFromUrl()` для `/?view=island` в `main.tsx`) | **FAIL (P3)** | В `apps/desktop/src/main.tsx:50-52` сохранилось условие `if (!isIslandView) { consumeAuthParamsFromUrl(); }`. Внутри Tauri loopback это не влияет на работу, но при прямом открытии `/?view=island&token=[REDACTED]` в чистом внешнем браузере токен из query-строки не считывается. |
| **Флагманский Split View (`Конспект + Эфир`)** | **PASS** | Двухколоночный режим на `1440×900` и `1280×800` (`10`–`13`): Voice Orb, карточка 5-минутного дайджеста `«Что я пропустил?»`, 6 шаблонов (`Универсальный`, `Стендап`, `1:1`, `Продажи / Discovery`, `Технический разбор`, `Интервью`), 4 рецепта (`Follow-up письмо`, `Задачи для трекера`, `Риски`, `Пост в Telegram`), полоса баланса речи `Talk-Ratio` (`Никита 48%`, `Мария 37%`, `Callega Коллега 15%`), клик по главе `[00:12 ↗]` подсвечивает реплику `#101` кольцом `.utterance-flash-ring`, а отметка чекбокса задачи меняет счётчик `0 / 2 готово` → `1 / 2 готово` и **сохраняется после `page.reload()`**. |
| **Command Palette (`Ctrl+K`)** | **PASS** | Открывается по `Control+k` (`16`, `17`), удерживает фокус внутри `role="dialog"`, мгновенно фильтрует команды и встречи (запрос `«Слайды»` → `2` точных совпадения), закрывается по `Escape`. |
| **Семантика карточек (`FE-006`) и отсутствие жаргона** | **PASS** | `nestedInteractiveCount_FE006: 0` (нет `<button>` внутри `<div role="button">`); в `BotCreatorModal` и `BotSettingsModal` `jargonMatches: []` и присутствует тумблер `«Анимированный аватар в камере»` (`defaultChecked: true`). |
| **Backend Isolation (`FE-003`) & SQLite v3 Persistence** | **PASS** | Правки в Demo-режиме **не затронули** `GET /api/v1/bots` живого демона (`fe003_demo_edits_did_not_mutate_daemon: true`). Созданный через UI тестовый бот с выключенным тумблером камеры (`aria-checked="false"`) вернул `virtual_camera_avatar: false` в `GET /api/v1/bots`, записал `virtual_camera_avatar = 0` в таблицу `bot_profiles` изолированной БД `callega.db` (`PRAGMA user_version = 3`), после чего был штатно удалён (`deleted_cleanly: true`). |

---

## 3. Честный список оставшихся замечаний (Remaining Micro-Issues)

Блокеров релиза (**P0** или критических **P1**) в интерфейсе не осталось. При придирчивом визуальном и инструментальном осмотре зафиксированы 5 минорных точек дальнейшей полировки (уровень **P2–P3**):

1. **Двойной крестик очистки `×` в поиске по истории встреч (`09_demo_home_voice_cta_history_filter_dark_1440x900.png`, P2):** Поле фильтра `«Поиск по записям и репликам...»` в `FarmWorkspace` использует `<input type="search">`. При вводе текста (`1:1`) Chromium рисует нативный псевдоэлемент `::-webkit-search-cancel-button` вплотную к кастомной кнопке очистки React (`🔍 1:1  ×  ×`). *Рекомендация:* скрыть `input[type="search"]::-webkit-search-cancel-button { -webkit-appearance: none; display: none; }` в `tokens.css`.
2. **Дублирование кнопки `«Поиск Ctrl K»` на десктопе (`01`, `02`, `05`, `09`, `10`, `11`, P2):** На широких экранах кнопка `«Поиск Ctrl K»` одновременно присутствует в верхней глобальной панели `TopHeader` и на `~60px` ниже — в заголовке карточки `«Подключить бота к встрече»` / в шапке встречи `LivePresenceHeader`. Достаточно оставить глобальный триггер в `TopHeader`.
3. **Два пограничных микро-контраста чуть ниже `4.5:1` (`4.13:1` и `4.42:1`, P2):**
   - В светлой теме `Light Paper` (`11`, `13`, `15`, `17`) суффикс таймера `· 12:11` внутри зелёного бейджа `LivePresenceHeader` имеет класс `opacity-80`, что снижает контраст текста `11px` с `6.38:1` до **`4.13:1`**. Удаление `opacity-80` сразу даёт `6.38:1`.
   - В тёмной теме `MeetingCommandPalette` (`16`) подзаголовок выделенной строки (`«Двухколоночный вид на десктопе»`, `11.5px`, `rgb(147, 153, 166)` на `rgb(48, 51, 57)`) имеет контраст **`4.42:1`** (на `0.08` ниже порога `4.5:1`).
4. **Компактные второстепенные мишени `< 36px` (`P1-08` PARTIAL, P2):** Иконочные кнопки расширенного Dynamic Island составляют `32×32px` (чипы ботов `25.3px` высотой), кнопки остановки/отмены на узкой капсуле диктовки `268×48` — `24×24px`, а кнопки скачивания моделей STT и таймкод-чипы — `22–32px`.
5. **Чтение `?token=` на прямом маршруте `/?view=island` (`main.tsx:50-52`, `P2-06`, P3):** Вызов `consumeAuthParamsFromUrl()` по-прежнему обёрнут в `if (!isIslandView)`.

---

## 4. Витрина лучших скриншотов AFTER для демонстрации владельцу (8 ключевых кадров)

1. **Флагманский Split View (`Конспект + Эфир`, Dark Graphite `1440×900`):**  
   `C:/Users/pc/AppData/Local/hermes/cache/scratch/callega-audit-after/10_split_view_dark_1440x900.png`
2. **Флагманский Split View с интерактивным чек-листом задач и полосами спикеров (`Light Paper 1440×900`):**  
   `C:/Users/pc/AppData/Local/hermes/cache/scratch/callega-audit-after/11_split_view_actions_light_1440x900.png`
3. **Чистый стартовый экран с 3 шагами сценариев (`Live Home, Light Paper 1440×900`):**  
   `C:/Users/pc/AppData/Local/hermes/cache/scratch/callega-audit-after/02_home_live_light_1440x900.png`
4. **Вкладка `«Слайды 3»` с чёткими встроенными SVG-диаграммами `1280×720` (`Dark Graphite 1440×900`, фикс `P0-05`):**  
   `C:/Users/pc/AppData/Local/hermes/cache/scratch/callega-audit-after/14_detail_slides_dark_1440x900.png`
5. **Глобальная командная палитра `Ctrl+K` с клавиатурной навигацией (`Dark Graphite 1440×900`):**  
   `C:/Users/pc/AppData/Local/hermes/cache/scratch/callega-audit-after/16_command_palette_dark_1440x900.png`
6. **Мобильное меню экспорта `ExportShareMenu` без единого пикселя обрезки (`Light Paper 390×844`, фикс `P0-01`):**  
   `C:/Users/pc/AppData/Local/hermes/cache/scratch/callega-audit-after/33_mobile_export_menu_light_390x844.png`
7. **Мобильная полноэкранная панель настроек с сеткой `2×2` и карточкой `«Статус приватности»` (`Dark Graphite 390×844`, фикс `P0-03` & `P1-09`):**  
   `C:/Users/pc/AppData/Local/hermes/cache/scratch/callega-audit-after/36_mobile_settings_speech_dark_390x844.png`
8. **Dynamic Island в режиме активной диктовки с кнопками Stop и Cancel без нижнего среза (`Light Paper 268×48`, фикс `P1-01` & `P1-10`):**  
   `C:/Users/pc/AppData/Local/hermes/cache/scratch/callega-audit-after/45_island_dictating_light_268x48.png`

---

## 5. Полный реестр сгенерированных артефактов AFTER (46 PNG + телеметрия)

Каталог артефактов: `C:/Users/pc/AppData/Local/hermes/cache/scratch/callega-audit-after/`

- **Desktop Home & Demo (`01`–`09`):** `01_home_live_dark_1440x900.png`, `02_home_live_light_1440x900.png`, `03_home_live_dark_1280x800.png`, `04_home_live_light_1280x800.png`, `05_demo_home_dark_1440x900.png`, `06_demo_home_light_1440x900.png`, `07_demo_home_dark_1280x800.png`, `08_demo_home_light_1280x800.png`, `09_demo_home_voice_cta_history_filter_dark_1440x900.png`
- **Split View, Slides, Lightbox, Command Palette & Lobby (`10`–`18`):** `10_split_view_dark_1440x900.png`, `11_split_view_actions_light_1440x900.png`, `12_split_view_dark_1280x800.png`, `13_split_view_light_1280x800.png`, `14_detail_slides_dark_1440x900.png`, `15_detail_lightbox_light_1440x900.png`, `16_command_palette_dark_1440x900.png`, `17_command_palette_filtered_light_1440x900.png`, `18_detail_lobby_no_speakbar_dark_1440x900.png`
- **Bot Modals & SettingsDrawer Desktop (`19`–`29`):** `19_bot_creator_modal_dark_1440x900.png`, `20_bot_settings_modal_dark_1440x900.png`, `21_bot_settings_modal_expanded_light_1440x900.png`, `22_settings_speech_privacy_dark_1440x900.png`, `23_settings_dictation_checklist_dark_1440x900.png`, `24_settings_remote_tailscale_dark_1440x900.png`, `25_settings_system_mcp_audit_dark_1440x900.png`, `26_settings_system_theme_toggle_light_1440x900.png`, `27_settings_speech_privacy_light_1440x900.png`, `28_settings_dictation_light_1440x900.png`, `29_settings_remote_qr_light_1440x900.png`
- **Mobile Touch `390×844` (`30`–`38` + `35b`):** `30_mobile_home_live_dark_390x844.png`, `31_mobile_home_live_light_390x844.png`, `32_mobile_demo_home_dark_390x844.png`, `33_mobile_export_menu_light_390x844.png`, `34_mobile_detail_transcript_dark_390x844.png`, `35_mobile_bot_settings_footer_dark_390x844.png`, `35b_mobile_bot_creator_light_390x844.png`, `36_mobile_settings_speech_dark_390x844.png`, `37_mobile_settings_dictation_light_390x844.png`, `38_mobile_settings_remote_tailscale_light_390x844.png`
- **Dynamic Island `/?view=island` (`39`–`45`):** `39_island_collapsed_idle_dark_224x44.png`, `40_island_collapsed_active_dark_224x44.png`, `41_island_collapsed_active_light_224x44.png`, `42_island_expanded_active_dark_396x156.png`, `43_island_expanded_active_light_396x156.png`, `44_island_dictating_dark_268x48.png`, `45_island_dictating_light_268x48.png`
- **JSON-телеметрия и скрипт прогона:** `audit_results.json` (7 406 строк), `daemon_stdout_stderr.log`, `run_audit_after.py`
