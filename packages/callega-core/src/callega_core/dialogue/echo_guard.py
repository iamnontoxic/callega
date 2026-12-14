"""Acoustic echo guard, Voice Mode v1 backchannel/fragment classifier, positional wake-word matcher, and standby detector."""

from __future__ import annotations

import dataclasses
import hashlib
import re
import unicodedata
from typing import Iterable, Literal, Optional

from ..models import BackchannelPolicy, EotMode, RoomBotEntry, VoiceReason

_WORD_RE = re.compile(r"[0-9A-Za-zА-Яа-яЁё]+")
_STANDBY_CMD_RE = re.compile(
    r"\b(?:помолчи|замолчи|режим\s+тишины|не\s+отвечай(?:\s+пока)?|пауза\s+диалога|standby|mute\s+yourself)\b",
    re.IGNORECASE,
)
_WAKE_CMD_RE = re.compile(
    r"\b(?:коллега|каллега|callega|гермес|эрмес|хермес|hermes|включи\s+диалог|продолжай\s+диалог|вернись\s+в\s+диалог|wake\s+up)\b",
    re.IGNORECASE,
)
_FAREWELL_RE = re.compile(
    r"(?:^|\b)(?:спасибо\s*,?\s*(?:пока|вс[её]|хватит|достаточно)|до\s+свидания|пока\s*,?\s*вс[её]|вс[её]\s*,?\s*спасибо|благодарю\s*,?\s*вс[её]|goodbye|bye\s+for\s+now)(?:$|\b)",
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

# VOICE_MODE_BENCHMARK.md §5.3 — LEX_bc (RU/EN backchannel lexicon)
LEX_BC_WORDS: frozenset[str] = frozenset({
    "да", "ага", "угу", "угум", "агась", "мм", "ммм", "м", "ну", "ладно",
    "ок", "окей", "окэй", "okay", "ok", "понятно", "ясно", "так", "точно",
    "верно", "правильно", "конечно", "естественно", "разумеется", "хорошо",
    "отлично", "понял", "поняла", "супер", "круто", "угумс", "yeah", "yep",
    "uh", "uhhuh", "mhm", "right", "sure", "gotcha",
})
LEX_BC_PHRASES: frozenset[str] = frozenset({
    "ну да", "да да", "так так", "ага да", "угу понятно", "ну понятно",
    "ну ок", "ну окей", "ну ладно", "да понятно", "да ясно", "все понятно",
    "да точно", "да верно", "да конечно", "да хорошо", "окей понятно",
    "ладно ок", "ага понятно", "понял спасибо", "поняла спасибо",
})

# Short affirmative/negative answers that count as real TURN when bot just asked a question
ANSWER_EXPECTED_WORDS: frozenset[str] = frozenset({
    "да", "нет", "ладно", "ок", "окей", "okay", "ok", "давай", "давайте",
    "согласен", "согласна", "конечно", "верно", "точно", "хорошо",
    "отлично", "пожалуй", "можно", "неа", "yes", "no",
})

INTERJECTIONS_RU: frozenset[str] = frozenset({
    "ну", "ээ", "эээ", "э", "мм", "ммм", "м", "ага", "угу", "ой",
    "ай", "ох", "ах", "вот", "типа", "короче", "блин", "эм", "хм",
    "ладно", "да", "нет", "так", "ок",
})

# VOICE_MODE_BENCHMARK.md §8.2 — words before wake that indicate 3rd-person mention, not address
PRECEDING_3RD_PERSON_WORDS: frozenset[str] = frozenset({
    "мои", "мой", "моя", "мое", "моего", "моим", "моих",
    "всех", "все", "всем", "всеми",
    "с", "со", "у", "о", "об", "обо", "для", "без", "к", "ко", "по",
    "про", "от", "из", "при", "над", "под", "перед", "через",
    "наши", "наш", "наша", "наше", "наших",
    "ваши", "ваш", "ваша", "ваше", "ваших",
    "эти", "этот", "эта", "это", "этих", "этим",
    "других", "другой", "другие", "другим", "другими",
    "один", "одна", "нашего", "своим", "своих",
})

WAKE_GREETING_PREFIXES: frozenset[str] = frozenset({
    "эй", "слушай", "слушайте", "привет", "алло", "извини", "подскажи", "скажи",
    "пожалуйста", "hey", "hi", "hello", "ok", "окей", "ну",
})

WAKE_ACTION_NEIGHBORS: frozenset[str] = frozenset({
    "пожалуйста", "скажи", "подскажи", "проверь", "напомни", "помоги",
    "ответь", "объясни", "сделай", "запиши", "подключись", "слушай",
    "расскажи", "покажи", "посчитай", "посмотри", "уточни", "добавь",
    "please", "tell", "check", "remind", "help",
})

TurnKind = Literal["backchannel", "fragment", "noise", "turn"]


@dataclasses.dataclass(frozen=True)
class TurnClassification:
    kind: TurnKind
    reason: Optional[VoiceReason]
    n_eff: int
    is_complete: bool


def normalize_phrase(text: str) -> str:
    """NFKC + casefold + ё->е + alphanumeric token join."""
    s = unicodedata.normalize("NFKC", text or "").casefold().replace("ё", "е")
    return " ".join(_WORD_RE.findall(s))


def extract_words(text: str) -> list[str]:
    s = unicodedata.normalize("NFKC", text or "").lower().replace("ё", "е")
    return _WORD_RE.findall(s)


def count_effective_words(text: str) -> int:
    """N_eff = |{ w : len(w) >= 3 and w not in INTERJECTIONS_RU }|."""
    words = extract_words(text)
    return sum(1 for w in words if len(w) >= 3 and w not in INTERJECTIONS_RU)


def is_meaningful_utterance(text: str) -> bool:
    words = extract_words(text)
    if not words:
        return False
    if len(words) == 1 and len(words[0]) < 2:
        return False
    return True


def is_farewell_utterance(text: str) -> bool:
    return bool(_FAREWELL_RE.search((text or "").strip()))


def _edit_distance(a: str, b: str) -> int:
    if a == b:
        return 0
    if not a:
        return len(b)
    if not b:
        return len(a)
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        curr = [i]
        for j, cb in enumerate(b, 1):
            cost = 0 if ca == cb else 1
            curr.append(min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost))
        prev = curr
    return prev[-1]


