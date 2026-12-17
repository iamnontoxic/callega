# Архитектурная спецификация Callega Flagship: Анимированный In-Call Аватар и Живой Конспект Уровня Claude / Granola

**Статус:** Production-Ready Blueprint (Wave 2 Parallel Implementation Spec)  
**Дата:** 2026-12-16  
**Охват:** `packages/callega-core` (Python WebRTC Core), `crates/callega-protocol` + `crates/callega-daemon` (Rust IPC & Summary), `apps/desktop` (React 19 + Tauri v2 UI)  
**Обратная совместимость:** 100% сохранение существующих IPC JSONL, REST/WS и SQLite-контрактов.

---

## 1. Цели и продуктовый эталон

Обновление выводит Callega на уровень эталонного ИИ-коллеги в живом звонке (ориентиры: Claude Artifacts, Granola, Linear) за счёт двух взаимосвязанных флагманских систем:

1. **Driverless Animated In-Call Virtual Camera Avatar (Google Meet и Яндекс Телемост):**
   - Видимое живое присутствие Callega прямо в плитке участника звонка без установки системных драйверов (OBS VirtualCam, v4l2loopback, DirectShow).
   - Расширение уже работающего в `base_injector.py` перехвата `navigator.mediaDevices.getUserMedia` (48 кГц WebAudio `micBus`) виртуальным видеопотоком `HTMLCanvasElement.captureStream(22)` (`640x360` 16:9 по умолчанию или `720x720`) с тёмно-графитовым фоном `#111214`, микро-сеткой и плёночным зерном, монохромным векторным ядром Callega (squircle/orb/waveform) и живыми аудио-реактивными кольцами от `AnalyserNode`, подключённого к `state.micBus.ttsGain`.
   - Четыре визуальных состояния (`listening`, `thinking`, `speaking`, `muted`/`quiet`), синхронизируемых из `BotSessionRunner` через `window.__callegaAvatar?.setState(...)`, спуфинг `enumerateDevices()` (`Callega Virtual Camera` рядом с `Callega Virtual Microphone`) и отказоустойчивое управление камерой в адаптерах Google Meet и Яндекс Телемост.

2. **Claude-Grade Live Recording, Presence & Structured Notes UX (`apps/desktop` + `summary.rs`):**
   - **Живой заголовок присутствия и Voice Orb (`LivePresenceHeader` + `BotAvatar`):** плавная SVG/CSS аудио-реактивная визуализация состояний (`recording`, `listening`, `thinking`, `speaking`), живой таймер записи, полоса активности спикеров в реальном времени (подключение ранее пустого WS-обработчика `audio_levels` в `App.tsx:328`) и мгновенный статус голосового эфира / barge-in без технического жаргона.
   - **Редакционный холст живых заметок и AI-брифинга (`AiBriefingView` + Split-режим в `MeetingDetailView`):** чистая журнальная типографика уровня Granola / Claude Artifact, карточка Executive TL;DR, главы и темы с кликабельными таймкодами (прыжок к реплике в транскрипте с подсветкой), решения с бейджами автора и источника, интерактивные чекбоксы задач с исполнителем и дедлайном, выделенные дословные цитаты, кинолента захваченных слайдов и экспорт в 1 клик (**Markdown / Notion / Telegram / HTML-отчёт**).
   - **Нулевой визуальный шум и `Ctrl+K` Command Palette (`MeetingCommandPalette`):** прогрессивное раскрытие контролов, мгновенный поиск и управление с клавиатуры, чистый продуктовый язык статусов.

---

## 2. Карта затрагиваемых файлов (верифицировано по исходному коду)

