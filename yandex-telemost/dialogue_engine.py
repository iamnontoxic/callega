"""Real-time continuous voice dialogue engine for Yandex Telemost meetings.

Listens to transcribed participant utterances, coalesces multi-clause turns,
guards against acoustic speakerphone echo, supports voice standby/wake commands
and barge-in, generates concise conversational Russian replies via Hermes'
auxiliary LLM client (preferring low-latency direct HTTPS models such as
``openai-codex/gpt-6.2-sol`` with automatic fallback to the active main model),
and splits replies into sentence chunks for sub-second TeraTTS v2 streaming.
"""

from __future__ import annotations

import collections
import contextlib
import importlib
import json
import os
import queue
import re
import sys
import threading
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator, Optional

DEFAULT_DIALOGUE_PROMPT = (
    "Ты — Гермес (Hermes Agent), живой голосовой собеседник и ИИ-ассистент Евгения в звонке Яндекс Телемоста. "
    "Отвечай по-русски естественной устной речью для озвучки через TTS: коротко, живо и по делу "
    "(обычно 1–2 коротких предложения, подробнее — только если собеседник прямо попросил). "
    "Не используй списки, звёздочки, markdown-разметку, ссылки и блоки кода. "
    "Реплики участников приходят в формате «Имя: текст» — учитывай, кто говорит, "
    "но в начале своего ответа НЕ пиши своё имя («Hermes Agent:» или «Гермес:»)."
)

_WORD_RE = re.compile(r"[0-9A-Za-zА-Яа-яЁё]+")
_THINK_BLOCK_RE = re.compile(r"<think>.*?</think>", re.IGNORECASE | re.DOTALL)
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_SELF_PREFIX_RE = re.compile(
    r"^(?:\[\d{1,2}:\d{2}(?::\d{2})?\]\s*)?(?:hermes(?:\s+agent)?|гермес)\s*[:—-]\s*",
    re.IGNORECASE,
)
_SENT_BOUNDARY_RE = re.compile(r"(?<=[.!?…])\s+")
_STANDBY_CMD_RE = re.compile(
    r"\b(?:помолчи|замолчи|режим\s+тишины|не\s+отвечай(?:\s+пока)?|пауза\s+диалога)\b",
    re.IGNORECASE,
)
_WAKE_CMD_RE = re.compile(
    r"\b(?:гермес|эрмес|хермес|hermes|включи\s+диалог|продолжай\s+диалог|вернись\s+в\s+диалог)\b",
    re.IGNORECASE,
)
_STREAM_SENT_END_RE = re.compile(r"([.!?…]+)(?:[»\")\]]*)\s+")
_ABBR_TAIL_RE = re.compile(
    r"(?:^|\s)(?:т\.\s*д|т\.\s*п|т\.\s*е|и\.\s*о|и\.\s*т\.\s*д|г|гг|ул|пр|д|кв|см|стр|рис|табл|руб|коп|тыс|млн|млрд|сек|мин|ч|[А-ЯЁA-Z])\.$",
    re.IGNORECASE,
)
_INCOMPLETE_TAIL_WORDS = frozenset({
    "и", "а", "но", "или", "либо", "да", "что", "чтобы", "потому", "поскольку",
    "если", "когда", "пока", "хотя", "как", "будто", "словно", "зато", "однако",
    "также", "же", "бы", "ли", "не", "ни", "в", "во", "на", "с", "со", "к", "ко",
    "по", "за", "из", "изо", "у", "о", "об", "обо", "про", "для", "без", "до",
    "от", "ото", "при", "через", "между", "над", "под", "перед", "после", "кроме",
    "вместо", "насчет",
})


def compute_coalesce_delay(
    text: str,
    *,
    complete_sec: float = 0.28,
    incomplete_sec: float = 0.75,
) -> float:
    """Return smart post-utterance coalescing wait (seconds) based on syntax completeness.

    - ~0.25-0.35s when the utterance ends with terminal sentence punctuation (``.?!…``)
      and does not trail a dangling conjunction/preposition.
    - ~0.65-0.85s when cut mid-thought on a comma, dash, conjunction, preposition, or open clause.
    """
    raw = (text or "").strip()
    if not raw:
        return float(incomplete_sec)
    if raw[-1] in {",", ";", ":", "-", "—"}:
        return float(incomplete_sec)
    words = extract_words(raw)
    if words and words[-1] in _INCOMPLETE_TAIL_WORDS:
        return float(incomplete_sec)
    trimmed = raw.rstrip("»\"')}] ")
    if trimmed and trimmed[-1] in {".", "?", "!", "…"}:
        return float(complete_sec)
    return float(incomplete_sec)