def match_wake_phrase_positional(
    text: str,
    wake_phrases: Iterable[str],
    *,
    roster_words: Iterable[str] = (),
    fuzzy: bool = True,
) -> Optional[str]:
    """Positional wake-word matcher (VOICE_MODE_BENCHMARK.md §8.2).

    Prevents false triggers on 3rd-person mentions like 'мои коллеги согласны' or
    'вчера с гермесом делал' while accepting natural addressing at turn start/end
    or next to request verbs ('пожалуйста', 'скажи', 'проверь', 'напомни').
    Fuzzy ASR tolerance is NEVER applied to words belonging to other roster participants.
    """
    words = extract_words(text)
    if not words:
        return None
    blocked_roster = {w for rw in roster_words for w in extract_words(rw)}

    def _word_matches(cand: str, target: str) -> bool:
        if cand == target:
            return True
        if not fuzzy or len(cand) < 4 or cand in blocked_roster:
            return False
        stem = target[:-1] if len(target) >= 6 else target
        max_dist = 2 if len(target) >= 6 else (1 if len(target) >= 4 else 0)
        if len(stem) >= 5 and cand.startswith(stem) and abs(len(cand) - len(target)) <= 2:
            return True
        trimmed = cand[: len(target)] if len(cand) > len(target) + 1 else cand
        return abs(len(trimmed) - len(target)) <= max_dist and _edit_distance(trimmed, target) <= max_dist

    for raw_phrase in wake_phrases:
        p_words = extract_words(raw_phrase)
        if not p_words:
            continue
        if blocked_roster and all(w in blocked_roster for w in p_words):
            continue
        plen = len(p_words)
        if plen > len(words):
            continue
        for idx in range(len(words) - plen + 1):
            span = words[idx : idx + plen]
            if blocked_roster and all(w in blocked_roster for w in span):
                continue
            matched = all(_word_matches(span[k], p_words[k]) for k in range(plen))
            if not matched:
                continue
            prev_word = words[idx - 1] if idx > 0 else None
            next_word = words[idx + plen] if (idx + plen) < len(words) else None
            if prev_word in PRECEDING_3RD_PERSON_WORDS:
                continue
            at_start = idx == 0 or (idx == 1 and prev_word in WAKE_GREETING_PREFIXES)
            at_end = (idx + plen) == len(words)
            has_action_neighbor = (
                (prev_word in WAKE_ACTION_NEIGHBORS) or (next_word in WAKE_ACTION_NEIGHBORS)
            )
            if at_start or at_end or has_action_neighbor:
                return raw_phrase
    return None


