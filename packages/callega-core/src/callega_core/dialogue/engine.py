"""Real-time conversational dialogue engine with CE Sandbox integration and ~1ms barge-in."""

from __future__ import annotations

import collections
import contextlib
import dataclasses
import http.client
import json
import re
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator, Optional

from ..audio._http import http_post_keepalive
from ..models import (
    DEFAULT_ALLOWED_TOOLS,
    FloorIntentKind,
    RoomBotEntry,
    SourceKind,
    VoiceModeConfig,
    VoiceReason,
)
from ..sandbox import CESandbox
from .echo_guard import (
    TurnClassification,
    check_voice_standby_command,
    classify_turn_text,
    detect_addressed_peer_bot,
    extract_words,
    is_echo_of_spoken,
    is_farewell_utterance,
    is_meaningful_utterance,
    match_wake_phrase_positional,
    matches_echo_signatures,
)

DEFAULT_WAKE_PHRASES: tuple[str, ...] = ("коллега", "каллега", "callega")
_SILENT_TOKEN_RE = re.compile(r"^\s*\[?\s*SILENT\s*\]?\s*[.!?:—-]*\s*$", re.IGNORECASE)

DEFAULT_DIALOGUE_PROMPT = (
    "Ты — Callega, живой голосовой ИИ-коллега на онлайн-встрече. "
    "Отвечай по-русски естественной устной речью для озвучки через TTS: МАКСИМАЛЬНО коротко и по сути "
    "(1–2 коротких предложения, до 20–25 слов, без воды, вступлений и повторов вопроса). "
    "Не используй списки, звёздочки, markdown-разметку, ссылки, скобки и блоки кода. "
    "Реплики участников приходят в формате «Имя: текст» — учитывай контекст, "
    "но в начале своего ответа НЕ пиши своё имя."
)

_THINK_BLOCK_RE = re.compile(r"<think>.*?</think>", re.IGNORECASE | re.DOTALL)
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_SELF_PREFIX_RE = re.compile(
    r"^(?:\[\d{1,2}:\d{2}(?::\d{2})?\]\s*)?(?:callega|каллега|коллега|hermes(?:\s+agent)?|гермес)\s*[:—-]\s*",
    re.IGNORECASE,
)
_SENT_BOUNDARY_RE = re.compile(r"(?<=[.!?…])\s+")
_STREAM_SENT_END_RE = re.compile(r"([.!?…]+)(?:[»\")\]]*)\s+")
_ABBR_TAIL_RE = re.compile(
    r"(?:^|\s)(?:т\.\s*д|т\.\s*п|т\.\s*е|и\.\s*о|и\.\s*т\.\s*д|г|гг|ул|пр|д|кв|см|стр|рис|табл|руб|коп|тыс|млн|млрд|сек|мин|ч|[А-ЯЁA-Z])\.$",
    re.IGNORECASE,
)


def clean_spoken_reply(text: str, bot_name: str = "Callega") -> str:
    """Strip markdown, think tags, and self-name prefixes so TTS reads clean natural speech."""
    s = _THINK_BLOCK_RE.sub(" ", text or "")
    s = _MD_LINK_RE.sub(r"\1", s)
    s = s.replace("**", " ").replace("__", " ").replace("`", " ")
    s = re.sub(r"(?m)^\s*(?:[-*•]+|\d+[.)]|#+)\s*", " ", s)
    s = s.replace("*", " ")
    s = re.sub(r"\s+", " ", s).strip()
    s = _SELF_PREFIX_RE.sub("", s).strip()
    if bot_name:
        esc = re.escape(bot_name.strip())
        s = re.sub(rf"^(?:{esc})\s*[:—-]\s*", "", s, flags=re.IGNORECASE).strip()
    return s


def split_spoken_sentences(text: str, *, max_first_chars: int = 115) -> list[str]:
    """Split a reply so the first short sentence synthesizes rapidly while the rest pipelines."""
    clean = re.sub(r"\s+", " ", (text or "")).strip()
    if not clean:
        return []
    parts = [p.strip() for p in _SENT_BOUNDARY_RE.split(clean) if p.strip()]
    if not parts:
        return [clean]

    first = parts[0]
    rest_parts = parts[1:]
    if len(first) > max_first_chars:
        clause_cut = -1
        for sep in ("; ", " — ", ": ", ", "):
            idx = first.find(sep, 24, max_first_chars)
            if idx > 0:
                clause_cut = idx + (1 if sep in {"; ", ": ", ", "} else 0)
                break
        if clause_cut > 0:
            tail_first = first[clause_cut:].lstrip(" —").strip()
            first = first[:clause_cut].strip()
            if tail_first:
                rest_parts = [tail_first, *rest_parts]

    if not rest_parts:
        return [first]
    chunks = [first]
    cur = ""
    for p in rest_parts:
        if not cur:
            cur = p
        elif len(cur) + 1 + len(p) <= 220:
            cur = f"{cur} {p}"
        else:
            chunks.append(cur)
            cur = p
    if cur:
        chunks.append(cur)
    return chunks