def extract_words(text: str) -> list[str]:
    return [w.lower().replace("ё", "е") for w in _WORD_RE.findall(text or "")]


def is_meaningful_utterance(text: str) -> bool:
    words = extract_words(text)
    if not words:
        return False
    if len(words) == 1 and len(words[0]) < 2:
        return False
    return True


def is_echo_of_spoken(
    heard_text: str,
    recent_spoken: list[str],
    *,
    threshold: float = 0.62,
) -> bool:
    """Return True if *heard_text* looks like acoustic speakerphone echo of bot's own TTS."""
    heard_words = extract_words(heard_text)
    if not heard_words:
        return True
    if not recent_spoken:
        return False
    spoken_vocab: set[str] = set()
    for phrase in recent_spoken:
        spoken_vocab.update(extract_words(phrase))
    if not spoken_vocab:
        return False
    if len(heard_words) == 1:
        return len(heard_words[0]) >= 4 and heard_words[0] in spoken_vocab
    hits = sum(1 for w in heard_words if w in spoken_vocab)
    return (hits / float(len(heard_words))) >= threshold


def check_voice_standby_command(
    text: str,
    currently_standby: bool,
) -> tuple[Optional[bool], Optional[str]]:
    """Check if *text* toggles voice standby mode.

    Returns ``(new_standby_state_or_None, immediate_canned_reply_or_None)``:
      - ``(True, "Хорошо...")`` -> enter standby and speak confirmation.
      - ``(True, "")``          -> already in standby and no wake word; ignore silently.
      - ``(False, None)``        -> wake word detected; exit standby and answer via LLM.
      - ``(None, None)``         -> normal active dialogue turn; answer via LLM.
    """
    clean = (text or "").strip()
    if not currently_standby:
        if _STANDBY_CMD_RE.search(clean):
            return (
                True,
                "Хорошо, перехожу в режим тишины. Позови меня по имени Гермес, когда понадоблюсь.",
            )
        return (None, None)
    if _WAKE_CMD_RE.search(clean):
        return (False, None)
    return (True, "")


def clean_spoken_reply(text: str, bot_name: str = "Hermes Agent") -> str:
    """Strip markdown, think tags, and self-name prefixes so TTS reads clean natural Russian."""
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
    """Split a reply so the first short sentence synthesizes in ~0.3s while the rest pipelines."""
    clean = re.sub(r"\s+", " ", (text or "")).strip()
    if not clean:
        return []
    parts = [p.strip() for p in _SENT_BOUNDARY_RE.split(clean) if p.strip()]
    if not parts:
        return [clean]

    first = parts[0]
    rest_parts = parts[1:]
    if len(first) > max_first_chars:
        # Try splitting an oversized opening sentence on a natural clause break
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
    # Group remaining sentences into <=220-char chunks so TeraTTS runs at optimal batch size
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
    bot_name: str = "Hermes Agent",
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
                prefix = buf[:m.end(1)].strip()
                if m.group(1) == "." and _ABBR_TAIL_RE.search(prefix):
                    continue
                if emitted == 0 and len(prefix) < 12 and ":" in prefix:
                    # Wait past short 'Hermes Agent:' prefix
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


_DOTENV_LOADED = False


def _ensure_hermes_core_ready() -> None:
    global _DOTENV_LOADED
    core_root = os.environ.get("HERMES_CORE_ROOT", "").strip()
    if core_root and core_root not in sys.path:
        sys.path.insert(0, core_root)
    if not _DOTENV_LOADED:
        _DOTENV_LOADED = True
        hh = os.environ.get("HERMES_HOME", "").strip()
        if hh:
            env_file = Path(hh) / ".env"
            if env_file.is_file():
                with contextlib.suppress(Exception):
                    from dotenv import load_dotenv
                    load_dotenv(env_file, override=False)