| Слой | Путь к файлу | Верифицированные строки | Назначение изменений |
|---|---|---|---|
| Python WebRTC | `packages/callega-core/src/callega_core/webrtc/base_injector.py` | `17-38`, `69-121`, `175-222`, `263-323`, `703-757` | `AnalyserNode` на `ttsGain`, `ensureAvatarBus()`, Canvas2D 22 FPS `setInterval`, `window.__callegaAvatar`, спуфинг `enumerateDevices()`, выдача живого видеотрека в `getUserMedia`. |
| Python Screen | `packages/callega-core/src/callega_core/screen/capture.py` | `94-101`, `125-181` | Исключение локальных треков `localTrackIds` / `_callegaVirtualAvatar` в `isSelfVideo(v)`, чтобы плитка `640x360` бота не захватывалась как слайд экрана. |
| Python Adapters | `packages/callega-core/src/callega_core/adapters/base.py` | `13-21`, `23-77` | `driverless_camera_avatar: bool = False` в `AdapterCapabilities`, метод `set_camera_enabled(page, enabled) -> bool` и kwarg `virtual_camera_avatar: bool = True` в `build_platform_webrtc_js`. |
| Python Meet | `packages/callega-core/src/callega_core/adapters/google_meet.py` | `64-94`, `119-126`, `163-171`, `179-281`, `323-331` | `_MEET_SET_CAMERA_JS`, fail-safe включение камеры на pre-join/post-join с сохранением инварианта `Other ways to join -> Join here too`. |
| Python Telemost | `packages/callega-core/src/callega_core/adapters/yandex_telemost.py` | `80-106`, `306-313`, `346-354`, `420-449`, `467-474` | `_TELEMOST_SET_CAMERA_JS`, однократное включение камеры внутри `/private-join/` iframe с исключением оболочки `orb-global-bar`. |
| Python Models | `packages/callega-core/src/callega_core/models.py` | `369-404`, `595-624`, `656-680` | `virtual_camera_avatar: bool = True` в `MeetingConfig` и `JoinCommand` (`extra='forbid'`), `camera_avatar_active: bool = False` в `BotStatus`. |
| Python Runner | `packages/callega-core/src/callega_core/runner.py` | `542-557`, `645-712`, `1073-1080`, `1132-1174`, `1271-1281`, `1543-1734`, `1768-1875` | `_push_browser_avatar_state(...)`, автосинхронизация состояний аватара с циклом диалога/речи/barge-in и post-admission включение камеры. |
| Rust Protocol | `crates/callega-protocol/src/ipc.rs` | `63-112` | `#[serde(default = "default_true")] pub virtual_camera_avatar: bool` в `WorkerCommand::Join`. |
| Rust Protocol | `crates/callega-protocol/src/bot_profile.rs` | `96-163` | `#[serde(default = "default_true")] pub virtual_camera_avatar: bool` в `BotProfile`. |
| Rust Protocol | `crates/callega-protocol/src/summary.rs` | `20-84`, `156-177` | Опциональные `SummaryChapter`, `DecisionItem`, `SummaryQuote` с `#[serde(default, skip_serializing_if = "Vec::is_empty")]` в `MeetingSummary`. |
| Rust Daemon | `crates/callega-daemon/src/supervisor.rs` | `102-160`, `1174-1199` | `virtual_camera_avatar: Option<bool>` в `JoinMeetingRequest` и проброс в `WorkerCommand::Join`. |
| Rust Daemon | `crates/callega-daemon/src/api/routes_meetings.rs` | `116-141` | Проверка `req.virtual_camera_avatar.is_some()` в guard'е ограниченных привязок Hermes. |
| Rust Summary | `crates/callega-daemon/src/summary.rs` | `153-282`, `358-463` | Извлечение `chapters`, `decisions_detailed`, `notable_quotes` с `start_ms` и `source_utterance_id` в оффлайн и LLM-режимах. |
| Desktop Types & Styles | `apps/desktop/src/api/types.ts`, `apps/desktop/src/styles/tokens.css`, `apps/desktop/src/utils/botAvatar.ts` | `types.ts:383-434`, `tokens.css:438-534`, `botAvatar.ts:1-10` | Фаза `'recording'`, поля обогащённого конспекта, CSS-переменная `--bot-energy` и редакционные стили холста. |
| Desktop Export | `apps/desktop/src/utils/exportShare.ts`, `apps/desktop/src/components/ExportShareMenu.tsx` | `exportShare.ts:54-221`, `ExportShareMenu.tsx:23-223` | Экспорт в 1 клик: `formatNotionBriefing`, `formatTelegramDigest`, `formatStandaloneHtmlReport`, `copyRichHtmlReport`, `downloadHtmlFile`. |
| Desktop App & Views | `apps/desktop/src/App.tsx`, `BotAvatar.tsx`, `MeetingDetailView.tsx`, `AiBriefingView.tsx`, `demoData.ts` | `App.tsx:328-330`, `MeetingDetailView.tsx:129-971`, `AiBriefingView.tsx:18-528`, `demoData.ts:359-400` | Подписка на `audio_levels`, новые `LivePresenceHeader.tsx`, `MeetingCommandPalette.tsx`, `utils/briefingEnricher.ts` и Split-холст `Конспект + Эфир`. |

---

## 3. Часть I: Driverless Animated In-Call Virtual Camera Avatar

### 3.1. Архитектура `base_injector.py` (`AnalyserNode` + `HTMLCanvasElement.captureStream`)

#### 1. Сигнатура Python-сборщика (`packages/callega-core/src/callega_core/webrtc/base_injector.py:17`)

```python
def build_core_webrtc_js(
    *,
    bot_guest_name: str = 'Callega',
    platform_hook_js: str = '',
    override_gum: bool = True,
    pooled_sfu_mode: bool = False,
    frame_size: int = 1024,
    silence_split_ms: int = 680,
    virtual_camera_avatar: bool = True,
    avatar_fps: int = 22,
    avatar_width: int = 640,
    avatar_height: int = 360,
    bot_language: str = 'ru',
) -> str:
```

Все новые аргументы являются именованными со значениями по умолчанию — ни один существующий вызов `build_core_webrtc_js(...)` не ломается.

#### 2. Бюджет производительности в headless / offscreen Chromium

- **Разрешение `640x360` (16:9) по умолчанию (с поддержкой `720x720`):**
  - Точно соответствует пропорциям плитки участника в Google Meet и Яндекс Телемосте (без кропа боковых подписей и индикатора статуса).
  - `230 400` пикселей против `518 400` при `720x720` — снижение нагрузки на Software Canvas2D растеризацию и программный WebRTC VP8-энкодер в **2.25 раза** (< 3.5% одного ядра CPU на бот-сессию). Квадратный режим `720x720` доступен через `avatar_width=720, avatar_height=720`.
- **Цикл отрисовки строго на `setInterval` (`22 FPS` -> `45 мс`), а НЕ `requestAnimationFrame`:**
  - В скрытых окнах Google Meet (`--window-position=-32000,-32000`, `google_meet.py:5`) и headless Chromium Яндекс Телемоста (`headless=True`, `yandex_telemost.py:336`) браузер троттлит `requestAnimationFrame` до `<= 1 Гц`.
  - `setInterval(..., 45)` в связке с уже активными флагами `--disable-background-timer-throttling` и `--disable-renderer-backgrounding` (`browser.py:109-111`) гарантирует ровные `22 FPS`.
- **Eco-cadence в тихом режиме:** в состояниях `muted`/`quiet` без активной речи каждый второй тик пропускается (`11 FPS`), вдвое экономя CPU на длинных встречах, при этом RTP-поток остаётся живым.
- **Кэширование статического фона (`bgCanvas`):** тёмно-графитовый градиент `#16181D -> #111214 -> #0C0D10`, тонкая сетка (`24px`, `rgba(255,255,255,0.026)`) и тайл монохромного зерна (`64x64`, `rgba(255,255,255,0.02)`) рисуются **один раз** на старте и копируются одним вызовом `ctx.drawImage(bgCanvas, 0, 0)` (< 0.1 мс).

#### 3. Подключение `AnalyserNode` к `micBus` (`base_injector.py:199-221`)

