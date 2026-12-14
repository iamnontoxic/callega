"""Russian TTS-only text normalizer (dates, times, %, currency, numbers, IT acronyms, stress).

IMPORTANT: Use strictly in the TTS synthesis branch so transcripts and LLM history keep
original formatting (numbers, dates, abbreviations).
"""

from __future__ import annotations

import re

_RU_UNITS_M = ("", "один", "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять")
_RU_UNITS_F = ("", "одна", "две", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять")
_RU_UNITS_N = ("", "одно", "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять")
_RU_TEENS = (
    "десять", "одиннадцать", "двенадцать", "тринадцать", "четырнадцать",
    "пятнадцать", "шестнадцать", "семнадцать", "восемнадцать", "девятнадцать",
)
_RU_TENS = (
    "", "", "двадцать", "тридцать", "сорок", "пятьдесят",
    "шестьдесят", "семьдесят", "восемьдесят", "девяносто",
)
_RU_HUNDREDS = (
    "", "сто", "двести", "триста", "четыреста", "пятьсот",
    "шестьсот", "семьсот", "восемьсот", "девятьсот",
)
_RU_ORD_DAY_N = (
    "", "первое", "второе", "третье", "четвёртое", "пятое", "шестое", "седьмое", "восьмое", "девятое",
    "десятое", "одиннадцатое", "двенадцатое", "тринадцатое", "четырнадцатое", "пятнадцатое",
    "шестнадцатое", "семнадцатое", "восемнадцатое", "девятнадцатое", "двадцатое",
    "двадцать первое", "двадцать второе", "двадцать третье", "двадцать четвёртое", "двадцать пятое",
    "двадцать шестое", "двадцать седьмое", "двадцать восьмое", "двадцать девятое",
    "тридцатое", "тридцать первое",
)
_RU_MONTHS_GEN = (
    "", "января", "февраля", "марта", "апреля", "мая", "июня",
    "июля", "августа", "сентября", "октября", "ноября", "декабря",
)
_RU_ORD_UNITS_GEN = (
    "", "первого", "второго", "третьего", "четвёртого", "пятого",
    "шестого", "седьмого", "восьмого", "девятого",
)
_RU_ORD_TEENS_GEN = (
    "десятого", "одиннадцатого", "двенадцатого", "тринадцатого", "четырнадцатого",
    "пятнадцатого", "шестнадцатого", "семнадцатого", "восемнадцатого", "девятнадцатого",
)
_RU_ORD_TENS_GEN = (
    "", "", "двадцатого", "тридцатого", "сорокового", "пятидесятого",
    "шестидесятого", "семидесятого", "восьмидесятого", "девяностого",
)

_RU_STRESS_VOWEL_RE = re.compile(r"([АаЕеЁёИиОоУуЫыЭэЮюЯя])\u0301")
_RU_DATE_RE = re.compile(r"(?<!\d)(0?[1-9]|[12]\d|3[01])\.(0?[1-9]|1[0-2])\.((?:19|20)\d{2})(?!\d)")
_RU_TIME_RE = re.compile(r"(?<!\d)([01]?\d|2[0-3]):([0-5]\d)(?!:\d|\d)")
_RU_CURR_PRE_RE = re.compile(r"([$€₽])\s*(\d{1,6}(?:[.,]\d{1,2})?)(?!\d)")
_RU_CURR_SUF_RE = re.compile(
    r"(?<!\d)(\d{1,6}(?:[.,]\d{1,2})?)\s*(₽|руб\.?|[$€])(?![A-Za-zА-Яа-яЁё\d])",
    re.IGNORECASE,
)
_RU_PERCENT_RE = re.compile(r"(?<!\d)(\d{1,6}(?:[.,]\d{1,2})?)\s*%")
_RU_VER_RE = re.compile(r"(?<![A-Za-zА-Яа-яЁё\d])[vV](\d{1,3})(?:\.(\d{1,3}))?(?![A-Za-zА-Яа-яЁё\d])")
_RU_DECIMAL_RE = re.compile(r"(?<!\d\.)(?<!\d)(\d{1,6})[.,](\d{1,2})(?!\.\d)(?!\d)")
_RU_INT_RE = re.compile(r"(?<!\d)(\d{1,6})(?!\d)")

_IT_ABBR_CI: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bCI/CD\b", re.IGNORECASE), "си-ай си-ди"),
    (re.compile(r"\bWebRTC\b", re.IGNORECASE), "веб-эр-ти-си"),
    (re.compile(r"\bHTTPS\b", re.IGNORECASE), "эйч-ти-ти-пи-эс"),
    (re.compile(r"\bHTTP\b", re.IGNORECASE), "эйч-ти-ти-пи"),
    (re.compile(r"\bJSON\b", re.IGNORECASE), "джейсон"),
    (re.compile(r"\bSTT\b", re.IGNORECASE), "эс-ти-ти"),
    (re.compile(r"\bTTS\b", re.IGNORECASE), "ти-ти-эс"),
    (re.compile(r"\bLLM\b", re.IGNORECASE), "эл-эл-эм"),
    (re.compile(r"\bAPI\b", re.IGNORECASE), "эй-пи-ай"),
    (re.compile(r"\bVAD\b", re.IGNORECASE), "вад"),
    (re.compile(r"\bQA\b", re.IGNORECASE), "кью-эй"),
    (re.compile(r"\bSFU\b", re.IGNORECASE), "эс-эф-ю"),
    (re.compile(r"\bURL\b", re.IGNORECASE), "ю-эр-эл"),
    (re.compile(r"\bCPU\b", re.IGNORECASE), "си-пи-ю"),
    (re.compile(r"\bGPU\b", re.IGNORECASE), "джи-пи-ю"),
    (re.compile(r"\bSDK\b", re.IGNORECASE), "эс-дэ-ка"),
    (re.compile(r"\bCLI\b", re.IGNORECASE), "си-эл-ай"),
    (re.compile(r"\bSQL\b", re.IGNORECASE), "эс-кью-эл"),
    (re.compile(r"\bMCP\b", re.IGNORECASE), "эм-си-пи"),
)
_IT_ABBR_CS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bMR\b"), "эм-эр"),
    (re.compile(r"\bPR\b"), "пи-ар"),
    (re.compile(r"\bCI\b"), "си-ай"),
    (re.compile(r"\bCD\b"), "си-ди"),
    (re.compile(r"\bUI\b"), "ю-ай"),
    (re.compile(r"\bUX\b"), "ю-икс"),
    (re.compile(r"\bAI\b"), "эй-ай"),
)