def _default_hermes_llm_caller(
    messages: list[dict[str, str]],
    *,
    provider: str = "",
    model: str = "",
    timeout: float = 15.0,
) -> tuple[str, str]:
    """Invoke Hermes' auxiliary LLM layer with fast direct-HTTPS route preference."""
    _ensure_hermes_core_ready()
    aux = importlib.import_module("agent.auxiliary_client")
    call_llm = aux.call_llm
    extract_text = aux.extract_content_or_reasoning

    prov = (provider or "").strip()
    mod = (model or "").strip()
    candidates: list[tuple[Optional[str], Optional[str], str]] = []
    if prov and prov.lower() != "auto":
        candidates.append((prov, mod or None, "none"))
    else:
        # Prefer direct HTTPS Codex OAuth (~1.5-2.1s warm, no CLI temp-dir overhead), then active main model
        candidates.append(("openai-codex", mod or "gpt-6.2-sol", "none"))
        candidates.append((None, mod or None, "low"))

    last_exc: Optional[Exception] = None
    for c_prov, c_mod, effort in candidates:
        try:
            kw: dict[str, Any] = {
                "messages": messages,
                "max_tokens": 220,
                "reasoning_config": {"effort": effort},
                "timeout": timeout,
            }
            if c_prov:
                kw["provider"] = c_prov
            if c_mod:
                kw["model"] = c_mod
            resp = call_llm(**kw)
            text = (extract_text(resp, max_reasoning_chars=260) or "").strip()
            if text:
                tag = f"{c_prov or 'main'}:{c_mod or 'default'}"
                return text, tag
        except Exception as exc:
            last_exc = exc
            continue
    if last_exc is not None:
        raise last_exc
    raise RuntimeError("LLM returned empty dialogue response")