Внутри `ensureMicBus()` анализатор подключается параллельно к `ttsGain`, не затрагивая `dst` (`MediaStreamAudioDestinationNode`) и `monGain`:

```javascript
const analyser = ctx.createAnalyser();
analyser.fftSize = 128; // 64 частотных бина
analyser.smoothingTimeConstant = 0.76;
ttsGain.connect(analyser);

state.micBus = {
  ctx, dst, keepOsc, zeroGain, ttsGain, monGain, analyser, masterTrack,
  freqBins: new Uint8Array(analyser.frequencyBinCount),
  timeDomain: new Uint8Array(analyser.fftSize),
  trackIds: new Set(masterTrack ? [masterTrack.id] : []),
  issuedTracks: [],
  activeSources: [],
  playUntilTime: 0,
  speakingUntilMs: 0,
};
```

#### 4. Контроллер `window.__callegaAvatar` и спецификация Canvas2D

Объект `state.avatarBus` удерживается в `window.__callegaWebrtcState` (защита от сборки мусора V8), а публичный мост экспортируется в `window.__callegaAvatar`:

```javascript
function ensureAvatarBus() {
  if (state.avatarBus && state.avatarBus.masterTrack && state.avatarBus.masterTrack.readyState === 'live') {
    return state.avatarBus;
  }
  const container = ensureSinkContainer();
  const canvas = document.createElement('canvas');
  canvas.width = AVATAR_W;
  canvas.height = AVATAR_H;
  canvas.setAttribute('data-callega-avatar-canvas', '1');
  if (container) container.appendChild(canvas);
  const ctx2d = canvas.getContext('2d', { alpha: false });

  // Pre-render #111214 graphite background + 24px micro-grid + subtle grain
  const bgCanvas = document.createElement('canvas');
  bgCanvas.width = AVATAR_W;
  bgCanvas.height = AVATAR_H;
  renderStaticAvatarBackdrop(bgCanvas.getContext('2d'), AVATAR_W, AVATAR_H);

  const av = {
    canvas,
    ctx2d,
    bgCanvas,
    mode: 'listening', // 'listening' | 'thinking' | 'speaking' | 'muted' | 'quiet'
    subtitle: '',
    phaseRad: 0,
    orbitRad: 0,
    smoothRms: 0,
    tickCount: 0,
    enabled: true,
    stream: null,
    masterTrack: null,
    issuedTracks: [],
    timerId: null,
  };

  renderAvatarFrame(av);
  av.stream = canvas.captureStream ? canvas.captureStream(AVATAR_FPS) : null;
  av.masterTrack = (av.stream && av.stream.getVideoTracks()[0]) || null;
  if (av.masterTrack) {
    av.masterTrack.enabled = true;
    av.masterTrack._callegaVirtualAvatar = true;
    state.localTrackIds.add(av.masterTrack.id);
  }
  av.timerId = setInterval(() => renderAvatarFrame(av), Math.round(1000 / AVATAR_FPS));
  state.avatarBus = av;
  return av;
}

window.__callegaAvatar = {
  setState(nextState, meta) {
    const allowed = ['listening', 'thinking', 'speaking', 'muted', 'quiet'];
    const norm = String(nextState || '').trim().toLowerCase();
    const target = allowed.includes(norm) ? norm : 'listening';
    const av = ensureAvatarBus();
    av.mode = target;
    if (meta && typeof meta.subtitle === 'string') av.subtitle = meta.subtitle.slice(0, 48);
    renderAvatarFrame(av);
    return { ok: true, state: av.mode, trackLive: !!(av.masterTrack && av.masterTrack.readyState === 'live') };
  },
  getState() {
    const av = state.avatarBus;
    if (!av) return { initialized: false, state: 'muted', effectiveState: 'muted', rms: 0 };
    const effectiveState = window.__callegaIsSpeaking() ? 'speaking' : av.mode;
    return {
      initialized: true,
      state: av.mode,
      effectiveState,
      subtitle: av.subtitle,
      rms: Math.round(av.smoothRms * 1000) / 1000,
      trackLive: !!(av.masterTrack && av.masterTrack.readyState === 'live'),
    };
  },
  setEnabled(flag) {
    const av = ensureAvatarBus();
    av.enabled = !!flag;
    av.issuedTracks.forEach((t) => { try { t.enabled = av.enabled; } catch (_e) {} });
    return av.enabled;
  },
};
```

**Визуальные состояния холста (`#111214`):**
- `listening`: монохромный Callega squircle/orb в центре (`#F5F5F7`, opacity `0.9`), плавное дыхание внешнего кольца (`period = 3.2s`, `R = 54 +- 3.5px`), в левом нижнем углу компактная капсула с изумрудной точкой `#34D399` и подписью `Callega · Слушает` (или `Listening`).
- `thinking`: вращающаяся пунктирная орбита (`setLineDash([8, 6])`, `1.15 rad/s`), встречная внутренняя дуга и мягкий янтарный импульс `#EAB308`, подпись `Callega · Думает…`.
- `speaking`: живое считывание `analyser.getByteTimeDomainData(bus.timeDomain)` и `analyser.getByteFrequencyData(bus.freqBins)`, экспоненциальное сглаживание `smoothRms = smoothRms * 0.62 + liveRms * 0.38`, ярко-белое ядро `#FFFFFF` (`scale = 1 + smoothRms * 0.30`), 3 концентрические аудио-реактивные волны и 16-лучевой радиальный waveform, белая точка `#FFFFFF` и подпись `Callega · Говорит`.
- `muted` / `quiet`: спокойный минималистичный монохромный знак Callega (`opacity = 0.48`), точка `#8E94A0` и подпись `Callega · Запись` (`11 FPS` eco-cadence).

#### 5. Спуфинг `enumerateDevices()` и `getUserMedia()` (`base_injector.py:263-323`)