def detect_addressed_peer_bot(
    text: str,
    peer_bots: Iterable[RoomBotEntry],
    *,
    self_session_id: str = "",
) -> Optional[RoomBotEntry]:
    """Return a peer bot from room roster if *text* explicitly addresses it by wake phrase or display name."""
    for bot in peer_bots:
        if self_session_id and bot.session_id == self_session_id:
            continue
        candidates: list[str] = []
        if bot.wake_phrases:
            candidates.extend(bot.wake_phrases)
        if bot.display_name:
            candidates.append(bot.display_name)
        if bot.aliases:
            candidates.extend(bot.aliases)
        if candidates and match_wake_phrase_positional(text, candidates, fuzzy=True) is not None:
            return bot
    return None


def classify_turn_text(
    text: str,
    *,
    duration_s: Optional[float] = None,
    backchannel_policy: BackchannelPolicy = "balanced",
    in_dialogue: bool = False,
    wake_hit: bool = False,
    answer_expected: bool = False,
    eot_mode: EotMode = "semantic",
) -> TurnClassification:
    """Classify an utterance into BACKCHANNEL / FRAGMENT / NOISE / TURN (VOICE_MODE_BENCHMARK.md §5.3)."""
    raw = (text or "").strip()
    words = extract_words(raw)
    if not words:
        return TurnClassification(kind="noise", reason="incomplete_turn", n_eff=0, is_complete=False)

    norm = " ".join(words)
    n_eff = count_effective_words(raw)
    has_question = "?" in raw
    ends_ellipsis = raw.endswith("...") or raw.endswith("…")
    ends_cutoff = raw[-1] in {",", ";", ":", "-", "—"} or ends_ellipsis
    last_incomplete_word = words[-1] in _INCOMPLETE_TAIL_WORDS

    # Explicit wake phrase overrides backchannel/fragment filtering (e.g. 'Гермес?')
    if wake_hit:
        return TurnClassification(kind="turn", reason=None, n_eff=max(n_eff, 1), is_complete=True)

    # If bot just asked a direct question, short answer from the same speaker is a real TURN
    if answer_expected and in_dialogue and not ends_cutoff:
        if all(w in ANSWER_EXPECTED_WORDS or w in LEX_BC_WORDS for w in words) and len(words) <= 4:
            return TurnClassification(kind="turn", reason=None, n_eff=max(n_eff, 1), is_complete=True)

    # 1. Explicit cut-off punctuation ('да ла...', 'ну я ду-')
    if ends_cutoff:
        return TurnClassification(kind="fragment", reason="incomplete_turn", n_eff=n_eff, is_complete=False)

    # 2. Backchannel filter ('да', 'угу', 'ага', 'ладно', 'понятно', 'ок', ...) BEFORE trailing-conjunction check
    if backchannel_policy != "off" and not has_question:
        max_words = 4 if backchannel_policy == "strong" else 3
        max_dur = 1.6 if backchannel_policy == "strong" else 1.2
        dur_ok = (duration_s is None) or (duration_s <= max_dur)
        all_bc = all(w in LEX_BC_WORDS for w in words) or (norm in LEX_BC_PHRASES)
        if dur_ok and len(words) <= max_words and all_bc:
            return TurnClassification(kind="backchannel", reason="backchannel", n_eff=n_eff, is_complete=True)

    # 3. Trailing conjunction/preposition or clipped non-backchannel fragment
    if last_incomplete_word and not has_question:
        return TurnClassification(kind="fragment", reason="incomplete_turn", n_eff=n_eff, is_complete=False)
    if len(words) <= 2 and not has_question and not any(raw.endswith(p) for p in (".", "!", "?")) and n_eff == 0:
        return TurnClassification(kind="fragment", reason="incomplete_turn", n_eff=0, is_complete=False)

    # 3. Pure noise / fillers (N_eff == 0 without question)
    if n_eff == 0 and not has_question:
        return TurnClassification(kind="noise", reason="incomplete_turn", n_eff=0, is_complete=False)

    # 4. Short fragments without clear completion (VOICE_MODE_BENCHMARK.md §5.3: N_eff < N_min && p_c < theta)
    trimmed = raw.rstrip("»\"')}] ")
    has_terminal_punct = bool(trimmed) and trimmed[-1] in {".", "?", "!"}
    if eot_mode == "semantic" and not has_question:
        if n_eff < 2 and not (in_dialogue and has_terminal_punct and n_eff >= 1):
            return TurnClassification(kind="fragment", reason="incomplete_turn", n_eff=n_eff, is_complete=False)
        if not in_dialogue and n_eff == 2 and not has_terminal_punct:
            # Two full content words (e.g. 'Расскажи подробно') are complete; short clipped stems are fragments
            content_words = [w for w in words if len(w) >= 3 and w not in INTERJECTIONS_RU]
            if any(len(w) <= 3 for w in content_words) or len(norm) < 12:
                return TurnClassification(kind="fragment", reason="incomplete_turn", n_eff=n_eff, is_complete=False)

    return TurnClassification(kind="turn", reason=None, n_eff=n_eff, is_complete=True)