def iter_sentences_from_deltas(
    deltas: Iterable[str],
    *,
    bot_name: str = "Callega",
    max_first_chars: int = 115,
    max_chunk_chars: int = 200,
    cancel_event: Optional[threading.Event] = None,
) -> Iterator[str]:
    """Incrementally segment streamed LLM token deltas into clean spoken sentences."""
    buf = ""
    emitted = 0

    def _cancelled() -> bool:
        return bool(cancel_event is not None and cancel_event.is_set())

    def _clean_piece(piece: str) -> str:
        cleaned = clean_spoken_reply(piece, bot_name=bot_name if emitted == 0 else "")
        return cleaned if any(ch.isalnum() for ch in cleaned) else ""

    for delta in deltas:
        if _cancelled():
            return
        if not delta:
            continue
        buf += str(delta)
        buf = _THINK_BLOCK_RE.sub(" ", buf)
        lower_buf = buf.lower()
        open_think = lower_buf.find("<think")
        if open_think >= 0 and "</think>" not in lower_buf[open_think:] and len(buf) < 4000:
            continue

        while not _cancelled():
            cut_pos = -1
            for m in _STREAM_SENT_END_RE.finditer(buf):
                prefix = buf[: m.end(1)].strip()
                if m.group(1) == "." and _ABBR_TAIL_RE.search(prefix):
                    continue
                if emitted == 0 and len(prefix) < 12 and ":" in prefix:
                    continue
                cut_pos = m.end()
                break

            if cut_pos > 0:
                raw_piece = buf[:cut_pos]
                buf = buf[cut_pos:].lstrip()
                piece = _clean_piece(raw_piece)
                if not piece:
                    continue
                if emitted == 0 and len(piece) > max_first_chars:
                    for sub in split_spoken_sentences(piece, max_first_chars=max_first_chars):
                        if _cancelled():
                            return
                        if any(ch.isalnum() for ch in sub):
                            emitted += 1
                            yield sub
                else:
                    emitted += 1
                    yield piece
                continue

            limit = max_first_chars if emitted == 0 else max_chunk_chars
            if len(buf.strip()) > limit + 16:
                clause_cut = -1
                for sep in ("; ", " — ", ": ", ", "):
                    idx = buf.find(sep, 28, limit)
                    if idx > 0 and len(buf) - (idx + len(sep)) >= 6:
                        clause_cut = idx + (1 if sep in {"; ", ": ", ", "} else 0)
                        break
                if clause_cut > 0:
                    raw_piece = buf[:clause_cut]
                    buf = buf[clause_cut:].lstrip(" —").lstrip()
                    piece = _clean_piece(raw_piece)
                    if piece:
                        emitted += 1
                        yield piece
                        continue
            break

    if _cancelled():
        return
    buf = re.sub(r"<think>.*$", " ", buf, flags=re.IGNORECASE | re.DOTALL)
    tail = _clean_piece(buf)
    if tail:
        for sub in split_spoken_sentences(
            tail,
            max_first_chars=(max_first_chars if emitted == 0 else max_chunk_chars),
        ):
            if _cancelled():
                return
            if any(ch.isalnum() for ch in sub):
                emitted += 1
                yield sub


def openai_http_llm_caller(
    messages: list[dict[str, str]],
    *,
    endpoint: str,
    model: str = "gpt-4o-mini",
    api_key: str = "",
    timeout: float = 16.0,
    max_tokens: int = 110,
    disable_thinking: bool = True,
) -> tuple[str, str]:
    """Call an OpenAI-compatible ``/v1/chat/completions`` endpoint directly."""
    if not endpoint:
        raise RuntimeError("LLM endpoint is not configured")
    url = endpoint.rstrip("/")
    if not url.endswith("/chat/completions"):
        url = f"{url}/chat/completions" if url.endswith("/v1") else f"{url}/v1/chat/completions"
    body: dict[str, Any] = {
        "model": model or "gpt-4o-mini",
        "messages": messages,
        "max_tokens": max_tokens,
        "temperature": 0.3,
    }
    if disable_thinking:
        body["chat_template_kwargs"] = {"enable_thinking": False}
    payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json; charset=utf-8"} 
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    _status, raw = http_post_keepalive(url, payload, headers=headers, timeout=timeout)
    data = json.loads(raw.decode("utf-8", errors="replace"))
    choices = data.get("choices") or []
    text = ""
    if choices:
        msg = choices[0].get("message") or {}
        text = str(msg.get("content") or "").strip()
    if not text:
        raise RuntimeError("LLM endpoint returned empty response")
    return text, f"http:{model or 'default'}"


def openai_http_llm_stream_caller(
    messages: list[dict[str, str]],
    *,
    endpoint: str,
    model: str = "gpt-4o-mini",
    api_key: str = "",
    timeout: float = 16.0,
    max_tokens: int = 110,
    disable_thinking: bool = True,
    cancel_event: Optional[threading.Event] = None,
) -> Iterator[tuple[str, str]]:
    """Stream token deltas from an OpenAI-compatible ``/v1/chat/completions`` SSE endpoint."""
    if not endpoint:
        raise RuntimeError("LLM endpoint is not configured")
    url = endpoint.rstrip("/")
    if not url.endswith("/chat/completions"):
        url = f"{url}/chat/completions" if url.endswith("/v1") else f"{url}/v1/chat/completions"
    parsed = urllib.parse.urlsplit(url)
    scheme = (parsed.scheme or "http").lower()
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if scheme == "https" else 80)
    path = (parsed.path or "/") + (f"?{parsed.query}" if parsed.query else "")

    body: dict[str, Any] = {
        "model": model or "gpt-4o-mini",
        "messages": messages,
        "max_tokens": max_tokens,
        "temperature": 0.3,
        "stream": True,
    }
    if disable_thinking:
        body["chat_template_kwargs"] = {"enable_thinking": False}
    payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
    headers = {
        "Content-Type": "application/json; charset=utf-8",
        "Accept": "text/event-stream",
        "Content-Length": str(len(payload)),
    }
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    tag = f"http-stream:{model or 'default'}"
    conn_cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
    conn = conn_cls(host, port, timeout=timeout)
    try:
        conn.request("POST", path, body=payload, headers=headers)
        resp = conn.getresponse()
        if resp.status >= 400:
            err_body = resp.read().decode("utf-8", errors="replace")[:400]
            raise RuntimeError(f"LLM stream HTTP {resp.status}: {err_body}")
        ctype = (resp.getheader("Content-Type") or "").lower()
        if "application/json" in ctype and "event-stream" not in ctype:
            # Fallback when server ignores stream=true and returns a single JSON object
            raw = resp.read().decode("utf-8", errors="replace")
            data = json.loads(raw)
            choices = data.get("choices") or []
            if choices:
                content = str((choices[0].get("message") or {}).get("content") or "")
                if content:
                    yield content, tag
            return

        while True:
            if cancel_event is not None and cancel_event.is_set():
                break
            raw_line = resp.readline()
            if not raw_line:
                break
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line or not line.startswith("data:"):
                continue
            data_str = line[5:].strip()
            if data_str == "[DONE]":
                break
            try:
                chunk = json.loads(data_str)
            except ValueError:
                continue
            choices = chunk.get("choices") or []
            if not choices:
                continue
            delta = choices[0].get("delta") or {}
            content = delta.get("content")
            if content:
                yield str(content), tag
    finally:
        with contextlib.suppress(Exception):
            conn.close()