- **Перехват `navigator.mediaDevices.enumerateDevices`:**
  - Вызывает оригинальный `enumerateDevices()` и добавляет в начало списка два синтетических объекта с прототипом `MediaDeviceInfo.prototype` (и методом `toJSON()`):
    - `{ deviceId: 'callega-virtual-mic', groupId: 'callega-virtual-av', kind: 'audioinput', label: 'Callega Virtual Microphone' }`
    - При `VIRTUAL_CAMERA_AVATAR === true`: `{ deviceId: 'callega-virtual-cam', groupId: 'callega-virtual-av', kind: 'videoinput', label: 'Callega Virtual Camera' }`
- **Перехват `navigator.mediaDevices.getUserMedia(constraints)` (ветка `wantVideo`):**
  - Если `VIRTUAL_CAMERA_AVATAR === true`:
    - Создаёт/берёт `const av = ensureAvatarBus()`.
    - Клонирует `const clonedVid = av.masterTrack.clone()`, выставляет `clonedVid.enabled = true`, `clonedVid._callegaVirtualAvatar = true`.
    - Переопределяет `label` (`'Callega Virtual Camera'`), `getSettings()` (`{ width: AVATAR_W, height: AVATAR_H, frameRate: AVATAR_FPS, aspectRatio: AVATAR_W / AVATAR_H, deviceId: 'callega-virtual-cam', groupId: 'callega-virtual-av', facingMode: 'user' }`) и `getCapabilities()`.
    - Регистрирует `state.localTrackIds.add(clonedVid.id)` и `av.issuedTracks.push(clonedVid)`.
  - Если `VIRTUAL_CAMERA_AVATAR === false`:
    - Выполняет существующий код `16x16` disabled-трека (`base_injector.py:304-315`) без изменений.

### 3.2. Защита от самозахвата в детекторе шаринга экрана (`screen/capture.py:94-101`)

В `packages/callega-core/src/callega_core/screen/capture.py:177` условие `vw >= 640 && vh >= 360 && (vw / vh) >= 1.35` способно начислить `>= 60` очков собственной плитке бота `640x360`, если платформенный DOM-селектор self-view изменился. В `isSelfVideo(v)` (`capture.py:94`) добавляется проверка по `localTrackIds` и флагу трека:

```javascript
function isSelfVideo(v) {
  try {
    const st = window.__callegaWebrtcState;
    const so = v && v.srcObject;
    if (so && typeof so.getVideoTracks === 'function') {
      for (const vt of so.getVideoTracks()) {
        if (!vt) continue;
        if (vt._callegaVirtualAvatar) return true;
        if (st && st.localTrackIds && st.localTrackIds.has(vt.id)) return true;
        if (String(vt.label || '').toLowerCase().includes('callega virtual camera')) return true;
      }
    }
    if (v.closest('[class*="selfView" i], [data-self-name], [data-testid*="self" i]')) return true;
    const aria = (v.getAttribute('aria-label') || '').toLowerCase();
    if (aria.includes('my camera') || aria.includes('моя камера') || aria === 'you' || aria === 'вы') return true;
  } catch (_e) {}
  return false;
}
```

### 3.3. Отказоустойчивое управление камерой в адаптерах Google Meet и Яндекс Телемост

#### 1. Расширение `PlatformAdapter` (`packages/callega-core/src/callega_core/adapters/base.py`)

```python
@dataclass(frozen=True)
class AdapterCapabilities:
    per_speaker_audio: bool = True
    driverless_mic: bool = True
    driverless_camera_avatar: bool = False
    screen_share_capture: bool = True
    dom_captions_fallback: bool = False
    supports_saved_auth: bool = True
    requires_system_chrome: bool = False
```

В `PlatformAdapter`:
- `def build_platform_webrtc_js(self, bot_guest_name: str, *, virtual_camera_avatar: bool = True) -> str:`
- `async def set_camera_enabled(self, page: Any, enabled: bool) -> bool:` — неабстрактный базовый метод, возвращающий `False` по умолчанию (не ломает сторонние/тестовые адаптеры).
- В `pre_join_and_admit` обоих адаптеров добавляется именованный параметр `enable_camera: bool = False` (при прямом вызове из существующих unit-тестов вроде `test_adapters.py:126` дефолт `False` сохраняет `clicked == ['Other ways to join', 'Join here too']`, а `BotSessionRunner._start_browser_if_needed` в `runner.py:549` передаёт `enable_camera=bool(self.config.virtual_camera_avatar)`).

#### 2. `GoogleMeetAdapter` (`packages/callega-core/src/callega_core/adapters/google_meet.py`)

- `capabilities`: `driverless_camera_avatar=True`.
- Добавляется `_MEET_SET_CAMERA_JS` по образцу `_MEET_SET_MIC_JS` (`google_meet.py:64-94`):
  - Находит видимые `button, [role='button']`, пропуская `el.disabled || el.getAttribute('aria-disabled') === 'true'`.
  - Выключенная камера: `aria.includes('turn on camera') || aria.includes('включить камеру') || (dm === 'true' && (aria.includes('camera') || aria.includes('камер')))`.
  - Включённая камера: `aria.includes('turn off camera') || aria.includes('выключить камеру') || (dm === 'false' && (aria.includes('camera') || aria.includes('камер')))`.
  - Возвращает `'already_enabled' | 'clicked_enable' | 'already_disabled' | 'clicked_disable' | 'not_found_or_blocked'`.
- В `_mute_prejoin_av(self, page: Any, *, enable_camera: bool = False)`:
  - Микрофон выключается **всегда**.
  - Камера выключается только при `enable_camera=False`. При `enable_camera=True` камера остаётся включённой (или мягко включается один раз через `_MEET_SET_CAMERA_JS(true)` без выбрасывания исключений, если кнопка заблокирована политикой Google Workspace или режимом `Join here too`).
- Реализация `async def set_camera_enabled(self, page: Any, enabled: bool) -> bool`: обходит `iter_live_frames(page)` в `try/except`, возвращает `True` при `'already_enabled' | 'clicked_enable' | 'already_disabled' | 'clicked_disable'` и `False` при блокировке хостом.