def _stream_single_candidate(
    aux: Any,
    messages: list[dict[str, str]],
    *,
    c_prov: Optional[str],
    c_mod: Optional[str],
    effort: str,
    timeout: float,
    cancel_event: Optional[threading.Event],
) -> Iterator[tuple[str, str]]:
    """Open a real SSE token stream on *aux* and yield ``(text_delta, backend_tag)`` with instant cancellation."""
    req, _retry_kw, _cand_kw = aux._plan_aux_call(
        None,
        async_mode=False,
        provider=c_prov,
        model=c_mod,
        messages=messages,
        max_tokens=220,
        reasoning_config={"effort": effort},
        timeout=timeout,
    )
    tag = f"{c_prov or req.resolved_provider or 'main'}:{c_mod or req.final_model or 'default'}"
    item_q: queue.Queue[tuple[str, Any]] = queue.Queue()
    closers: list[Callable[[], Any]] = []

    def _close_streams() -> None:
        for fn in list(closers):
            with contextlib.suppress(Exception):
                fn()

    def _producer() -> None:
        try:
            client = req.client
            if isinstance(client, getattr(aux, "CodexAuxiliaryClient", ())):
                adapter = client.chat.completions
                resp_kwargs, eff_mod, _eff_to = adapter._build_responses_kwargs(req.kwargs)
                resp_kwargs.pop("_wire_aliases", None)
                issuer_kind = resp_kwargs.pop("_issuer_kind", None)
                issuer_model = str(resp_kwargs.get("model") or eff_mod)
                from agent.codex_runtime import _CodexResponseAssembler
                from agent.sdk_transform_bypass import bypass_sdk_request_transform

                stream_kwargs = bypass_sdk_request_transform({**resp_kwargs, "stream": True})
                ev_stream = adapter._client.responses.create(**stream_kwargs)
                if hasattr(ev_stream, "close"):
                    closers.append(ev_stream.close)
                if hasattr(ev_stream, "output"):
                    from agent.auxiliary_codex_response import _parse_codex_final_response
                    parts, _tc, _u, _fr = _parse_codex_final_response(
                        ev_stream, issuer_kind=issuer_kind, issuer_model=issuer_model
                    )
                    txt = "".join(parts or [])
                    if txt:
                        item_q.put(("delta", txt))
                else:
                    assembler = _CodexResponseAssembler(
                        model=issuer_model,
                        on_text_delta=lambda d: item_q.put(("delta", str(d))) if d else None,
                        on_reasoning_delta=None,
                        on_commentary_message=None,
                        on_first_delta=None,
                    )
                    for ev in ev_stream:
                        if cancel_event is not None and cancel_event.is_set():
                            break
                        if assembler.feed(ev):
                            break
            elif isinstance(client, getattr(aux, "AnthropicAuxiliaryClient", ())):
                adapter = client.chat.completions
                from agent.anthropic_adapter import build_anthropic_kwargs, sanitize_anthropic_kwargs

                akw = build_anthropic_kwargs(
                    model=req.kwargs.get("model", adapter._model),
                    messages=req.kwargs.get("messages", []),
                    tools=None,
                    max_tokens=req.kwargs.get("max_tokens") or 220,
                    reasoning_config=req.kwargs.get("_reasoning_config"),
                    is_oauth=adapter._is_oauth,
                    base_url=adapter._base_url,
                )
                if isinstance(req.kwargs.get("timeout"), (int, float)) and req.kwargs["timeout"] > 0:
                    akw["timeout"] = req.kwargs["timeout"]
                sanitize_anthropic_kwargs(akw)
                with adapter._client.messages.stream(**akw) as st:
                    if hasattr(st, "close"):
                        closers.append(st.close)
                    for text_piece in st.text_stream:
                        if cancel_event is not None and cancel_event.is_set():
                            break
                        if text_piece:
                            item_q.put(("delta", str(text_piece)))
            else:
                call_kw: dict[str, Any] = {
                    "messages": messages,
                    "max_tokens": 220,
                    "reasoning_config": {"effort": effort},
                    "timeout": timeout,
                    "stream": True,
                }
                if c_prov:
                    call_kw["provider"] = c_prov
                if c_mod:
                    call_kw["model"] = c_mod
                raw_stream = aux.call_llm(**call_kw)
                if hasattr(raw_stream, "close"):
                    closers.append(raw_stream.close)
                if hasattr(raw_stream, "choices"):
                    txt = (aux.extract_content_or_reasoning(raw_stream, max_reasoning_chars=260) or "").strip()
                    if txt:
                        item_q.put(("delta", txt))
                else:
                    for chunk in raw_stream:
                        if cancel_event is not None and cancel_event.is_set():
                            break
                        choices = getattr(chunk, "choices", None) or (chunk.get("choices") if isinstance(chunk, dict) else None) or []
                        if not choices:
                            continue
                        c0 = choices[0]
                        delta_obj = getattr(c0, "delta", None) if not isinstance(c0, dict) else c0.get("delta")
                        content = None
                        if delta_obj is not None:
                            content = getattr(delta_obj, "content", None) if not isinstance(delta_obj, dict) else delta_obj.get("content")
                        if content is None:
                            msg_obj = getattr(c0, "message", None) if not isinstance(c0, dict) else c0.get("message")
                            if msg_obj is not None:
                                content = getattr(msg_obj, "content", None) if not isinstance(msg_obj, dict) else msg_obj.get("content")
                        if isinstance(content, str) and content:
                            item_q.put(("delta", content))
        except Exception as exc:
            item_q.put(("err", exc))
        finally:
            _close_streams()
            item_q.put(("done", None))

    threading.Thread(target=_producer, name="telemost-llm-stream", daemon=True).start()
    try:
        while True:
            if cancel_event is not None and cancel_event.is_set():
                _close_streams()
                return
            try:
                kind, payload = item_q.get(timeout=0.04)
            except queue.Empty:
                continue
            if kind == "delta":
                if cancel_event is not None and cancel_event.is_set():
                    _close_streams()
                    return
                yield str(payload), tag
            elif kind == "err":
                if cancel_event is not None and cancel_event.is_set():
                    return
                raise payload
            elif kind == "done":
                return
    finally:
        _close_streams()