def compute_coalesce_delay(
    text: str,
    *,
    complete_sec: float = 0.52,
    incomplete_sec: float = 1.25,
) -> float:
    """Return smart post-utterance EOT coalescing wait (seconds) based on syntax completeness."""
    raw = (text or "").strip()
    if not raw:
        return float(incomplete_sec)
    if raw.endswith("...") or raw.endswith("…") or raw[-1] in {",", ";", ":", "-", "—"}:
        return float(incomplete_sec)
    words = extract_words(raw)
    if words and words[-1] in _INCOMPLETE_TAIL_WORDS:
        return float(incomplete_sec)
    trimmed = raw.rstrip("»\"')}] ")
    if trimmed and trimmed[-1] in {".", "?", "!"}:
        return float(complete_sec)
    return float(incomplete_sec)


def compute_echo_signatures(text: str) -> list[str]:
    """Compute opaque non-reversible token/bigram hashes for RoomEchoHint (zero plaintext leakage)."""
    words = [w for w in extract_words(text) if len(w) >= 3]
    if not words:
        return []
    sigs: list[str] = []
    seen: set[str] = set()
    for w in words[:24]:
        h = hashlib.sha256(w.encode("utf-8")).hexdigest()[:12]
        if h not in seen:
            seen.add(h)
            sigs.append(h)
    for i in range(min(len(words) - 1, 16)):
        bg = f"{words[i]}:{words[i + 1]}"
        h = hashlib.sha256(bg.encode("utf-8")).hexdigest()[:12]
        if h not in seen:
            seen.add(h)
            sigs.append(h)
    return sigs


def matches_echo_signatures(
    heard_text: str,
    active_signatures: set[str],
    *,
    threshold: float = 0.55,
) -> bool:
    """Check if *heard_text* matches cross-bot RoomEchoHint token hashes."""
    if not active_signatures:
        return False
    words = [w for w in extract_words(heard_text) if len(w) >= 3]
    if not words:
        return False
    word_hashes = [hashlib.sha256(w.encode("utf-8")).hexdigest()[:12] for w in words]
    if len(word_hashes) == 1:
        return len(words[0]) >= 4 and word_hashes[0] in active_signatures
    hits = sum(1 for h in word_hashes if h in active_signatures)
    return (hits / float(len(word_hashes))) >= threshold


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
    *,
    bot_name: str = "Callega",
) -> tuple[Optional[bool], Optional[str]]:
    """Check if *text* toggles voice standby mode."""
    clean = (text or "").strip()
    if not currently_standby:
        if _STANDBY_CMD_RE.search(clean):
            return (
                True,
                f"Хорошо, перехожу в режим тишины. Позовите {bot_name}, когда понадоблюсь.",
            )
        return (None, None)
    name_pat = re.compile(rf"\b{re.escape(bot_name.strip())}\b", re.IGNORECASE) if bot_name.strip() else None
    if _WAKE_CMD_RE.search(clean) or (name_pat is not None and name_pat.search(clean)):
        return (False, None)
    return (True, "")
