# Hermes Meeting Plugins (Windows / Linux / macOS)

Кроссплатформенные плагины для подключения агента Hermes к звонкам без системных виртуальных аудио-драйверов (`VB-Cable` / `BlackHole` / `PulseAudio sink` не требуются):

- **`google-meet` (`v0.6.0`)** — Google Meet (`meet.google.com/...`):
  - Поканальный захват WebRTC-аудио по участникам (`participants/<Speaker>.wav`) + локальный STT (`GigaAM-v4` `:8765`, с fallback на DOM-субтитры Meet).
  - Драйверлесс-голос через WebAudio виртуальный микрофон + `TeraTTS v2` (`:8774`, `ru_m5`) — `meet_say` и непрерывный голосовой диалог `meet_dialogue` с потоковым LLM и мгновенным barge-in.
  - Событийный захват шаринга экрана (`meet_screens`): 0 FPS в простое -> in-browser Luma-Diff `160x90` -> debounce стабилизации -> 64-bit `dHash` дедупликация -> компактный WebP ring-buffer + Tier-1 текстовый дайджест в диалоге.
  - Нативный Chrome CDP-вход (`hermes meet auth`) без флага `--enable-automation` и защита от `Switch here` (`Join here too`).

- **`yandex-telemost` (`v0.5.0`)** — Яндекс Телемост (`telemost.yandex.ru/j/...`):
  - Поддержка iframe `/private-join/` и Goloom SFU с динамической атрибуцией спикеров по RTP `CSRC` + VAD (включая 4+ участников на пуле слотов).
  - Поканальные `.wav`, `transcript.txt`, `transcript.md`, `segments.jsonl` через локальный `GigaAM-v4`.
  - Драйверлесс-голос (`telemost_say`) + непрерывный голосовой диалог (`telemost_dialogue`) через `TeraTTS v2` и потоковый LLM с barge-in и подавлением эха.
  - Событийный захват шаринга экрана (`telemost_screens`) с Luma-Diff + `dHash` дедупликацией и WebP ring-buffer.

См. также [`PRODUCT_SPEC.md`](./PRODUCT_SPEC.md) — план развития в единое standalone-приложение и 1-клик установщик.
