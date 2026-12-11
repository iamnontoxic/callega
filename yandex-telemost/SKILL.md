---
name: yandex_telemost
description: Join a Yandex Telemost call (telemost.yandex.ru/j/...), record each participant's voice track separately via WebRTC, and transcribe into a clean multi-speaker dialogue.
version: 0.5.0
platforms:
  - linux
  - macos
  - windows
metadata:
  hermes:
    tags: [meetings, yandex-telemost, telemost, transcription, diarization, russian-stt, screen-share]
---

# yandex_telemost

## Назначение

Позволяет агенту Hermes подключиться к встрече в **Яндекс Телемосте** (`https://telemost.yandex.ru/j/...` или `telemost.360.yandex.ru/j/...`), перехватывать и записывать аудиопотоки WebRTC **отдельно по каждому участнику** (`participants/<Имя>.wav`), распознавать речь через локальный **GigaAM-v4** (или встроенный STT Hermes) и собирать чистую транскрибацию разговора по ролям (`transcript.txt` и `transcript.md`).

## Инструменты

| Tool | Параметры | Описание |
|---|---|---|
| `telemost_join` | `url`, `guest_name?`, `auto_reply?`, `dialogue_prompt?`, `duration?`, `language?`, `save_participant_wavs?`, `headed?`, `use_saved_auth?` | Подключиться к встрече в фоне (опционально сразу в режиме живого голосового диалога `auto_reply=true`) |
| `telemost_status` | — | Статус звонка, участники, число дорожек, режим `autoReply` и реплики |
| `telemost_transcript` | `last?`, `format?` (`dialogue` / `markdown` / `segments`), `speaker?` | Прочитать готовую транскрибацию диалога |
| `telemost_screens` | `last?`, `unique_only?`, `capture_now?` | Список захваченных ключевых кадров шаринга экрана (`0 FPS` в простое -> Luma-Diff + `dHash` -> WebP) или принудительный снимок; для разбора передай `path` в `vision_analyze` |
| `telemost_say` | `text`, `voice?` (`ru_m5` default / `ru_f1` / `ru_f2` / `ru_m1` / Silero), `wait_finish?` | Произнести реплику голосом во встрече через TeraTTS v2 (`ru_m5`) и WebAudio-микрофон (с параллельным авто-unmute/mute) |
| `telemost_dialogue` | `enabled`, `system_prompt?`, `voice?`, `model?` | На лету включить/выключить режим постоянного живого голосового диалога (STT → быстрый LLM → потоковый TeraTTS v2 с barge-in) |
| `telemost_leave` | — | Дотранскрибировать текущие фразы, выйти со встречи и финализировать файлы |

## Порядок работы агента

1. Вызови `telemost_join(url="https://telemost.yandex.ru/j/...", guest_name="Hermes Note-Taker")`.
2. Проверь подключение через `telemost_status()` (`inCall: true` или `lobbyWaiting: true`, если включена комната ожидания).
3. В ходе звонка читай свежие реплики через `telemost_transcript(last=20, format="dialogue")`.
4. По завершении вызови `telemost_leave()`, затем получи полный оформленный протокол `telemost_transcript(format="markdown")`.

## Артефакты встречи

Сохраняются в `$HERMES_HOME/workspace/telemost/<meeting-id>/`:
- `transcript.txt` — чистый диалог `[HH:MM:SS] Имя участника: Реплика` (соседние короткие фразы одного спикера склеены в связные абзацы)
- `transcript.md` — оформленный Markdown-отчёт со статистикой по участникам и диалогом
- `segments.jsonl` — атомарные таймкодированные сегменты
- `participants/<Имя>.wav` — отдельные голосовые аудиодорожки каждого участника (16 kHz PCM WAV)
- `screens/f_XXXX.webp` + `screens/index.json` — уникальные ключевые кадры демонстрации экрана