#### 3. `YandexTelemostAdapter` (`packages/callega-core/src/callega_core/adapters/yandex_telemost.py`)

- `capabilities`: `driverless_camera_avatar=True`.
- Добавляется `_TELEMOST_SET_CAMERA_JS` по образцу `_TELEMOST_SET_MIC_JS` (`yandex_telemost.py:80-106`) с обязательным фильтром оболочки Яндекс 360 (`if (hasGlobalBar && !hasCallRoot) return null;`):
  - Селекторы: `[data-testid='turn-on-camera-button'], [data-testid='turn-off-camera-button'], button[aria-label*='камер' i], button[aria-label*='видео' i]`.
  - Игнорирует disabled-кнопки, кликает только при расхождении с целевым состоянием.
- В `pre_join_and_admit` (`yandex_telemost.py:420-432`):
  - `[data-testid='turn-off-mic-button']` нажимается всегда.
  - При `enable_camera=True` кнопка `turn-off-camera-button` НЕ нажимается; если камера выключена (`turn-on-camera-button`), выполняется однократная (`camera_toggled_once = True`) попытка включения в `try/except`.

### 3.4. Сквозной флаг `virtual_camera_avatar` и синхронизация в `BotSessionRunner`

1. **Модели и протокол (дефолт `True`, полная обратная совместимость):**
   - `packages/callega-core/src/callega_core/models.py`:
     - `MeetingConfig` (строка 404): `virtual_camera_avatar: bool = True`
     - `BotStatus` (строка 614): `camera_avatar_active: bool = False`
     - `JoinCommand` (строка 680, `ConfigDict(extra="forbid")`): `virtual_camera_avatar: bool = True`
   - `crates/callega-protocol/src/bot_profile.rs` (`BotProfile`, строка 118):
     - `#[serde(default = "default_true")] pub virtual_camera_avatar: bool`
   - `crates/callega-protocol/src/ipc.rs` (`WorkerCommand::Join`, строка 112):
     - `#[serde(default = "default_true")] pub virtual_camera_avatar: bool`
   - `crates/callega-daemon/src/supervisor.rs` (`JoinMeetingRequest`, строка 135):
     - `#[serde(default)] pub virtual_camera_avatar: Option<bool>` -> при отправке `WorkerCommand::Join` (`supervisor.rs:1174`) вычисляется `req.virtual_camera_avatar.unwrap_or(profile.virtual_camera_avatar)`.
   - `crates/callega-daemon/src/api/routes_meetings.rs` (строка 126):
     - Добавляется `|| req.virtual_camera_avatar.is_some()` в проверку запрета переопределения параметров для scoped Hermes-привязок.

2. **Автоматический push состояний из `runner.py`:**

```python
def _desired_idle_avatar_state(self) -> str:
    if not self.status.auto_reply or self._latched_stop or self.status.dialogue_standby:
        return 'muted'
    return 'listening'

async def _push_browser_avatar_state(self, state_name: str, *, subtitle: str = '') -> None:
    if self._page is None or self.config is None or not self.config.virtual_camera_avatar:
        return
    push_key = f'{state_name}:{subtitle}'
    if push_key == self._last_avatar_push_key:
        return
    self._last_avatar_push_key = push_key
    for fr in iter_live_frames(self._page):
        with contextlib.suppress(Exception):
            await fr.evaluate(
                '([st, sub]) => window.__callegaAvatar ? window.__callegaAvatar.setState(st, { subtitle: sub }) : null',
                [state_name, subtitle],
            )
```

**Точки вызова в `BotSessionRunner` (`runner.py`):**
- Вход в звонок (`handle_join:1274` и переход `lobby -> in_call` в `_media_poll_loop:1076`): если `self.config.virtual_camera_avatar`, вызвать `self.status.camera_avatar_active = await self.adapter.set_camera_enabled(self._page, True)` и `await self._push_browser_avatar_state(self._desired_idle_avatar_state())`.
- Генерация ответа (`_run_dialogue_reply:1544, 1559`): `await self._push_browser_avatar_state('thinking')`.
- Начало речи (`_run_dialogue_reply:1650` и `handle_say:1779`): `await self._push_browser_avatar_state('speaking')`.
- Окончание речи, `barge_in` (`_cancel_active_speech:703`), `handle_set_dialogue:1873`, `ConfigureVoiceCommand`, `VoiceStopCommand`: `await self._push_browser_avatar_state(self._desired_idle_avatar_state())`.

---

## 4. Часть II: Claude-Grade Live Recording, Presence & Structured Notes UX

### 4.1. Обогащение модели сводки в Rust (`callega-protocol` + `callega-daemon/src/summary.rs`)

Для кликабельных глав с таймкодами, решений с автором/доказательством и дословных цитат `MeetingSummary` (`crates/callega-protocol/src/summary.rs:40`) расширяется тремя опциональными полями. Использование `#[serde(default, skip_serializing_if = "Vec::is_empty")]` гарантирует, что существующий тест `legacy_summary_preserves_sections_without_claiming_provenance` (`summary.rs:157-177`) и старые записи SQLite остаются на 100% совместимыми:

```rust
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SummaryChapter {
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub start_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_utterance_id: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DecisionItem {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_utterance_id: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SummaryQuote {
    pub speaker: String,
    pub text: String,
    #[serde(default)]
    pub start_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_utterance_id: Option<u64>,
}
```

В `MeetingSummary` добавляются:
- `#[serde(default, skip_serializing_if = "Vec::is_empty")] pub chapters: Vec<SummaryChapter>,`
- `#[serde(default, skip_serializing_if = "Vec::is_empty")] pub decisions_detailed: Vec<DecisionItem>,`
- `#[serde(default, skip_serializing_if = "Vec::is_empty")] pub notable_quotes: Vec<SummaryQuote>,`