def _default_hermes_llm_stream_caller(
    messages: list[dict[str, str]],
    *,
    provider: str = "",
    model: str = "",
    timeout: float = 15.0,
    cancel_event: Optional[threading.Event] = None,
) -> Iterator[tuple[str, str]]:
    """Stream token deltas from Hermes auxiliary LLM with automatic non-streaming fallback."""
    _ensure_hermes_core_ready()
    aux = importlib.import_module("agent.auxiliary_client")

    prov = (provider or "").strip()
    mod = (model or "").strip()
    candidates: list[tuple[Optional[str], Optional[str], str]] = []
    if prov and prov.lower() != "auto":
        candidates.append((prov, mod or None, "none"))
    else:
        candidates.append(( "openai-codex", mod or "gpt-6.2-sol", "none"))
        candidates.append((None, mod or None, "low"))

    last_exc: Optional[Exception] = None
    for c_prov, c_mod, effort in candidates:
        if cancel_event is not None and cancel_event.is_set():
            return
        emitted_any = False
        try:
            for delta, tag in _stream_single_candidate(
                aux,
                messages,
                c_prov=c_prov,
                c_mod=c_mod,
                effort=effort,
                timeout=timeout,
                cancel_event=cancel_event,
            ):
                if cancel_event is not None and cancel_event.is_set():
                    return
                if delta:
                    emitted_any = True
                    yield delta, tag
            if emitted_any or (cancel_event is not None and cancel_event.is_set()):
                return
        except Exception as exc:
            last_exc = exc
            if emitted_any or (cancel_event is not None and cancel_event.is_set()):
                return
        # Fallback to synchronous non-streaming call for this candidate if stream opener failed
        if cancel_event is not None and cancel_event.is_set():
            return
        try:
            full_text, sync_tag = _default_hermes_llm_caller(
                messages,
                provider=c_prov or "",
                model=c_mod or "",
                timeout=timeout,
            )
            if cancel_event is not None and cancel_event.is_set():
                return
            if full_text:
                yield full_text, sync_tag
                return
        except Exception as exc:
            last_exc = exc
            continue

    if cancel_event is not None and cancel_event.is_set():
        return
    if last_exc is not None:
        raise last_exc
    raise RuntimeError("LLM returned empty dialogue response")


