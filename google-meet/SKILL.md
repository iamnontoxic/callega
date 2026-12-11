---
name: google_meet
description: Join a Google Meet call, capture per-participant WebRTC audio (GigaAM-v4 STT), capture screen-share slides, and speak/hold live voice dialogue via driverless WebAudio + TeraTTS v2.
version: 0.6.0
platforms:
  - linux
  - macos
  - windows
metadata:
  hermes:
    tags: [meetings, google-meet, transcription, diarization, realtime-voice, screen-share]
---

# google_meet

## Назначение

Подключает Hermes к звонку **Google Meet** (`https://meet.google.com/...`), перехватывает WebRTC-аудио раздельно по каждому участнику (`participants/<Имя>.wav`), транскрибирует речь через локальный **GigaAM-v4** (`:8765`), захватывает демонстрацию экрана событийно (`meet_screens`, `0 FPS` в простое -> Luma-Diff + `dHash` -> WebP) и позволяет говорить в звонке или вести живой голосовой диалог с barge-in через **driverless WebAudio virtual mic + TeraTTS v2 (`:8774`, голос `ru_m5`)** — без VB-Cable / BlackHole / PulseAudio.

## Инструменты

| Tool | Параметры | Описание |
|---|---|---|
| `meet_join` | `url`, `guest_name?`, `mode?`, `auto_reply?`, `dialogue_prompt?`, `duration?`, `headed?`, `use_saved_auth?`, `node?` | Подключиться к встрече в фоне (`auto_reply=true` сразу включает живой голосовой диалог) |
| `meet_status` | `node?` | Статус звонка, участники, дорожки, `autoReply`, статус шаринга экрана (`screenShareActive`, `screenFramesCount`) |
| `meet_transcript` | `last?`, `format?` (`dialogue` / `markdown` / `segments`), `speaker?`, `node?` | Прочитать транскрибацию разговора по ролям |
| `meet_screens` | `last?`, `unique_only?`, `capture_now?` | Список ключевых кадров демонстрации экрана (WebP) или принудительный снимок (`capture_now=true`); для разбора содержимого передай `path` в `vision_analyze` |
| `meet_say` | `text`, `voice?` (`ru_m5` default / `ru_f1` / `ru_f2` / `ru_m1`), `wait_finish?`, `node?` | Произнести реплику в звонок через TeraTTS v2 и встроенный WebAudio-микрофон |
| `meet_dialogue` | `enabled`, `system_prompt?`, `voice?`, `model?` | Включить/выключить постоянный живой голосовой диалог на лету (STT -> LLM -> потоковый TTS с barge-in) |
| `meet_leave` | `node?` | Дотранскрибировать текущие фразы, выйти из звонка и финализировать артефакты |

## Preflight и авторизация

```bash
hermes meet setup     # проверка Playwright, Chrome, STT (:8765), TTS (:8774), auth
hermes meet auth      # нативный Chrome + CDP (Google не блокирует вход)
hermes meet join https://meet.google.com/abc-defg-hij --dialogue
```

## Порядок работы агента

1. Вызови `meet_join(url=..., guest_name=..., auto_reply=...)` (для аккаунта передай `use_saved_auth=true`).
2. Проверь подключение через `meet_status()` (`inCall: true` или `lobbyWaiting: true`).
3. В ходе звонка читай реплики через `meet_transcript(last=20)` и слайды через `meet_screens(last=5)` (если нужно увидеть детали слайда — открой `path` через `vision_analyze`).
4. Для разовой реплики используй `meet_say(text=...)`, для непрерывного общения — `meet_dialogue(enabled=true)`.
5. По завершении вызови `meet_leave()` и собери итоги из `meet_transcript(format="markdown")`.

## Артефакты встречи

Сохраняются в `$HERMES_HOME/workspace/meetings/<meeting-id>/`:
- `transcript.txt` / `transcript.md` / `segments.jsonl` — чистая транскрибация по ролям
- `participants/<Имя>.wav` — отдельные аудиодорожки участников (16 kHz PCM WAV)
- `screens/f_XXXX.webp` + `screens/index.json` — уникальные ключевые кадры демонстрации экрана