В `crates/callega-daemon/src/summary.rs`:
- `generate_offline_summary` (`summary.rs:153`) заполняет `chapters` (с `utt.start_ms` и `utt.id`), `decisions_detailed` (из реплик с `DECISION_MARKERS`, сохраняя `owner` и `source_utterance_id`) и `notable_quotes` (до 4 наиболее содержательных реплик без `SMALL_TALK`), продолжая заполнять `key_topics` и `key_decisions`.
- `BRIEFING_PROMPT` и `parse_llm_summary` (`summary.rs:358-463`) запрашивают и парсят `chapters`, `decisions_detailed`, `notable_quotes`, подставляя точный `start_ms` по `source_utterance_id` из среза `utterances`.
- На фронтенде создаётся `apps/desktop/src/utils/briefingEnricher.ts`: если сводка получена из старой БД без новых полей, утилита детерминированно связывает `key_topics`, `key_decisions` и `action_plan` с массивом `utterances`, вычисляя таймкоды и цитаты на клиенте.

### 4.2. Подключение живых `audio_levels` в `App.tsx` и реактивный `BotAvatar.tsx`

1. **`apps/desktop/src/App.tsx` (`case 'audio_levels'` на строке 328):**
   - Сейчас событие игнорируется (`break;`). Добавляется `speakerLevelsByMeeting: Record<string, SpeakerLevel[]>` с батчингом через `useRef` + `requestAnimationFrame` (~10 Гц), чтобы анимация уровней речи работала плавно без лишних ререндеров всего дерева.
2. **`apps/desktop/src/utils/botAvatar.ts` и `apps/desktop/src/components/BotAvatar.tsx`:**
   - Расширяется тип фазы: `export type BotAvatarPhase = 'idle' | 'recording' | 'listening' | 'speaking' | 'thinking' | 'error';`
   - В `BotAvatarProps` добавляется `audioLevel?: number` (`0..1`). При наличии `audioLevel` выставляется CSS-переменная `--bot-energy`, плавно управляющая радиусом внешнего кольца и яркостью ядра Voice Orb (с отключением трансформаций при `prefers-reduced-motion: reduce`).

### 4.3. Компонент `LivePresenceHeader.tsx` (Voice Orb, таймер записи, полоса спикеров, barge-in)

Новый компонент `apps/desktop/src/components/LivePresenceHeader.tsx` заменяет статичную верхнюю полосу в `MeetingDetailView.tsx:382-566`:

```ts
export interface LivePresenceHeaderProps {
  meeting: BotFarmStatus;
  meetingTitle: string;
  botName: string;
  phase: BotAvatarPhase;
  dialogue: DialogueState;
  voiceSnapshot: MeetingVoiceSnapshot | null;
  speakerLevels: SpeakerLevel[];
  utterances: Utterance[];
  workspaceLayout: DetailWorkspaceLayout;
  onChangeWorkspaceLayout: (layout: DetailWorkspaceLayout) => void;
  onBackHome: () => void;
  onInterruptSpeech: () => Promise<void>;
  onOpenCommandPalette: () => void;
  onOpenBotSettings?: () => void;
  onRequestLeave: () => void;
}
```

**Состав `LivePresenceHeader`:**
- **Voice Orb (36px `BotAvatar`)** с живым `audioLevel` и семантическим индикатором.
- **Живой таймер записи (`font-mono-tabular`) + понятный статус на русском языке:**
  - Только запись (`quiet_secretary`): `● Запись идёт · 12:48`
  - Режим отклика (`on_call`): `● Слушает эфир · отклик «Коллега» · 12:48`
  - Формулирование ответа (`thinking` / `generating` / `waiting_floor`): `◐ Формулирует ответ… · 12:48`
  - Речь бота (`speaking`): `◉ Говорит в звонок · 12:48` + мгновенная кнопка **`Прервать`** рядом со статусом.
  - Перебивание (`barge_in` / `interrupted`): `↺ Уступил слово участнику` (плавный возврат через 2.2 с).
  - Завершённая встреча (`ended`): `Запись завершена · 48:15`.
- **Speaker Activity Strip:** компактные пилюли активных участников звонка с инициалами и 4-полосным RMS-индикатором из `speakerLevels` (или подсветкой автора свежей реплики за последние 2.5 с).
- **Сегментный переключатель вида (`Конспект + Эфир` | `Конспект` | `Расшифровка` | `Слайды`)** и кнопка **`Поиск · Ctrl K`**.

### 4.4. Редакционный холст `AiBriefingView.tsx` и Split-режим в `MeetingDetailView.tsx`

#### 1. Split-режим `Конспект + Эфир` (`MeetingDetailView.tsx`)

```ts
export type DetailWorkspaceLayout = 'split' | 'notes' | 'transcript' | 'screens';
```

- На экранах `>= 1024px` режим `'split'` отображает двухколоночный рабочий стол уровня Granola / Claude Artifact:
  - **Слева (60%):** редакционный холст `AiBriefingView` (`max-w-[740px]`, журнальная типографика, чистые разделители вместо тяжёлых вложенных рамок).
  - **Справа (40%):** живая синхронизированная лента транскрипта, где каждая карточка реплики имеет `data-utterance-id={u.id}`.
- **Прыжок по таймкоду (`handleJumpToUtterance(utteranceId)`):** клик по любому таймкоду `[00:38]` или бейджу источника в конспекте плавно прокручивает транскрипт к нужной реплике (`scrollIntoView({ behavior: 'smooth', block: 'center' })`) и подсвечивает её классом `.utterance-flash-ring` на 1.8 с. Если пользователь находился в одиночном режиме `'notes'`, правая панель транскрипта автоматически раскрывается (или выбирается вкладка `Расшифровка` на мобильной ширине).
- **Живые заметки по ходу звонка (Live Draft Notes):** если итоговый LLM-брифинг ещё не запрошен, но во встрече уже накоплено `>= 2` реплик, `AiBriefingView` мгновенно рендерит живой черновик конспекта на клиенте (`deriveLiveNotesFromUtterances(utterances, screens)`) с ненавязчивой кнопкой `✨ Сформировать глубокий AI-брифинг`.