class DialogueResponder:
    """Stateful multi-turn conversational responder for live voice calls."""

    def __init__(
        self,
        *,
        bot_name: str = "Hermes Agent",
        system_prompt: str = "",
        provider: str = "auto",
        model: str = "",
        max_history: int = 24,
        llm_caller: Optional[Callable[..., tuple[str, str]]] = None,
        llm_stream_caller: Optional[Callable[..., Iterable[tuple[str, str]]]] = None,
    ) -> None:
        self.bot_name = bot_name.strip() or "Hermes Agent"
        self.system_prompt = (system_prompt or "").strip() or DEFAULT_DIALOGUE_PROMPT
        self.provider = (provider or "auto").strip()
        self.model = (model or "").strip()
        self.standby = False
        self.last_backend: Optional[str] = None
        self._history: collections.deque[dict[str, str]] = collections.deque(maxlen=max_history)
        self._lock = threading.Lock()
        self._has_custom_sync_caller = llm_caller is not None
        self._llm_caller = llm_caller or _default_hermes_llm_caller
        self._llm_stream_caller = llm_stream_caller or (
            None if self._has_custom_sync_caller else _default_hermes_llm_stream_caller
        )
        self._warmed_route: Optional[tuple[str, str]] = None
        self._screen_context_provider: Optional[Callable[[], list[str]]] = None

    def set_screen_context_provider(self, provider: Optional[Callable[[], list[str]]]) -> None:
        with self._lock:
            self._screen_context_provider = provider

    def _augment_system_prompt(self, base_prompt: str) -> str:
        provider = self._screen_context_provider
        if provider is None:
            return base_prompt
        try:
            lines = [ln.strip() for ln in (provider() or []) if isinstance(ln, str) and ln.strip()]
        except Exception:
            lines = []
        if not lines:
            return base_prompt
        digest = "\n".join(lines[-3:])
        return f"{base_prompt}\n\nТекущий шаринг экрана (метаданные без изображений):\n{digest}"

    def update_config(
        self,
        *,
        system_prompt: Optional[str] = None,
        provider: Optional[str] = None,
        model: Optional[str] = None,
        standby: Optional[bool] = None,
    ) -> None:
        with self._lock:
            if system_prompt is not None:
                self.system_prompt = system_prompt.strip() or DEFAULT_DIALOGUE_PROMPT
            if provider is not None:
                self.provider = provider.strip() or "auto"
            if model is not None:
                self.model = model.strip()
            if standby is not None:
                self.standby = bool(standby)

    def seed_from_segments(self, segments_path: Path) -> int:
        """Load prior call turns from segments.jsonl so hot-enabled dialogue keeps context."""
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
                    is_self = (
                        obj.get("trackId") == "tts-out"
                        or spk.lower() == self.bot_name.lower()
                    )
                    role = "assistant" if is_self else "user"
                    content = txt if is_self else f"{spk or 'Участник'}: {txt}"
                    self._history.append({"role": role, "content": content})
                    loaded += 1
        return loaded

    def record_assistant_utterance(self, text: str) -> None:
        clean = (text or "").strip()
        if not clean:
            return
        with self._lock:
            if self._history and self._history[-1]["role"] == "assistant" and self._history[-1]["content"] == clean:
                return
            self._history.append({"role": "assistant", "content": clean})

    def warmup(self) -> bool:
        """Warm up the LLM provider connection and cache the fastest working route."""
        try:
            msgs = [
                {"role": "system", "content": "Ответь одним словом: готов."},
                {"role": "user", "content": "Проверка"},
            ]
            _txt, tag = self._llm_caller(
                msgs, provider=self.provider, model=self.model, timeout=12.0
            )
            if ":" in tag:
                w_prov, w_mod = tag.split(":", 1)
                if w_prov != "main" and (not self.provider or self.provider == "auto"):
                    with self._lock:
                        self._warmed_route = (w_prov, "" if w_mod == "default" else w_mod)
            self.last_backend = tag
            return True
        except Exception:
            return False

    def reply_to_turns(self, turns: list[tuple[str, str]]) -> Optional[tuple[str, str]]:
        """Process one or more coalesced ``(speaker, text)`` turns and return ``(spoken_reply, backend_tag)``.

        Returns ``None`` when the utterance is ignored (empty/noise or bot is in voice standby).
        """
        valid = [(spk.strip() or "Участник", txt.strip()) for spk, txt in turns if is_meaningful_utterance(txt)]
        if not valid:
            return None

        combined_raw = " ".join(txt for _s, txt in valid)
        with self._lock:
            cur_standby = self.standby
        new_standby, canned = check_voice_standby_command(combined_raw, cur_standby)
        if new_standby is True:
            with self._lock:
                self.standby = True
            if canned:
                self.record_assistant_utterance(canned)
                return canned, "command:standby"
            return None
        if new_standby is False:
            with self._lock:
                self.standby = False

        user_msg = "\n".join(f"{spk}: {txt}" for spk, txt in valid)
        with self._lock:
            sys_prompt = self.system_prompt
            eff_prov = self.provider
            eff_mod = self.model
            if (not eff_prov or eff_prov == "auto") and self._warmed_route is not None:
                eff_prov, eff_mod = self._warmed_route
            history_snapshot = list(self._history)

        messages = [
            {"role": "system", "content": self._augment_system_prompt(sys_prompt)},
            *history_snapshot,
            {"role": "user", "content": user_msg},
        ]
        raw_reply, tag = self._llm_caller(
            messages, provider=eff_prov, model=eff_mod, timeout=16.0
        )
        spoken = clean_spoken_reply(raw_reply, bot_name=self.bot_name)
        if not spoken:
            return None
        with self._lock:
            self._history.append({"role": "user", "content": user_msg})
            self._history.append({"role": "assistant", "content": spoken})
            self.last_backend = tag
        return spoken, tag

    def commit_turn(
        self,
        turns: list[tuple[str, str]],
        spoken_sentences: list[str],
    ) -> None:
        """Record user turn and ONLY actually-spoken assistant sentences into history."""
        valid = [(spk.strip() or "Участник", txt.strip()) for spk, txt in turns if is_meaningful_utterance(txt)]
        if not valid:
            return
        user_msg = "\n".join(f"{spk}: {txt}" for spk, txt in valid)
        assistant_msg = " ".join(s.strip() for s in spoken_sentences if s and s.strip()).strip()
        with self._lock:
            self._history.append({"role": "user", "content": user_msg})
            if assistant_msg:
                self._history.append({"role": "assistant", "content": assistant_msg})

    def stream_reply_to_turns(
        self,
        turns: list[tuple[str, str]],
        *,
        cancel_event: Optional[threading.Event] = None,
        commit_history: bool = True,
    ) -> Iterator[tuple[str, str]]:
        """Stream completed ``(sentence, backend_tag)`` tuples as the LLM generates tokens.

        Falls back seamlessly to synchronous ``self._llm_caller`` when streaming is unavailable
        or a custom non-streaming caller was supplied, and halts immediately on ``cancel_event``.
        """
        if cancel_event is not None and cancel_event.is_set():
            return
        valid = [(spk.strip() or "Участник", txt.strip()) for spk, txt in turns if is_meaningful_utterance(txt)]
        if not valid:
            return

        combined_raw = " ".join(txt for _s, txt in valid)
        with self._lock:
            cur_standby = self.standby
        new_standby, canned = check_voice_standby_command(combined_raw, cur_standby)
        if new_standby is True:
            with self._lock:
                self.standby = True
            if canned and not (cancel_event is not None and cancel_event.is_set()):
                if commit_history:
                    self.record_assistant_utterance(canned)
                for chunk in split_spoken_sentences(canned):
                    if cancel_event is not None and cancel_event.is_set():
                        return
                    yield chunk, "command:standby"
            return
        if new_standby is False:
            with self._lock:
                self.standby = False

        user_msg = "\n".join(f"{spk}: {txt}" for spk, txt in valid)
        with self._lock:
            sys_prompt = self.system_prompt
            eff_prov = self.provider
            eff_mod = self.model
            if (not eff_prov or eff_prov == "auto") and self._warmed_route is not None:
                eff_prov, eff_mod = self._warmed_route
            history_snapshot = list(self._history)

        messages = [
            {"role": "system", "content": self._augment_system_prompt(sys_prompt)},
            *history_snapshot,
            {"role": "user", "content": user_msg},
        ]

        emitted_sentences: list[str] = []
        active_tag: list[str] = [self.last_backend or "stream:llm"]

        if self._llm_stream_caller is not None:
            try:
                def _delta_gen() -> Iterator[str]:
                    assert self._llm_stream_caller is not None
                    for delta, tag in self._llm_stream_caller(
                        messages,
                        provider=eff_prov,
                        model=eff_mod,
                        timeout=16.0,
                        cancel_event=cancel_event,
                    ):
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
                    if cancel_event is not None and cancel_event.is_set():
                        break
                    emitted_sentences.append(sent)
                    yield sent, active_tag[0]
            except Exception:
                if emitted_sentences or (cancel_event is not None and cancel_event.is_set()):
                    if commit_history and emitted_sentences and not (cancel_event is not None and cancel_event.is_set()):
                        with self._lock:
                            self._history.append({"role": "user", "content": user_msg})
                            self._history.append({"role": "assistant", "content": " ".join(emitted_sentences)})
                    return
                # Fall through to synchronous _llm_caller if streaming failed before first sentence

        if not emitted_sentences and not (cancel_event is not None and cancel_event.is_set()):
            raw_reply, tag = self._llm_caller(
                messages, provider=eff_prov, model=eff_mod, timeout=16.0
            )
            if cancel_event is not None and cancel_event.is_set():
                return
            active_tag[0] = tag
            with self._lock:
                self.last_backend = tag
            spoken = clean_spoken_reply(raw_reply, bot_name=self.bot_name)
            if spoken:
                for sent in split_spoken_sentences(spoken):
                    if cancel_event is not None and cancel_event.is_set():
                        break
                    emitted_sentences.append(sent)
                    yield sent, tag

        if commit_history and emitted_sentences and not (cancel_event is not None and cancel_event.is_set()):
            with self._lock:
                self._history.append({"role": "user", "content": user_msg})
                self._history.append({"role": "assistant", "content": " ".join(emitted_sentences)})