def _plural_ru(n: int, one: str, two: str, five: str) -> str:
    n_abs = abs(n) % 100
    if 11 <= n_abs <= 19:
        return five
    rem = n_abs % 10
    if rem == 1:
        return one
    if 2 <= rem <= 4:
        return two
    return five


def _triad_to_words_ru(n: int, gender: str = "m") -> list[str]:
    out: list[str] = []
    h = n // 100
    rem = n % 100
    if h:
        out.append(_RU_HUNDREDS[h])
    if 10 <= rem <= 19:
        out.append(_RU_TEENS[rem - 10])
    else:
        t = rem // 10
        u = rem % 10
        if t:
            out.append(_RU_TENS[t])
        if u:
            units = _RU_UNITS_F if gender == "f" else (_RU_UNITS_N if gender == "n" else _RU_UNITS_M)
            out.append(units[u])
    return out


def int_to_words_ru(n: int, gender: str = "m") -> str:
    """Convert an integer in ``0..999999`` to Russian spoken words."""
    if n < 0 or n > 999_999:
        return str(n)
    if n == 0:
        return "ноль"
    parts: list[str] = []
    thousands = n // 1000
    rem = n % 1000
    if thousands:
        parts.extend(_triad_to_words_ru(thousands, gender="f"))
        parts.append(_plural_ru(thousands, "тысяча", "тысячи", "тысяч"))
    if rem:
        parts.extend(_triad_to_words_ru(rem, gender=gender))
    return " ".join(parts)


def _decimal_to_words_ru(int_str: str, frac_str: str) -> str:
    iv = int(int_str)
    fv = int(frac_str)
    int_words = int_to_words_ru(iv, gender="f")
    whole_lbl = _plural_ru(iv, "целая", "целых", "целых")
    if len(frac_str) == 1:
        frac_words = int_to_words_ru(fv, gender="f")
        frac_lbl = _plural_ru(fv, "десятая", "десятых", "десятых")
    else:
        frac_words = int_to_words_ru(fv, gender="f")
        frac_lbl = _plural_ru(fv, "сотая", "сотых", "сотых")
    return f"{int_words} {whole_lbl} {frac_words} {frac_lbl}"