#### 2. Обновлённый интерфейс `AiBriefingViewProps` (`apps/desktop/src/components/AiBriefingView.tsx`)

```ts
export interface AiBriefingViewProps {
  meetingId: string;
  meetingTitle: string;
  meetingStartedAt?: string;
  participants?: string[];
  isActiveMeeting?: boolean;
  summary: MeetingSummary | null;
  utterances: Utterance[];
  screens?: ScreenFrame[];
  generating: boolean;
  error?: string | null;
  onGenerate: () => void;
  onJumpToUtterance?: (utteranceId: number, startMs?: number) => void;
  onSelectScreenFrame?: (frame: ScreenFrame) => void;
  onOpenAiKeySettings: () => void;
  onFeedback?: (msg: string) => void;
}
```

#### 3. Разделы редакционного холста `AiBriefingView`

1. **Панель экспорта в 1 клик:** кнопки быстрого копирования `Markdown`, `Notion`, `Telegram`, `HTML-отчёт` с мгновенным подтверждением `Скопировано ✓`.
2. **Главное (Executive TL;DR):** выразительный лид-абзац (`14.5px`, `line-height: 1.68`) с метаданными встречи.
3. **Хронология и ключевые темы (`Главы встречи`):** интерактивное оглавление с кликабельными пилюлями таймкодов `[00:12]`, `[00:29]` -> переход к реплике в транскрипте.
4. **Принятые решения (`Решения`):** список решений с бейджем спикера и кликабельной ссылкой на исходную реплику `[↗ 00:29]`.
5. **Интерактивные задачи (`План действий`):**
   - Настоящие кликабельные squircle-чекбоксы с сохранением в `localStorage` по ключу `callega.actionChecks.v1:${meetingId}` и счётчиком выполнения (`1 / 2 готово`).
   - Бейджи `@Ответственный`, `Срок` (`due_hint`), цветовой статус приоритета и кликабельный таймкод реплики-источника (`source_utterance_id`).
6. **Выделенные цитаты (`Дословные цитаты`):** журнальные врезки с прямой речью участника, таймкодом и копированием цитаты в 1 клик.
7. **Кинолента слайдов (`Слайды экрана`):** компактная горизонтальная полоса карточек уникальных кадров (`!frame.is_revisit`), открывающая полноразмерный просмотр по клику.
8. **Открытые вопросы (`Требует уточнения`):** список нерешённых вопросов.

### 4.5. Экспорт в 1 клик: Markdown / Notion / Telegram / HTML (`apps/desktop/src/utils/exportShare.ts`)

```ts
export type BriefingExportFormat = 'markdown' | 'notion' | 'telegram' | 'html';

export function formatNotionBriefing(
  title: string,
  summary: MeetingSummary,
  utterances?: Utterance[],
  checkedTaskIndices?: ReadonlySet<number>,
): string;

export function formatTelegramDigest(
  title: string,
  summary: MeetingSummary,
  checkedTaskIndices?: ReadonlySet<number>,
): string;

export function formatStandaloneHtmlReport(
  title: string,
  summary: MeetingSummary | null,
  utterances: Utterance[],
  screens?: ScreenFrame[],
  checkedTaskIndices?: ReadonlySet<number>,
): string;

export async function copyRichHtmlReport(html: string, plainText: string): Promise<boolean>;
export function downloadHtmlFile(filename: string, html: string): void;
```

- Все форматтеры учитывают отмеченные пользователем чекбоксы (`[x]` / `[ ]` в Markdown и Notion, `✅` / `▫️` в Telegram, `<input type='checkbox' checked disabled>` в HTML).
- `formatStandaloneHtmlReport` экранирует все пользовательские поля через `escapeHtml(...)` (нулевой риск XSS) и формирует самодостаточный print-ready документ с встроенными стилями.
- `formatTelegramDigest` укладывается в лимит Telegram (`<= 4000` символов) с аккуратным усечением длинных списков.

### 4.6. Командная палитра `MeetingCommandPalette.tsx` (`Ctrl+K`) и чистый язык интерфейса

Новый файл `apps/desktop/src/components/MeetingCommandPalette.tsx`:
- Глобальный хоткей `Ctrl+K` / `Cmd+K` внутри `MeetingDetailView` (с защитой от перехвата при открытом модальном окне настроек).
- Мгновенный поиск по репликам спикеров, задачам, решениям и слайдам + команды управления в одно нажатие `Enter`: переключение раскладки (`Конспект + Эфир` / `Конспект` / `Расшифровка`), смена режима голоса (`Только запись` / `Отклик по имени` / `Свободный диалог`), остановка речи бота, снимок экрана, копирование в `Telegram` / `Notion` / `Markdown`, скачивание `HTML-отчёта`, выход из встречи.
- На всех основных экранах (`MeetingDetailView`, `AiBriefingView`, `DynamicIslandView`, `FarmWorkspace`) внутренние идентификаторы (`quiet_secretary`, `webrtc_stt`, `gigaam-v4`, `waiting_floor`, `CE Sandbox`) заменены на ясные продуктовые формулировки (`Только запись`, `Отклик по имени`, `Свободный диалог`, `Формулирует ответ…`, `Ждёт паузы`).

---

## 5. Обратная совместимость и граничные случаи (Edge Cases)