@dataclasses.dataclass(frozen=True)
class TurnDecision:
    """Structured Voice Mode v1 gating decision before floor_intent / LLM."""

    should_reply: bool
    reason: VoiceReason
    intent_kind: Optional[FloorIntentKind] = None
    addressed_bot_id: Optional[str] = None
    speaker_key: str = ""
    in_active_window: bool = False
    woke_by_phrase: bool = False
    classification: Optional[TurnClassification] = None
    canned_reply: Optional[str] = None
    standby_changed: Optional[bool] = None


class DialogueEngine:
    """Stateful conversational voice dialogue engine with CE Sandbox & ~1ms barge-in."""

    def __init__(
        self,
        *,
        bot_name: str = "Callega",
        platform_name: str = "онлайн-встреча",
        system_prompt: str = "",
        sandbox: Optional[CESandbox] = None,
        llm_endpoint: str = "",
        llm_model: str = "",
        llm_api_key: str = "",
        max_history: int = 24,
        llm_caller: Optional[Callable[..., tuple[str, str]]] = None,
        llm_stream_caller: Optional[Callable[..., Iterable[tuple[str, str]]]] = None,
        require_wake: bool = False,
        wake_phrases: Optional[Iterable[str]] = None,
        context_window_sec: float = 30.0,
        active_dialogue_sec: float = 10.0,
        voice_config: Optional[VoiceModeConfig] = None,
        self_session_id: str = "",
    ) -> None:
        self.sandbox = sandbox
        self.platform_name = platform_name
        if sandbox is not None:
            profile = sandbox.load_profile()
            self.bot_name = profile.display_name or bot_name.strip() or "Callega"
            self.allowed_tools: list[str] = list(profile.tools)
            self.system_prompt = sandbox.build_system_prompt(
                platform_name=platform_name,
                extra_instructions=system_prompt,
            )
        else:
            self.bot_name = bot_name.strip() or "Callega"
            self.allowed_tools = list(DEFAULT_ALLOWED_TOOLS)
            self.system_prompt = (system_prompt or "").strip() or DEFAULT_DIALOGUE_PROMPT

        self.llm_endpoint = (llm_endpoint or "").strip()
        self.model = (llm_model or "").strip()
        self.llm_api_key = (llm_api_key or "").strip()
        self.standby = False
        self.last_backend: Optional[str] = None
        self.last_barge_in_stop_latency_ms: Optional[float] = None
        self.last_filter_reason: VoiceReason = "none"
        self._history: collections.deque[dict[str, str]] = collections.deque(maxlen=max_history)
        self._recent_spoken: collections.deque[str] = collections.deque(maxlen=8)
        self._lock = threading.Lock()
        self._generation = 0
        self._active_cancel_event: Optional[threading.Event] = None
        self._using_default_llm_caller = llm_caller is None
        self._llm_caller = llm_caller or self._default_llm_caller
        self._llm_stream_caller = llm_stream_caller
        self._screen_context_provider: Optional[Callable[[], list[str]]] = None
        self.require_wake = bool(require_wake)
        self.context_window_sec = max(5.0, float(context_window_sec))
        self.active_dialogue_sec = max(0.0, float(active_dialogue_sec))
        self._active_until: float = 0.0
        # Per-speaker sliding dialogue window: speaker_key -> (dialog_start_ts, last_human_ts)
        self._speaker_windows: dict[str, tuple[float, float]] = {}
        self._consecutive_silent: dict[str, int] = {}
        self._last_bot_asked_question: bool = False
        self._self_session_id = (self_session_id or "").strip()
        self._room_roster: list[RoomBotEntry] = []
        # Cross-bot RoomEchoHint signatures: list[(expires_at_mono, set[str])]
        self._echo_hints: list[tuple[float, set[str]]] = []
        self._voice_config: Optional[VoiceModeConfig] = None
        self._joined_at: float = time.monotonic()
        self._last_reply_at: float = 0.0
        self._budget_tokens: float = 2.0
        self._budget_last_refill: float = time.monotonic()
        self._bot_speech_sec: float = 0.0
        self.wake_phrases: list[str] = self._normalize_wake_phrases(wake_phrases)
        self._full_transcript: collections.deque[tuple[float, str, str]] = collections.deque(maxlen=400)
        if voice_config is not None:
            self.apply_voice_config(voice_config)

    @staticmethod
    def _short_speaker_name(name: str) -> str:
        clean = (name or "").strip()
        if not clean:
            return "Участник"
        parts = clean.split()
        return parts[0] if len(parts) >= 2 else clean

    def _normalize_wake_phrases(self, phrases: Optional[Iterable[str]]) -> list[str]:
        raw = list(phrases) if phrases is not None else list(DEFAULT_WAKE_PHRASES)
        cleaned: list[str] = []
        seen: set[str] = set()
        for item in raw:
            norm = (item or "").strip().lower().replace("ё", "е")
            if norm and norm not in seen:
                seen.add(norm)
                cleaned.append(norm)
        return cleaned or list(DEFAULT_WAKE_PHRASES)

    def set_wake_phrases(self, phrases: Iterable[str]) -> list[str]:
        with self._lock:
            self.wake_phrases = self._normalize_wake_phrases(phrases)
            return list(self.wake_phrases)

    def apply_voice_config(self, cfg: VoiceModeConfig) -> None:
        """Apply a VoiceModeConfig v1 snapshot atomically."""
        with self._lock:
            self._voice_config = cfg
            self.require_wake = cfg.activation == "wake_phrase"
            if cfg.activation == "wake_phrase":
                self.active_dialogue_sec = max(0.0, float(cfg.active_window_ms) / 1000.0)
                if cfg.wake_phrases:
                    self.wake_phrases = self._normalize_wake_phrases(cfg.wake_phrases)
            else:
                self.active_dialogue_sec = 0.0
                self._speaker_windows.clear()
                self._active_until = 0.0
            self._budget_tokens = float(cfg.talkativeness.reply_budget_tokens)
            self._budget_last_refill = time.monotonic()

    @property
    def voice_config(self) -> Optional[VoiceModeConfig]:
        with self._lock:
            return self._voice_config

    def set_room_roster(self, bots: Iterable[RoomBotEntry]) -> None:
        with self._lock:
            self._room_roster = list(bots)

    def record_room_echo_hint(self, signatures: Iterable[str], *, ttl_ms: int = 800) -> None:
        sigs = {str(s) for s in signatures if s}
        if not sigs:
            return
        exp = time.monotonic() + max(0.1, min(float(ttl_ms), 2000.0) / 1000.0)
        with self._lock:
            now = time.monotonic()
            self._echo_hints = [(t, s) for (t, s) in self._echo_hints if t > now]
            self._echo_hints.append((exp, sigs))

    def _roster_words(self) -> list[str]:
        words: list[str] = []
        for b in self._room_roster:
            if self._self_session_id and b.session_id == self._self_session_id:
                continue
            words.append(b.display_name)
            words.extend(b.aliases)
            words.extend(b.wake_phrases)
        return words

    def _matches_wake_phrase(self, text: str) -> bool:
        with self._lock:
            phrases = list(self.wake_phrases)
            roster_words = self._roster_words()
        return (
            match_wake_phrase_positional(
                text,
                phrases,
                roster_words=roster_words,
                fuzzy=True,
            )
            is not None
        )

    def _record_and_build_context(self, valid: list[tuple[str, str]]) -> tuple[str, str]:
        now = time.monotonic()
        short_valid = [(self._short_speaker_name(spk), txt) for spk, txt in valid]
        with self._lock:
            prior_lines = [
                f"{spk}: {txt}" for _ts, spk, txt in self._full_transcript
            ]
            for spk, txt in short_valid:
                self._full_transcript.append((now, spk, txt))
        current_block = "\n".join(f"{spk}: {txt}" for spk, txt in short_valid)
        if prior_lines:
            ctx_text = "\n".join(prior_lines[-120:])
            return (
                f"[Транскрипт встречи]\n{ctx_text}\n\n[Текущая реплика]\n{current_block}",
                current_block,
            )
        return current_block, current_block

    def _default_llm_caller(
        self,
        messages: list[dict[str, str]],
        *,
        model: str = "",
        timeout: float = 16.0,
    ) -> tuple[str, str]:
        if self.llm_endpoint:
            return openai_http_llm_caller(
                messages,
                endpoint=self.llm_endpoint,
                model=model or self.model or "gpt-4o-mini",
                api_key=self.llm_api_key,
                timeout=timeout,
            )
        # Deterministic offline conversational fallback when no LLM endpoint is configured
        last_user = ""
        for msg in reversed(messages):
            if msg.get("role") == "user":
                last_user = str(msg.get("content") or "").strip()
                break
        snippet = last_user.split(":", 1)[-1].strip() if ":" in last_user else last_user
        if "?" in snippet:
            return "Принял вопрос, зафиксировал в протоколе и готов помочь разобраться.", "offline:fallback"
        return "Понял, зафиксировал это в заметках встречи.", "offline:fallback"

    def set_screen_context_provider(self, provider: Optional[Callable[[], list[str]]]) -> None:
        with self._lock:
            self._screen_context_provider = provider

    def _augment_system_prompt(self, base_prompt: str, *, in_active_dialogue: bool = False) -> str:
        model_label = self.model or "Qwen 4"
        prompt = (
            f"{base_prompt}\n\n"
            f"Твой стек: локальная модель {model_label} на движке Базальт, распознавание речи Гига-АМ, озвучка Тера ТТС (поддерживаешь мгновенное перебивание). "
            "Не выдумывай чужие модели или компании (ты НЕ от Яндекса). "
            "Правила живого голосового ответа: "
            "весь транскрипт встречи уже передан тебе в блоке [Транскрипт встречи]. "
            "У тебя нет вызова внешних функций во время речи — НИКОГДА не говори 'давай проверю', 'сейчас посмотрю' или 'секунду', "
            "отвечай сразу конкретными фактами из транскрипта. "
            "Не произноси фамилии и не коверкай имена участников — обращайся на 'ты' без имени или только по имени. "
            "Пиши строго на русском языке кириллицей (никакого транслита латиницей). "
            "Отвечай коротко и по делу: 1–2 предложения (до 20–25 слов), без вступлений и markdown."
        )
        if self.require_wake:
            if in_active_dialogue:
                prompt = (
                    f"{prompt}\n\nСейчас идёт активный диалог с тобой — участник продолжает разговор без повтора твоего имени. "
                    "Отвечай прямо по сути на текущую реплику. "
                    "Выведи строго [SILENT] ТОЛЬКО если участник явно переключился на разговор с другим человеком или попрощался."
                )
            else:
                triggers = ", ".join(self.wake_phrases)
                prompt = (
                    f"{prompt}\n\nРежим вызова по триггеру ({triggers}): "
                    "учитывай возможные опечатки ASR (например 'Олега'='Коллега', 'Вермес'/'Гермис'='Гермес'). "
                    "Сначала оцени намерение: обращаются ли к тебе? "
                    "Если тебя просто позвали по имени ('Коллега?'/'Гермес?') — коротко откликнись ('Да, слушаю?'). "
                    "Если слово упомянули в третьем лице в рассказе (например, 'вчера с коллегой/гермесом делал') и ответа от тебя не ждут — "
                    "выведи строго одно слово [SILENT] и больше ничего."
                )
        provider = self._screen_context_provider
        if provider is None:
            return prompt
        try:
            lines = [ln.strip() for ln in (provider() or []) if isinstance(ln, str) and ln.strip()]
        except Exception:
            lines = []
        if not lines:
            return prompt
        digest = "\n".join(lines[-3:])
        return f"{prompt}\n\nТекущий шаринг экрана (Tier-1 метаданные без пикселей):\n{digest}"

    def update_config(
        self,
        *,
        system_prompt: Optional[str] = None,
        model: Optional[str] = None,
        standby: Optional[bool] = None,
    ) -> None:
        with self._lock:
            if system_prompt is not None:
                if self.sandbox is not None:
                    self.system_prompt = self.sandbox.build_system_prompt(
                        platform_name=self.platform_name,
                        extra_instructions=system_prompt,
                    )
                else:
                    self.system_prompt = system_prompt.strip() or DEFAULT_DIALOGUE_PROMPT
            if model is not None:
                self.model = model.strip()
            if standby is not None:
                self.standby = bool(standby)

    def record_spoken(self, text: str) -> None:
        """Record an actually-spoken bot phrase for echo guard & history (un-normalized text).

        Never extends per-speaker dialogue windows (prevents self-sustaining loops).
        """
        clean = (text or "").strip()
        if not clean:
            return
        with self._lock:
            self._recent_spoken.append(clean)
            self._last_bot_asked_question = clean.rstrip().endswith("?")
            est_sec = max(0.8, len(extract_words(clean)) / 2.6)
            self._bot_speech_sec += est_sec
            if not (self._history and self._history[-1]["role"] == "assistant" and self._history[-1]["content"] == clean):
                self._history.append({"role": "assistant", "content": clean})
            if not (self._full_transcript and self._full_transcript[-1][1] == self.bot_name and self._full_transcript[-1][2] == clean):
                self._full_transcript.append((time.monotonic(), self.bot_name, clean))

    def is_echo(self, heard_text: str, *, threshold: float = 0.62) -> bool:
        now = time.monotonic()
        with self._lock:
            recent = list(self._recent_spoken)
            self._echo_hints = [(t, s) for (t, s) in self._echo_hints if t > now]
            merged_sigs: set[str] = set()
            for _t, sigs in self._echo_hints:
                merged_sigs.update(sigs)
        if is_echo_of_spoken(heard_text, recent, threshold=threshold):
            return True
        if merged_sigs and matches_echo_signatures(heard_text, merged_sigs):
            return True
        return False

    @property
    def generation(self) -> int:
        with self._lock:
            return self._generation

    def begin_generation(self) -> tuple[int, threading.Event]:
        """Start a new reply generation token and cancellable event."""
        with self._lock:
            self._generation += 1
            ev = threading.Event()
            self._active_cancel_event = ev
            return self._generation, ev

    def trigger_barge_in(self, *, stop_playback_fn: Optional[Callable[[], Any]] = None) -> float:
        """Cancel in-flight LLM/TTS generation and stop playback immediately (~1ms latency)."""
        t0 = time.perf_counter()
        with self._lock:
            self._generation += 1
            ev = self._active_cancel_event
            self._active_cancel_event = None
            if ev is not None:
                ev.set()
        if stop_playback_fn is not None:
            with contextlib.suppress(Exception):
                stop_playback_fn()
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 3)
        with self._lock:
            self.last_barge_in_stop_latency_ms = latency_ms
        return latency_ms

    def _post_clean_reply(self, raw_reply: str) -> str:
        if _SILENT_TOKEN_RE.match(raw_reply or "") or (raw_reply or "").strip().upper().startswith("[SILENT]"):
            return ""
        spoken = clean_spoken_reply(raw_reply, bot_name=self.bot_name)
        if _SILENT_TOKEN_RE.match(spoken):
            return ""
        if self.sandbox is not None:
            spoken = self.sandbox.enforce_conversational_reply(spoken)
        with self._lock:
            vc = self._voice_config
        if vc is not None:
            # Enforce speech.max_sentences and speech.max_words (never looser than CE Sandbox)
            sents = split_spoken_sentences(spoken)
            if len(sents) > vc.speech.max_sentences:
                spoken = " ".join(sents[: vc.speech.max_sentences])
            words = spoken.split()
            if len(words) > vc.speech.max_words:
                spoken = " ".join(words[: vc.speech.max_words]).rstrip(",;:—-") + "."
        return spoken

    def _is_speaker_window_open(self, speaker_key: str, now: float) -> bool:
        win = self._speaker_windows.get(speaker_key)
        if win is None:
            return False
        dialog_start, last_human = win
        t_win = self.active_dialogue_sec
        if t_win <= 0.0:
            return False
        t_max = (
            float(self._voice_config.talkativeness.dialogue_max_ms) / 1000.0
            if self._voice_config is not None
            else 90.0
        )
        if (now - last_human) <= t_win and (now - dialog_start) <= t_max:
            return True
        self._speaker_windows.pop(speaker_key, None)
        return False

    def _touch_speaker_window(self, speaker_key: str, now: float, *, reset_start: bool = False) -> None:
        if self.active_dialogue_sec <= 0.0:
            return
        if reset_start or speaker_key not in self._speaker_windows:
            self._speaker_windows[speaker_key] = (now, now)
        else:
            dialog_start, _last = self._speaker_windows[speaker_key]
            self._speaker_windows[speaker_key] = (dialog_start, now)
        self._active_until = now + self.active_dialogue_sec

    def _check_talkativeness_budget(self, now: float, *, woke_by_phrase: bool) -> bool:
        """Enforce VoiceModeConfig.talkativeness (token bucket, min gap, entry quiet, talk ratio)."""
        vc = self._voice_config
        if vc is None:
            return True
        pol = vc.talkativeness
        # Entry quiet period after join (explicit wake can override only if entry_quiet_ms == 0)
        if pol.entry_quiet_ms > 0 and (now - self._joined_at) * 1000.0 < pol.entry_quiet_ms:
            if not woke_by_phrase:
                return False
        # Min gap between auto-replies
        if self._last_reply_at > 0 and pol.min_reply_gap_ms > 0:
            if (now - self._last_reply_at) * 1000.0 < pol.min_reply_gap_ms:
                return False
        # Refill token bucket
        elapsed_ms = max(0.0, (now - self._budget_last_refill) * 1000.0)
        if pol.reply_budget_refill_ms > 0:
            refilled = elapsed_ms / float(pol.reply_budget_refill_ms)
            if refilled > 0:
                self._budget_tokens = min(
                    float(pol.reply_budget_tokens),
                    self._budget_tokens + refilled,
                )
                self._budget_last_refill = now
        if self._budget_tokens < 1.0:
            return False
        # Talk ratio cap (after at least 20s in meeting so first turns are never unfairly blocked)
        meeting_age = now - self._joined_at
        if meeting_age >= 20.0 and (self._bot_speech_sec / meeting_age) > pol.max_talk_ratio:
            if not woke_by_phrase:
                return False
        return True

    def _consume_reply_budget(self, now: float) -> None:
        if self._voice_config is not None:
            self._budget_tokens = max(0.0, self._budget_tokens - 1.0)
            self._last_reply_at = now

    def evaluate_turn(
        self,
        turns: list[tuple[str, str]],
        *,
        source_kind: SourceKind = "human",
        platform_peer_id: Optional[str] = None,
        duration_s: Optional[float] = None,
        now: Optional[float] = None,
    ) -> TurnDecision:
        """Run Voice Mode v1 deterministic gating (source identity, echo, backchannel, fragment, positional wake, per-speaker window, talkativeness)."""
        t_now = time.monotonic() if now is None else float(now)
        raw_valid = [(spk.strip() or "Участник", txt.strip()) for spk, txt in turns if (txt or "").strip()]
        if not raw_valid:
            return TurnDecision(should_reply=False, reason="incomplete_turn")

        speaker_name = raw_valid[-1][0]
        speaker_key = (platform_peer_id or speaker_name).strip().lower()
        combined_raw = " ".join(txt for _s, txt in raw_valid)

        # 1. Strict source identity invariants (never auto-reply to peer bots or unknown/mixed sources)
        if source_kind in ("peer_bot", "self_bot"):
            self.last_filter_reason = "peer_bot"
            return TurnDecision(should_reply=False, reason="peer_bot", speaker_key=speaker_key)
        if source_kind in ("unknown", "mixed"):
            self.last_filter_reason = "unknown_source"
            return TurnDecision(should_reply=False, reason="unknown_source", speaker_key=speaker_key)

        # 2. Voice config activation/output checks
        with self._lock:
            vc = self._voice_config
            cur_standby = self.standby
            roster = list(self._room_roster)
            asked_q = self._last_bot_asked_question

        if vc is not None and (not vc.output_enabled or vc.activation == "off"):
            self.last_filter_reason = "voice_disabled"
            return TurnDecision(should_reply=False, reason="voice_disabled", speaker_key=speaker_key)

        # 3. Acoustic echo guard (own TTS + cross-bot RoomEchoHint)
        if self.is_echo(combined_raw):
            self.last_filter_reason = "echo"
            return TurnDecision(should_reply=False, reason="echo", speaker_key=speaker_key)

        # 4. Standby voice commands
        new_standby, canned = check_voice_standby_command(combined_raw, cur_standby, bot_name=self.bot_name)
        if new_standby is True:
            with self._lock:
                self.standby = True
                self._active_until = 0.0
                self._speaker_windows.clear()
            self.last_filter_reason = "paused"
            return TurnDecision(
                should_reply=bool(canned),
                reason="paused",
                speaker_key=speaker_key,
                canned_reply=canned if canned else None,
                standby_changed=True,
            )
        if new_standby is False:
            with self._lock:
                self.standby = False

        # 5. Positional wake & peer-bot addressing checks
        woke_by_phrase = self._matches_wake_phrase(combined_raw)
        peer_addressed = detect_addressed_peer_bot(
            combined_raw,
            roster,
            self_session_id=self._self_session_id,
        )
        if peer_addressed is not None and not woke_by_phrase:
            # Human explicitly addressed another bot in the room -> close our window and yield
            with self._lock:
                self._speaker_windows.pop(speaker_key, None)
            self.last_filter_reason = "peer_bot"
            return TurnDecision(
                should_reply=False,
                reason="peer_bot",
                addressed_bot_id=peer_addressed.bot_profile_id,
                speaker_key=speaker_key,
            )

        with self._lock:
            in_active_window = self._is_speaker_window_open(speaker_key, t_now)

        # Farewell closes active speaker dialogue window
        if in_active_window and is_farewell_utterance(combined_raw) and not woke_by_phrase:
            with self._lock:
                self._speaker_windows.pop(speaker_key, None)
            self.last_filter_reason = "window_expired"
            return TurnDecision(should_reply=False, reason="window_expired", speaker_key=speaker_key)

        # 6. Backchannel & fragment classification (VOICE_MODE_BENCHMARK.md §5.3)
        bc_policy = vc.backchannel if vc is not None else "balanced"
        eot_mode = vc.eot.mode if vc is not None else "semantic"
        classification = classify_turn_text(
            combined_raw,
            duration_s=duration_s,
            backchannel_policy=bc_policy,
            in_dialogue=in_active_window,
            wake_hit=woke_by_phrase,
            answer_expected=asked_q,
            eot_mode=eot_mode,
        )
        if classification.kind == "backchannel":
            self.last_filter_reason = "backchannel"
            return TurnDecision(
                should_reply=False,
                reason="backchannel",
                speaker_key=speaker_key,
                in_active_window=in_active_window,
                classification=classification,
            )
        if classification.kind in ("fragment", "noise"):
            self.last_filter_reason = "incomplete_turn"
            return TurnDecision(
                should_reply=False,
                reason="incomplete_turn",
                speaker_key=speaker_key,
                in_active_window=in_active_window,
                classification=classification,
            )

        # 7. Activation gate (wake_phrase vs open)
        if self.require_wake:
            if not woke_by_phrase and not in_active_window:
                self.last_filter_reason = "waiting_wake"
                return TurnDecision(
                    should_reply=False,
                    reason="waiting_wake",
                    speaker_key=speaker_key,
                    classification=classification,
                )
            intent_kind: FloorIntentKind = "wake" if woke_by_phrase else "follow_up"
        else:
            intent_kind = "wake" if woke_by_phrase else "open"

        # 8. Talkativeness guardrails
        with self._lock:
            budget_ok = self._check_talkativeness_budget(t_now, woke_by_phrase=woke_by_phrase)
        if not budget_ok:
            self.last_filter_reason = "voice_backpressure"
            return TurnDecision(
                should_reply=False,
                reason="voice_backpressure",
                speaker_key=speaker_key,
                in_active_window=in_active_window,
                woke_by_phrase=woke_by_phrase,
                classification=classification,
            )

        # Human utterance extends ONLY this speaker's dialogue window
        if self.require_wake and (woke_by_phrase or in_active_window):
            with self._lock:
                self._touch_speaker_window(speaker_key, t_now, reset_start=woke_by_phrase and not in_active_window)

        self.last_filter_reason = "none"
        return TurnDecision(
            should_reply=True,
            reason="none",
            intent_kind=intent_kind,
            speaker_key=speaker_key,
            in_active_window=in_active_window,
            woke_by_phrase=woke_by_phrase,
            classification=classification,
        )

    def reply_to_turns(
        self,
        turns: list[tuple[str, str]],
        *,
        source_kind: SourceKind = "human",
        platform_peer_id: Optional[str] = None,
        duration_s: Optional[float] = None,
        now: Optional[float] = None,
    ) -> Optional[tuple[str, str]]:
        """Generate one concise conversational reply for coalesced ``(speaker, text)`` turns."""
        valid = [(spk.strip() or "Участник", txt.strip()) for spk, txt in turns if is_meaningful_utterance(txt)]
        if not valid:
            return None
        decision = self.evaluate_turn(
            valid,
            source_kind=source_kind,
            platform_peer_id=platform_peer_id,
            duration_s=duration_s,
            now=now,
        )
        if decision.canned_reply:
            self.record_spoken(decision.canned_reply)
            return decision.canned_reply, "command:standby"
        if not decision.should_reply:
            # Still record valid human turns in meeting transcript context
            if source_kind == "human" and decision.reason not in ("echo", "paused"):
                self._record_and_build_context(valid)
            return None

        user_msg, short_turn = self._record_and_build_context(valid)
        with self._lock:
            sys_prompt = self.system_prompt
            eff_mod = self.model
            history_snapshot = list(self._history)

        messages = [
            {"role": "system", "content": self._augment_system_prompt(sys_prompt, in_active_dialogue=decision.in_active_window)},
            *history_snapshot,
            {"role": "user", "content": user_msg},
        ]
        raw_reply, tag = self._llm_caller(messages, model=eff_mod, timeout=16.0)
        spoken = self._post_clean_reply(raw_reply)
        t_now = time.monotonic() if now is None else float(now)
        if not spoken:
            with self._lock:
                cnt = self._consecutive_silent.get(decision.speaker_key, 0) + 1
                self._consecutive_silent[decision.speaker_key] = cnt
                if cnt >= 2:
                    self._speaker_windows.pop(decision.speaker_key, None)
            return None
        with self._lock:
            self._consecutive_silent[decision.speaker_key] = 0
            self._history.append({"role": "user", "content": short_turn})
            self._history.append({"role": "assistant", "content": spoken})
            self._recent_spoken.append(spoken)
            self._last_bot_asked_question = spoken.rstrip().endswith("?")
            self._bot_speech_sec += max(0.8, len(extract_words(spoken)) / 2.6)
            self._full_transcript.append((t_now, self.bot_name, spoken))
            self._consume_reply_budget(t_now)
            self.last_backend = tag
        return spoken, tag

    def stream_reply_to_turns(
        self,
        turns: list[tuple[str, str]],
        *,
        cancel_event: Optional[threading.Event] = None,
        commit_history: bool = True,
        source_kind: SourceKind = "human",
        platform_peer_id: Optional[str] = None,
        duration_s: Optional[float] = None,
        now: Optional[float] = None,
        pre_evaluated: Optional[TurnDecision] = None,
    ) -> Iterator[tuple[str, str]]:
        """Stream completed ``(sentence, backend_tag)`` tuples with instant barge-in cancellation."""
        if cancel_event is not None and cancel_event.is_set():
            return
        valid = [(spk.strip() or "Участник", txt.strip()) for spk, txt in turns if is_meaningful_utterance(txt)]
        if not valid:
            return
        decision = pre_evaluated or self.evaluate_turn(
            valid,
            source_kind=source_kind,
            platform_peer_id=platform_peer_id,
            duration_s=duration_s,
            now=now,
        )
        if decision.canned_reply:
            if not (cancel_event is not None and cancel_event.is_set()):
                if commit_history:
                    self.record_spoken(decision.canned_reply)
                for chunk in split_spoken_sentences(decision.canned_reply):
                    if cancel_event is not None and cancel_event.is_set():
                        return
                    yield chunk, "command:standby"
            return
        if not decision.should_reply:
            if source_kind == "human" and decision.reason not in ("echo", "paused"):
                self._record_and_build_context(valid)
            return

        user_msg, short_turn = self._record_and_build_context(valid)
        with self._lock:
            sys_prompt = self.system_prompt
            eff_mod = self.model
            history_snapshot = list(self._history)
            vc = self._voice_config
            if cancel_event is None:
                self._generation += 1
                cancel_event = threading.Event()
                self._active_cancel_event = cancel_event
            else:
                self._active_cancel_event = cancel_event

        messages = [
            {"role": "system", "content": self._augment_system_prompt(sys_prompt, in_active_dialogue=decision.in_active_window)},
            *history_snapshot,
            {"role": "user", "content": user_msg},
        ]

        emitted_sentences: list[str] = []
        active_tag: list[str] = [self.last_backend or "stream:llm"]
        ce_max_sents = self.sandbox.policy.max_reply_sentences if (self.sandbox and self.sandbox.policy.enforce_short_dialogue_style) else 6
        vc_max_sents = vc.speech.max_sentences if vc is not None else ce_max_sents
        max_sentences = min(ce_max_sents, vc_max_sents)
        disable_thinking = True if vc is None else (vc.speech.thinking == "off")

        # Use injected stream caller, OR real OpenAI SSE stream caller when llm_endpoint is set
        stream_fn = self._llm_stream_caller
        if stream_fn is None and self._using_default_llm_caller and self.llm_endpoint:
            def _http_stream(msgs, *, model="", timeout=16.0, cancel_event=None):
                return openai_http_llm_stream_caller(
                    msgs,
                    endpoint=self.llm_endpoint,
                    model=model or self.model or "gpt-4o-mini",
                    api_key=self.llm_api_key,
                    timeout=timeout,
                    disable_thinking=disable_thinking,
                    cancel_event=cancel_event,
                )
            stream_fn = _http_stream

        if stream_fn is not None:
            def _delta_gen() -> Iterator[str]:
                for delta, tag in stream_fn(
                    messages,
                    model=eff_mod,
                    timeout=16.0,
                    cancel_event=cancel_event,
                ):
                    if cancel_event.is_set():
                        return
                    if tag:
                        active_tag[0] = tag
                        with self._lock:
                            self.last_backend = tag
                    if delta:
                        yield delta

            for sent in iter_sentences_from_deltas(
                _delta_gen(),
                bot_name=self.bot_name,
                cancel_event=cancel_event,
            ):
                if cancel_event.is_set():
                    break
                if _SILENT_TOKEN_RE.match(sent) or sent.strip().upper().startswith("[SILENT]"):
                    break
                if len(emitted_sentences) >= max_sentences:
                    break
                emitted_sentences.append(sent)
                yield sent, active_tag[0]
        else:
            raw_reply, tag = self._llm_caller(messages, model=eff_mod, timeout=16.0)
            if cancel_event.is_set():
                return
            active_tag[0] = tag
            with self._lock:
                self.last_backend = tag
            spoken = self._post_clean_reply(raw_reply)
            if spoken:
                for sent in split_spoken_sentences(spoken):
                    if cancel_event.is_set():
                        break
                    if len(emitted_sentences) >= max_sentences:
                        break
                    emitted_sentences.append(sent)
                    yield sent, tag

        t_now = time.monotonic() if now is None else float(now)
        if not emitted_sentences and not cancel_event.is_set():
            with self._lock:
                cnt = self._consecutive_silent.get(decision.speaker_key, 0) + 1
                self._consecutive_silent[decision.speaker_key] = cnt
                if cnt >= 2:
                    self._speaker_windows.pop(decision.speaker_key, None)
        elif commit_history and emitted_sentences and not cancel_event.is_set():
            joined = " ".join(emitted_sentences)
            with self._lock:
                self._consecutive_silent[decision.speaker_key] = 0
                self._history.append({"role": "user", "content": short_turn})
                self._history.append({"role": "assistant", "content": joined})
                self._recent_spoken.append(joined)
                self._last_bot_asked_question = joined.rstrip().endswith("?")
                self._bot_speech_sec += max(0.8, len(extract_words(joined)) / 2.6)
                self._full_transcript.append((t_now, self.bot_name, joined))
                self._consume_reply_budget(t_now)

    def seed_from_segments(self, segments_path: Path) -> int:
        if not segments_path.is_file():
            return 0
        loaded = 0
        with self._lock:
            self._history.clear()
            for raw in segments_path.read_text(encoding="utf-8-sig", errors="replace").splitlines():
                if not raw.strip():
                    continue
                with contextlib.suppress(ValueError):
                    obj = json.loads(raw)
                    if not isinstance(obj, dict):
                        continue
                    spk = str(obj.get("speaker") or "").strip()
                    txt = str(obj.get("text") or "").strip()
                    if not txt:
                        continue
                    is_self = bool(obj.get("isBot")) or obj.get("trackId") == "tts-out" or spk.lower() == self.bot_name.lower()
                    role = "assistant" if is_self else "user"
                    content = txt if is_self else f"{spk or 'Участник'}: {txt}"
                    self._history.append({"role": role, "content": content})
                    loaded += 1
        return loaded


DialogueResponder = DialogueEngine