def _year_genitive_ru(year: int) -> str:
    if year == 2000:
        return "двухтысячного года"
    prefix: list[str] = []
    if 2000 < year < 2100:
        prefix.extend(["две", "тысячи"])
        rem = year - 2000
    elif 1900 <= year < 2000:
        prefix.extend(["тысяча", "девятьсот"])
        rem = year - 1900
    else:
        return f"{int_to_words_ru(year)} года"
    if rem == 0:
        return " ".join(prefix) + " года"
    if 10 <= rem <= 19:
        prefix.append(_RU_ORD_TEENS_GEN[rem - 10])
    elif rem % 10 == 0:
        prefix.append(_RU_ORD_TENS_GEN[rem // 10])
    else:
        if rem // 10:
            prefix.append(_RU_TENS[rem // 10])
        prefix.append(_RU_ORD_UNITS_GEN[rem % 10])
    return " ".join(prefix) + " года"


def _currency_forms(sym: str) -> tuple[str, str, str, str]:
    low = sym.strip().lower().rstrip(".")
    if low in {"₽", "руб"}:
        return ("рубль", "рубля", "рублей", "m")
    if low == "$":
        return ("доллар", "доллара", "долларов", "m")
    return ("евро", "евро", "евро", "n")


def normalize_for_tts_ru(text: str) -> str:
    """Normalize a Russian speech string ONLY for TTS synthesis (dates, times, %, ₽/$, 0..999999, IT acronyms, stress)."""
    s = str(text or "")
    if not s.strip():
        return ""
    s = _RU_STRESS_VOWEL_RE.sub(r"+\1", s).replace("\u0301", "")

    def _sub_date(m: re.Match[str]) -> str:
        d, mo, yr = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if 1 <= d <= 31 and 1 <= mo <= 12:
            return f"{_RU_ORD_DAY_N[d]} {_RU_MONTHS_GEN[mo]} {_year_genitive_ru(yr)}"
        return m.group(0)

    s = _RU_DATE_RE.sub(_sub_date, s)

    def _sub_time(m: re.Match[str]) -> str:
        hh, mm = int(m.group(1)), int(m.group(2))
        h_words = int_to_words_ru(hh, gender="m")
        if mm == 0:
            return f"{h_words} ноль ноль"
        if mm < 10:
            return f"{h_words} ноль {int_to_words_ru(mm, gender='m')}"
        return f"{h_words} {int_to_words_ru(mm, gender='m')}"

    s = _RU_TIME_RE.sub(_sub_time, s)

    def _fmt_currency(num_raw: str, sym: str) -> str:
        one, two, five, gen = _currency_forms(sym)
        if "." in num_raw or "," in num_raw:
            i_part, f_part = re.split(r"[.,]", num_raw, maxsplit=1)
            return f"{_decimal_to_words_ru(i_part, f_part)} {two}"
        val = int(num_raw)
        return f"{int_to_words_ru(val, gender=gen)} {_plural_ru(val, one, two, five)}"

    s = _RU_CURR_PRE_RE.sub(lambda m: _fmt_currency(m.group(2), m.group(1)), s)
    s = _RU_CURR_SUF_RE.sub(lambda m: _fmt_currency(m.group(1), m.group(2)), s)

    def _sub_pct(m: re.Match[str]) -> str:
        num_raw = m.group(1)
        if "." in num_raw or "," in num_raw:
            i_part, f_part = re.split(r"[.,]", num_raw, maxsplit=1)
            return f"{_decimal_to_words_ru(i_part, f_part)} процента"
        val = int(num_raw)
        return f"{int_to_words_ru(val, gender='m')} {_plural_ru(val, 'процент', 'процента', 'процентов')}"

    s = _RU_PERCENT_RE.sub(_sub_pct, s)

    def _sub_ver(m: re.Match[str]) -> str:
        maj = int_to_words_ru(int(m.group(1)), gender="m")
        if m.group(2) is not None:
            minor = int_to_words_ru(int(m.group(2)), gender="m")
            return f"вэ {maj} точка {minor}"
        return f"вэ {maj}"

    s = _RU_VER_RE.sub(_sub_ver, s)
    s = _RU_DECIMAL_RE.sub(lambda m: _decimal_to_words_ru(m.group(1), m.group(2)), s)
    s = _RU_INT_RE.sub(lambda m: int_to_words_ru(int(m.group(1)), gender="m"), s)

    for pat, repl in _IT_ABBR_CI:
        s = pat.sub(repl, s)
    for pat, repl in _IT_ABBR_CS:
        s = pat.sub(repl, s)

    return re.sub(r"\s+", " ", s).strip()