1. **Строгая схема `JoinCommand` (`extra='forbid'`, `models.py:657`):** синхронное добавление `virtual_camera_avatar: bool = True` в Python `JoinCommand` и `#[serde(default = "default_true")]` в Rust `WorkerCommand::Join` гарантирует валидацию как старых, так и новых JSONL-сообщений.
2. **Сохранённые сводки в SQLite и Rust-тесты протокола (`summary.rs:157`):** атрибуты `#[serde(default, skip_serializing_if = "Vec::is_empty")]` на `chapters`, `decisions_detailed`, `notable_quotes` сохраняют побайтовую совместимость JSON для пустых секций, а `briefingEnricher.ts` достраивает таймкоды для исторических встреч.
3. **Изоляция Hermes Scoped Bindings (`routes_meetings.rs:126`):** внешний агент с ограниченным токеном привязки не может принудительно переопределить `virtual_camera_avatar` в обход настроек профиля.
4. **Троттлинг фоновых вкладок Chromium:** цикл виртуальной камеры использует `setInterval` (`22 FPS` / `11 FPS` eco), не зависящий от `requestAnimationFrame`.
5. **Блокировка камеры организатором звонка или режим `Join here too`:** все вызовы `set_camera_enabled` нефатальны — при заблокированной кнопке бот штатно входит в комнату и продолжает запись и голосовой диалог.
6. **Защита `ScreenShareArchive` от самозахвата (`screen/capture.py:94`):** фильтрация `state.localTrackIds` и `_callegaVirtualAvatar` полностью исключает попадание аватара бота в галерею слайдов.
7. **Производительность React при потоке `audio_levels`:** rAF-батчинг ограничивает обновления UI частотой ~10 Гц, а анимация Voice Orb выполняется на GPU через CSS `transform`.

---

## 6. План тестирования и критерии приёмки

### 6.1. Python (`pytest packages/callega-core/tests`)
- `tests/test_adapters.py`:
  - `test_virtual_camera_avatar_js_and_legacy_fallback`: проверка наличия `window.__callegaAvatar`, `Callega Virtual Camera`, `createAnalyser`, `captureStream`, `setInterval` при `virtual_camera_avatar=True` и сохранения `16x16` disabled-трека при `virtual_camera_avatar=False`.
  - `test_adapters_set_camera_enabled_failsafe`: проверка `GoogleMeetAdapter.set_camera_enabled` и `YandexTelemostAdapter.set_camera_enabled` (включение, уже включено, кнопка `aria-disabled='true'` / отсутствует — возврат `False` без исключений; сохранение зелёного `test_google_meet_never_clicks_switch_here_uses_join_here_too`).
- `tests/test_screen.py`:
  - `test_screen_capture_excludes_local_virtual_camera`: проверка фильтра `localTrackIds` и `_callegaVirtualAvatar` в `isSelfVideo`.
- `tests/test_runner_ipc.py`:
  - `test_join_command_virtual_camera_flag_and_avatar_state_pushes`: валидация `JoinCommand` с полем и без него, проверка вызовов `_push_browser_avatar_state` при `join -> thinking -> speaking -> barge_in -> muted`.

### 6.2. Rust (`cargo test --workspace`)
- `crates/callega-protocol`: round-trip тесты `WorkerCommand::Join` и `BotProfile` с `virtual_camera_avatar`, прохождение `legacy_summary_preserves_sections_without_claiming_provenance` и сериализация `chapters` / `decisions_detailed` / `notable_quotes`.
- `crates/callega-daemon`: unit-тест `summary::tests::offline_summary_extracts_chapters_decisions_detailed_and_quotes` (проверка привязки `start_ms` и `source_utterance_id`).

### 6.3. TypeScript (`pnpm --dir apps/desktop typecheck && pnpm --dir apps/desktop build`)
- Полное прохождение `tsc --noEmit` и production-сборки `vite build` без предупреждений.

### 6.4. Playwright E2E (WebRTC Canvas Stream + Desktop UI)
- `packages/callega-core/tests/test_virtual_camera_playwright.py`: запуск реального headless Chromium с `build_core_webrtc_js(virtual_camera_avatar=True)`, проверка `enumerateDevices()` (`Callega Virtual Camera`), `getUserMedia({ audio: true, video: true })` (`640x360`, `readyState === 'live'`), смены пикселей `<video>` при `window.__callegaAvatar.setState('listening' | 'thinking' | 'speaking')` и аудио-отклика при `window.__callegaPlayWav(...)`, а также `window.__callegaDrainScreens()` -> `frames: []`.
- Desktop UI Playwright-проверка (Demo Preview): рендер `LivePresenceHeader`, Split-режим `Конспект + Эфир`, клик по таймкоду задачи -> скролл и подсветка реплики `#104`, сохранение чекбокса задачи в `localStorage`, открытие `Ctrl+K` палитры и копирование отчёта в форматах `Markdown`, `Notion`, `Telegram`, `HTML`.

---

## 7. Параллельные потоки реализации (Wave 2 Execution Plan)

1. **Wave 2A — Python WebRTC Core & Virtual Camera (`packages/callega-core`):**
   - Файлы: `webrtc/base_injector.py`, `screen/capture.py`, `adapters/base.py`, `adapters/google_meet.py`, `adapters/yandex_telemost.py`, `models.py`, `runner.py` + `tests/test_adapters.py`, `tests/test_screen.py`, `tests/test_runner_ipc.py`, `tests/test_virtual_camera_playwright.py`.
2. **Wave 2B — Rust Protocol & Summary Enrichment (`crates/callega-protocol`, `crates/callega-daemon`):**
   - Файлы: `crates/callega-protocol/src/{ipc.rs,bot_profile.rs,summary.rs}`, `crates/callega-daemon/src/{supervisor.rs,summary.rs,api/routes_meetings.rs}`.
3. **Wave 2C — Desktop Claude-Grade Presence & Editorial Notes (`apps/desktop`):**
   - Файлы: `src/api/types.ts`, `src/styles/tokens.css`, `src/utils/{botAvatar.ts,exportShare.ts,briefingEnricher.ts}`, `src/App.tsx`, `src/data/demoData.ts`, `src/components/{BotAvatar.tsx,LivePresenceHeader.tsx,AiBriefingView.tsx,MeetingDetailView.tsx,MeetingCommandPalette.tsx,ExportShareMenu.tsx}`.
