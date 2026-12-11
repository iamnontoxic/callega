"""Per-participant WAV recording, GigaAM-v4 / Hermes STT transcription, and dialogue formatting."""

from __future__ import annotations

import http.client
import json
import os
import re
import struct
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import wave
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional

_UNSAFE_FILENAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')
_NOISE_TEXT_RE = re.compile(r'^[\s.,!?;:\-—…()\[\]]*$')


def sanitize_speaker_filename(speaker: str) -> str:
    """Convert a speaker display name into a safe Windows/POSIX filename stem."""
    cleaned = _UNSAFE_FILENAME_RE.sub("_", (speaker or "").strip())
    cleaned = re.sub(r"\s+", "_", cleaned).strip("._ ")
    return (cleaned[:60] or "Unknown")


def pcm_to_wav_bytes(pcm_bytes: bytes, sample_rate: int = 16000) -> bytes:
    """Pack raw s16le mono PCM bytes into an in-memory RIFF WAV buffer (zero disk I/O)."""
    if len(pcm_bytes) % 2:
        pcm_bytes = pcm_bytes[:-1]
    data_len = len(pcm_bytes)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + data_len,
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        sample_rate,
        sample_rate * 2,
        2,
        16,
        b"data",
        data_len,
    )
    return header + pcm_bytes


def write_pcm_to_wav(wav_path: Path, pcm_bytes: bytes, sample_rate: int = 16000) -> Path:
    """Write raw s16le mono PCM bytes into a complete RIFF WAV file."""
    wav_path.parent.mkdir(parents=True, exist_ok=True)
    wav_path.write_bytes(pcm_to_wav_bytes(pcm_bytes, sample_rate=sample_rate))
    return wav_path


class ParticipantAudioArchive:
    """Maintains a separate valid ``.wav`` recording file per participant throughout the call."""

    def __init__(self, participants_dir: Path, sample_rate: int = 16000) -> None:
        self.participants_dir = participants_dir
        self.sample_rate = sample_rate
        self._lock = threading.Lock()
        self._paths: dict[str, Path] = {}
        self._bytes_written: dict[str, int] = {}

    def append_utterance(self, speaker: str, pcm_bytes: bytes, *, pad_silence_ms: int = 250) -> Path:
        """Append *pcm_bytes* (plus a brief natural pause separator) to *speaker*'s dedicated WAV."""
        if not pcm_bytes:
            raise ValueError("pcm_bytes must not be empty")
        # Align to 2-byte s16le boundary
        if len(pcm_bytes) % 2:
            pcm_bytes = pcm_bytes[:-1]
        safe = sanitize_speaker_filename(speaker)
        with self._lock:
            self.participants_dir.mkdir(parents=True, exist_ok=True)
            wav_path = self._paths.get(speaker)
            if wav_path is None:
                candidate = self.participants_dir / f"{safe}.wav"
                # Disambiguate if two distinct names sanitize identically
                suffix = 2
                while candidate in self._paths.values():
                    candidate = self.participants_dir / f"{safe}_{suffix}.wav"
                    suffix += 1
                wav_path = candidate
                self._paths[speaker] = wav_path

            prior_bytes = self._bytes_written.get(speaker, 0)
            silence = b"\x00\x00" * int(self.sample_rate * pad_silence_ms / 1000) if prior_bytes > 0 else b""
            chunk = silence + pcm_bytes
            new_total = prior_bytes + len(chunk)

            if prior_bytes == 0 or not wav_path.is_file():
                write_pcm_to_wav(wav_path, pcm_bytes, sample_rate=self.sample_rate)
                self._bytes_written[speaker] = len(pcm_bytes)
            else:
                # Patch RIFF size (offset 4) and data chunk size (offset 40) after appending PCM
                with open(wav_path, "r+b") as fh:
                    fh.seek(0, 2)
                    fh.write(chunk)
                    file_size = fh.tell()
                    data_size = max(0, file_size - 44)
                    fh.seek(4)
                    fh.write(struct.pack("<I", file_size - 8))
                    fh.seek(40)
                    fh.write(struct.pack("<I", data_size))
                self._bytes_written[speaker] = data_size
            return wav_path

    def summary(self) -> dict[str, dict[str, Any]]:
        with self._lock:
            return {
                spk: {
                    "wav_path": str(path),
                    "audio_seconds": round(self._bytes_written.get(spk, 0) / (self.sample_rate * 2), 2),
                }
                for spk, path in self._paths.items()
            }


_HTTP_TLS = threading.local()


def _http_post_keepalive(
    url: str,
    body: bytes,
    headers: dict[str, str],
    timeout: float,
) -> tuple[int, bytes]:
    """Reuse per-thread HTTP(S) keep-alive connections for low-latency local STT & postprocessor calls."""
    parsed = urllib.parse.urlsplit(url)
    scheme = (parsed.scheme or "http").lower()
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if scheme == "https" else 80)
    path = (parsed.path or "/") + (f"?{parsed.query}" if parsed.query else "")
    pool: dict[tuple[str, str, int], http.client.HTTPConnection] = getattr(_HTTP_TLS, "pool", None) or {}
    _HTTP_TLS.pool = pool
    key = (scheme, host, port)
    req_headers = dict(headers)
    req_headers["Content-Length"] = str(len(body))
    req_headers.setdefault("Connection", "keep-alive")

    for attempt in range(2):
        conn = pool.get(key)
        try:
            if conn is None:
                conn_cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
                conn = conn_cls(host, port, timeout=timeout)
                pool[key] = conn
            else:
                conn.timeout = timeout
            conn.request("POST", path, body=body, headers=req_headers)
            resp = conn.getresponse()
            data = resp.read()
            status = resp.status
            if resp.will_close:
                try:
                    conn.close()
                except Exception:
                    pass
                pool.pop(key, None)
            if status >= 400:
                msg = data.decode("utf-8", errors="replace")[:400]
                raise urllib.error.HTTPError(url, status, f"HTTP {status}: {msg}", resp.headers, None)
            return status, data
        except urllib.error.HTTPError:
            raise
        except Exception:
            old = pool.pop(key, None)
            if old is not None:
                try:
                    old.close()
                except Exception:
                    pass
            if attempt == 1:
                raise
    raise RuntimeError(f"HTTP POST failed for {url}")


def _multipart_transcribe_wav_bytes(
    wav_bytes: bytes,
    filename: str,
    url: str,
    model: str = "gigaam-v4",
    language: str = "",
    timeout: float = 60.0,
) -> str:
    """POST in-memory *wav_bytes* to an OpenAI-compatible ``/v1/audio/transcriptions`` endpoint."""
    boundary = f"----HermesTelemost{uuid.uuid4().hex}"
    parts: list[bytes] = []

    def _add_field(name: str, value: str) -> None:
        parts.append(
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{name}"\r\n\r\n'
            f"{value}\r\n".encode("utf-8")
        )

    eff_model = model or "gigaam-v4"
    _add_field("model", eff_model)
    _add_field("response_format", "json")
    # GigaAM models in Wavo auto-detect RU/EN and return HTTP 400 if 'language' is passed
    if language and not eff_model.lower().startswith("gigaam"):
        _add_field("language", language)

    parts.append(
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
        f"Content-Type: audio/wav\r\n\r\n".encode("utf-8")
        + wav_bytes
        + b"\r\n"
    )
    parts.append(f"--{boundary}--\r\n".encode("utf-8"))
    body = b"".join(parts)

    _status, resp_bytes = _http_post_keepalive(
        url,
        body,
        headers={
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "Accept": "application/json, text/plain",
        },
        timeout=timeout,
    )
    raw = resp_bytes.decode("utf-8", errors="replace").strip()
    if raw.startswith("{"):
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict) and "text" in parsed:
                return str(parsed["text"] or "").strip()
        except ValueError:
            pass
    return raw


def _multipart_transcribe_http(
    wav_path: Path,
    url: str,
    model: str = "gigaam-v4",
    language: str = "",
    timeout: float = 60.0,
) -> str:
    """POST *wav_path* to an OpenAI-compatible ``/v1/audio/transcriptions`` endpoint via stdlib."""
    return _multipart_transcribe_wav_bytes(
        wav_path.read_bytes(),
        filename=wav_path.name,
        url=url,
        model=model,
        language=language,
        timeout=timeout,
    )


def _postprocess_text(
    raw_text: str,
    postprocess_url: str,
    lang: str = "ru",
    timeout: float = 4.0,
) -> str:
    """Polish raw ASR text (capitalization, punctuation, ITN) via local CPU postprocessor if online."""
    if not postprocess_url or not raw_text.strip():
        return raw_text
    enabled = os.environ.get("HERMES_STT_POSTPROCESS", "1").strip().lower() not in {"0", "false", "no", "off"}
    if not enabled:
        return raw_text
    try:
        payload = json.dumps({"text": raw_text, "lang": lang or "ru"}, ensure_ascii=False).encode("utf-8")
        status, resp_bytes = _http_post_keepalive(
            postprocess_url,
            payload,
            headers={"Content-Type": "application/json; charset=utf-8"},
            timeout=timeout,
        )
        if status == 200:
            data = json.loads(resp_bytes.decode("utf-8", errors="replace"))
            polished = data.get("text") if isinstance(data, dict) else None
            if isinstance(polished, str) and polished.strip():
                return polished.strip()
    except Exception:
        pass
    return raw_text


def _speech_tools_cli_transcribe(wav_path: Path, timeout: float = 120.0) -> Optional[str]:
    """Fallback to local HermesSpeechTools gigaam_stt.py bridge when configured on Windows/POSIX."""
    roots: list[Path] = []
    local_app = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app:
        roots.append(Path(local_app) / "HermesSpeechTools")
    roots.append(Path.home() / ".local" / "share" / "HermesSpeechTools")
    for root in roots:
        script = root / "gigaam_stt.py"
        for py_rel in (Path("venv") / "Scripts" / "python.exe", Path("venv") / "bin" / "python"):
            py_exe = root / py_rel
            if py_exe.is_file() and script.is_file():
                with tempfile.TemporaryDirectory(prefix="tm-cli-stt-") as td:
                    out_txt = Path(td) / "out.txt"
                    subprocess.run(
                        [str(py_exe), str(script), str(wav_path), str(out_txt)],
                        check=True,
                        timeout=timeout,
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.PIPE,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    )
                    if out_txt.is_file():
                        return out_txt.read_text(encoding="utf-8", errors="replace").strip()
    return None


class SttTranscriber:
    """Speech-to-text adapter: local OpenAI-compatible STT (GigaAM-v4 + postprocessor) -> CLI fallback."""

    def __init__(
        self,
        *,
        stt_url: str = "http://127.0.0.1:8765/v1/audio/transcriptions",
        stt_model: str = "gigaam-v4",
        language: str = "ru",
        postprocess_url: Optional[str] = None,
        custom_fn: Optional[Callable[[Path], str]] = None,
    ) -> None:
        self.stt_url = (stt_url or "").strip()
        self.stt_model = (stt_model or "gigaam-v4").strip()
        self.language = (language or "").strip()
        if postprocess_url is None:
            self.postprocess_url = os.environ.get(
                "HERMES_STT_POSTPROCESS_URL", "http://127.0.0.1:8767/postprocess"
            ).strip()
        else:
            self.postprocess_url = postprocess_url.strip()
        self._custom_fn = custom_fn
        self.last_backend = "uninitialized"

    def transcribe_pcm(self, pcm_bytes: bytes, *, sample_rate: int = 16000, tmp_dir: Optional[Path] = None) -> str:
        if not pcm_bytes or len(pcm_bytes) < int(sample_rate * 2 * 0.2):
            return ""
        if self._custom_fn is None and self.stt_url:
            try:
                wav_bytes = pcm_to_wav_bytes(pcm_bytes, sample_rate=sample_rate)
                text = _multipart_transcribe_wav_bytes(
                    wav_bytes,
                    filename="utterance.wav",
                    url=self.stt_url,
                    model=self.stt_model,
                    language=self.language,
                )
                if text and (not self.language or self.language.lower().startswith("ru")):
                    text = _postprocess_text(text, self.postprocess_url, lang="ru")
                self.last_backend = f"http:{self.stt_model}"
                return self._clean(text)
            except Exception:
                pass
        with tempfile.TemporaryDirectory(prefix="tm-utt-", dir=str(tmp_dir) if tmp_dir else None) as td:
            wav_path = write_pcm_to_wav(Path(td) / "utterance.wav", pcm_bytes, sample_rate=sample_rate)
            return self.transcribe_wav(wav_path)

    def transcribe_wav(self, wav_path: Path) -> str:
        if self._custom_fn is not None:
            self.last_backend = "custom"
            return self._clean(self._custom_fn(wav_path))

        errors: list[str] = []
        if self.stt_url:
            try:
                text = _multipart_transcribe_http(
                    wav_path, url=self.stt_url, model=self.stt_model, language=self.language
                )
                if text and (not self.language or self.language.lower().startswith("ru")):
                    text = _postprocess_text(text, self.postprocess_url, lang="ru")
                self.last_backend = f"http:{self.stt_model}"
                return self._clean(text)
            except Exception as exc:
                errors.append(f"local_http({exc})")

        try:
            cli_text = _speech_tools_cli_transcribe(wav_path)
            if cli_text is not None:
                self.last_backend = "cli:gigaam_stt"
                return self._clean(cli_text)
        except Exception as exc:
            errors.append(f"speech_tools_cli({exc})")

        raise RuntimeError("STT failed across all backends: " + "; ".join(errors))

    @staticmethod
    def _clean(text: str) -> str:
        s = re.sub(r"\s+", " ", (text or "")).strip()
        if not s or _NOISE_TEXT_RE.match(s):
            return ""
        return s


_TERATTS_VOICES = (
    "ru_m5", "ru_f1", "ru_f2", "ru_m1",
    "eng_f3", "eng_f4_whisper", "eng_f5", "eng_m2_whisper", "eng_m3", "eng_m4",
)
_SILERO_VOICES = ("aidar", "eugene", "xenia", "baya", "kseniya")
_DEFAULT_TERATTS_URL = "http://127.0.0.1:8774/tts"
_DEFAULT_SILERO_URL = "http://127.0.0.1:8771/tts"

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
    # 1. Combining acute accent U+0301 -> RUAccent/TeraTTS '+vowel' notation
    s = _RU_STRESS_VOWEL_RE.sub(r"+\1", s).replace("\u0301", "")

    # 2. Dates DD.MM.YYYY (e.g. 11.12.2026)
    def _sub_date(m: re.Match[str]) -> str:
        d, mo, yr = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if 1 <= d <= 31 and 1 <= mo <= 12:
            return f"{_RU_ORD_DAY_N[d]} {_RU_MONTHS_GEN[mo]} {_year_genitive_ru(yr)}"
        return m.group(0)

    s = _RU_DATE_RE.sub(_sub_date, s)

    # 3. Clock times HH:MM (e.g. 11:45, 09:05, 14:00)
    def _sub_time(m: re.Match[str]) -> str:
        hh, mm = int(m.group(1)), int(m.group(2))
        h_words = int_to_words_ru(hh, gender="m")
        if mm == 0:
            return f"{h_words} ноль ноль"
        if mm < 10:
            return f"{h_words} ноль {int_to_words_ru(mm, gender='m')}"
        return f"{h_words} {int_to_words_ru(mm, gender='m')}"

    s = _RU_TIME_RE.sub(_sub_time, s)

    # 4. Currencies ($100, 500 ₽, 250 руб., 50 €)
    def _fmt_currency(num_raw: str, sym: str) -> str:
        one, two, five, gen = _currency_forms(sym)
        if "." in num_raw or "," in num_raw:
            i_part, f_part = re.split(r"[.,]", num_raw, maxsplit=1)
            return f"{_decimal_to_words_ru(i_part, f_part)} {two}"
        val = int(num_raw)
        return f"{int_to_words_ru(val, gender=gen)} {_plural_ru(val, one, two, five)}"

    s = _RU_CURR_PRE_RE.sub(lambda m: _fmt_currency(m.group(2), m.group(1)), s)
    s = _RU_CURR_SUF_RE.sub(lambda m: _fmt_currency(m.group(1), m.group(2)), s)

    # 5. Percentages (95%, 12,5%)
    def _sub_pct(m: re.Match[str]) -> str:
        num_raw = m.group(1)
        if "." in num_raw or "," in num_raw:
            i_part, f_part = re.split(r"[.,]", num_raw, maxsplit=1)
            return f"{_decimal_to_words_ru(i_part, f_part)} процента"
        val = int(num_raw)
        return f"{int_to_words_ru(val, gender='m')} {_plural_ru(val, 'процент', 'процента', 'процентов')}"

    s = _RU_PERCENT_RE.sub(_sub_pct, s)

    # 6. Version tokens (v2, v4, v2.1)
    def _sub_ver(m: re.Match[str]) -> str:
        maj = int_to_words_ru(int(m.group(1)), gender="m")
        if m.group(2) is not None:
            minor = int_to_words_ru(int(m.group(2)), gender="m")
            return f"вэ {maj} точка {minor}"
        return f"вэ {maj}"

    s = _RU_VER_RE.sub(_sub_ver, s)

    # 7. Remaining decimals & integers 0..999999
    s = _RU_DECIMAL_RE.sub(lambda m: _decimal_to_words_ru(m.group(1), m.group(2)), s)
    s = _RU_INT_RE.sub(lambda m: int_to_words_ru(int(m.group(1)), gender="m"), s)

    # 8. Common IT abbreviations
    for pat, repl in _IT_ABBR_CI:
        s = pat.sub(repl, s)
    for pat, repl in _IT_ABBR_CS:
        s = pat.sub(repl, s)

    return re.sub(r"\s+", " ", s).strip()


def probe_stt_services(
    stt_url: str = "http://127.0.0.1:8765/v1/audio/transcriptions",
    postprocess_url: str = "http://127.0.0.1:8767/postprocess",
    timeout: float = 3.0,
) -> dict[str, bool]:
    """Warm and probe local GigaAM STT (:8765) and punctuation postprocessor (:8767)."""
    stt_ok = False
    pp_ok = False
    eff_stt = (stt_url or "").strip()
    if eff_stt:
        models_url = eff_stt.rsplit("/audio/transcriptions", 1)[0] + "/models" if "/audio/" in eff_stt else eff_stt
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(models_url, timeout=timeout) as resp:
                stt_ok = (200 <= getattr(resp, "status", 200) < 300)
        except Exception:
            stt_ok = False
    eff_pp = (postprocess_url or "").strip()
    if eff_pp:
        try:
            payload = json.dumps({"text": "проверка связи", "lang": "ru"}, ensure_ascii=False).encode("utf-8")
            st_code, _ = _http_post_keepalive(
                eff_pp,
                payload,
                {"Content-Type": "application/json; charset=utf-8"},
                timeout=timeout,
            )
            pp_ok = (st_code == 200)
        except Exception:
            pp_ok = False
    return {"stt": stt_ok, "postprocess": pp_ok}


def warmup_tts(tts_url: str = _DEFAULT_TERATTS_URL, timeout: float = 35.0) -> bool:
    """Pre-warm the local TeraTTS v2 worker so first synthesis runs at ~0.6s warm speed."""
    eff_url = (tts_url or "").strip()
    if not eff_url or ":8771" in eff_url or "silero" in eff_url.lower():
        return False
    warmup_url = eff_url[:-4] + "/warmup" if eff_url.endswith("/tts") else eff_url.rstrip("/") + "/warmup"
    try:
        status, _raw = _http_post_keepalive(
            warmup_url,
            b"{}",
            {"Content-Type": "application/json"},
            timeout=timeout,
        )
        return status == 200
    except Exception:
        return False


def synthesize_speech_wav(
    text: str,
    *,
    tts_url: str = _DEFAULT_TERATTS_URL,
    voice: str = "ru_m5",
    timeout: float = 35.0,
    normalize_ru: bool = True,
) -> tuple[bytes, str]:
    """Synthesize Russian/multilingual speech into audio bytes (24 kHz PCM16 WAV or fallback).

    Tries local TeraTTS v2 (:8774/tts -> 24 kHz PCM16 WAV with native RUAccent, default voice
    ``ru_m5``) first, then falls back to local Silero (:8771/tts) and Hermes' built-in TTS tool.
    Normalizes a copy of Russian text via ``normalize_for_tts_ru`` without altering caller text.
    Returns ``(audio_bytes, backend_tag)`` matching ``teratts:<voice>``, ``silero:<voice>``, or ``hermes:tts``.
    """
    clean_text = re.sub(r"\s+", " ", (text or "")).strip()
    if not clean_text:
        raise ValueError("TTS text is empty")

    errors: list[str] = []
    raw_voice = (voice or "ru_m5").strip().lower()
    eff_url = (tts_url or "").strip()
    tts_text = (
        (normalize_for_tts_ru(clean_text) or clean_text)
        if (normalize_ru and not raw_voice.startswith("eng_"))
        else clean_text
    )

    def _try_teratts(url: str, spk: str) -> Optional[tuple[bytes, str]]:
        eff_spk = spk if spk in _TERATTS_VOICES else "ru_m5"
        spk_text = clean_text if eff_spk.startswith("eng_") else tts_text
        payload = json.dumps(
            {
                "text": spk_text,
                "speaker": eff_spk,
                "sample_rate": 24000,
                "russian_stress": True,
            },
            ensure_ascii=False,
        ).encode("utf-8")
        _status, raw = _http_post_keepalive(
            url,
            payload,
            {"Content-Type": "application/json; charset=utf-8"},
            timeout=timeout,
        )
        if len(raw) > 44 and raw[:4] == b"RIFF":
            return raw, f"teratts:{eff_spk}"
        errors.append(f"teratts_invalid_wav({len(raw)}B)")
        return None

    def _try_silero(url: str, spk: str) -> Optional[tuple[bytes, str]]:
        eff_spk = spk if spk in _SILERO_VOICES else "aidar"
        payload = json.dumps(
            {
                "text": tts_text,
                "speaker": eff_spk,
                "sample_rate": 24000,
                "put_accent": True,
                "put_yo": True,
                "put_stress_homographs": True,
                "put_yo_homographs": True,
            },
            ensure_ascii=False,
        ).encode("utf-8")
        _status, raw = _http_post_keepalive(
            url,
            payload,
            {"Content-Type": "application/json"},
            timeout=min(timeout, 15.0),
        )
        if len(raw) > 44 and raw[:4] == b"RIFF":
            return raw, f"silero:{eff_spk}"
        errors.append(f"silero_invalid_wav({len(raw)}B)")
        return None

    if eff_url:
        explicit_silero = (
            ":8771" in eff_url
            or "silero" in eff_url.lower()
            or (raw_voice in _SILERO_VOICES and ":8774" not in eff_url and "teratts" not in eff_url.lower())
        )
        if explicit_silero:
            try:
                hit = _try_silero(eff_url, raw_voice)
                if hit is not None:
                    return hit
            except Exception as exc:
                errors.append(f"silero_http({exc})")
        elif raw_voice in _SILERO_VOICES and ":8774" in eff_url:
            # Caller explicitly asked for a Silero voice while default TeraTTS URL is configured
            try:
                hit = _try_silero(_DEFAULT_SILERO_URL, raw_voice)
                if hit is not None:
                    return hit
            except Exception as exc:
                errors.append(f"silero_http({exc})")
            try:
                hit = _try_teratts(eff_url, "ru_m5")
                if hit is not None:
                    return hit
            except Exception as exc:
                errors.append(f"teratts_http({exc})")
        else:
            try:
                hit = _try_teratts(eff_url, raw_voice)
                if hit is not None:
                    return hit
            except Exception as exc:
                errors.append(f"teratts_http({exc})")
            if ":8774" in eff_url or "teratts" in eff_url.lower():
                try:
                    hit = _try_silero(_DEFAULT_SILERO_URL, raw_voice)
                    if hit is not None:
                        return hit
                except Exception as exc:
                    errors.append(f"silero_fallback({exc})")

    try:
        from tools.tts_tool import text_to_speech_tool
        res_raw = text_to_speech_tool(text=clean_text)
        res = json.loads(res_raw) if isinstance(res_raw, str) else (res_raw or {})
        file_path = res.get("file_path") or ""
        if not file_path and isinstance(res.get("media"), str):
            m_str = res["media"].strip()
            if m_str.startswith("MEDIA:"):
                file_path = m_str[len("MEDIA:"):].strip()
        if file_path and Path(file_path).is_file():
            audio_bytes = Path(file_path).read_bytes()
            if audio_bytes:
                return audio_bytes, "hermes:tts"
        errors.append(f"hermes_tts_empty({res})")
    except Exception as exc:
        errors.append(f"hermes_tts({exc})")

    raise RuntimeError("TTS synthesis failed across all backends: " + "; ".join(errors))


@dataclass
class UtteranceSegment:
    seq: int
    speaker: str
    text: str
    start_ms: int
    end_ms: int
    track_id: str = ""
    participant_wav: str = ""

    @property
    def duration_s(self) -> float:
        return round(max(0.1, (self.end_ms - self.start_ms) / 1000.0), 2)

    def to_dict(self) -> dict[str, Any]:
        ts = time.strftime("%H:%M:%S", time.localtime(self.start_ms / 1000.0))
        return {
            "seq": self.seq,
            "ts": ts,
            "startMs": self.start_ms,
            "endMs": self.end_ms,
            "durationSec": self.duration_s,
            "speaker": self.speaker,
            "trackId": self.track_id,
            "text": self.text,
            "participantWav": self.participant_wav,
        }


@dataclass
class DialogueTurn:
    speaker: str
    start_ms: int
    end_ms: int
    texts: list[str] = field(default_factory=list)

    @property
    def timestamp(self) -> str:
        return time.strftime("%H:%M:%S", time.localtime(self.start_ms / 1000.0))

    @property
    def text(self) -> str:
        merged = " ".join(t.strip() for t in self.texts if t.strip())
        return re.sub(r"\s+", " ", merged).strip()

    def format_line(self) -> str:
        return f"[{self.timestamp}] {self.speaker}: {self.text}"


def build_dialogue_turns(segments: list[UtteranceSegment], *, merge_gap_ms: int = 4000) -> list[DialogueTurn]:
    """Sort multi-speaker segments chronologically by ``start_ms`` and coalesce adjacent
    micro-phrases from the same speaker (when nobody else spoke in between and gap <= *merge_gap_ms*)."""
    ordered = sorted((s for s in segments if s.text.strip()), key=lambda s: (s.start_ms, s.seq))
    turns: list[DialogueTurn] = []
    for seg in ordered:
        if (
            turns
            and turns[-1].speaker == seg.speaker
            and (seg.start_ms - turns[-1].end_ms) <= merge_gap_ms
        ):
            turns[-1].texts.append(seg.text)
            turns[-1].end_ms = max(turns[-1].end_ms, seg.end_ms)
        else:
            turns.append(
                DialogueTurn(
                    speaker=seg.speaker,
                    start_ms=seg.start_ms,
                    end_ms=seg.end_ms,
                    texts=[seg.text],
                )
            )
    return turns


class DialogueTranscriptStore:
    """Thread-safe persistent store writing ``segments.jsonl``, ``transcript.txt``, and ``transcript.md``."""

    def __init__(self, out_dir: Path, *, meeting_id: str, url: str) -> None:
        self.out_dir = out_dir
        self.meeting_id = meeting_id
        self.url = url
        self.segments_path = out_dir / "segments.jsonl"
        self.transcript_path = out_dir / "transcript.txt"
        self.markdown_path = out_dir / "transcript.md"
        self._lock = threading.Lock()
        self._segments: list[UtteranceSegment] = []
        out_dir.mkdir(parents=True, exist_ok=True)

    def add_segment(self, segment: UtteranceSegment, archive_summary: Optional[dict[str, Any]] = None) -> int:
        if not segment.text.strip():
            return self.turn_count()
        with self._lock:
            self._segments.append(segment)
            with self.segments_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(segment.to_dict(), ensure_ascii=False) + "\n")
            turns = self._rewrite_outputs_locked(archive_summary or {})
            return len(turns)

    def turn_count(self) -> int:
        with self._lock:
            return len(build_dialogue_turns(self._segments))

    def segment_count(self) -> int:
        with self._lock:
            return len(self._segments)

    def _rewrite_outputs_locked(self, archive_summary: dict[str, Any]) -> list[DialogueTurn]:
        turns = build_dialogue_turns(self._segments)
        dialogue_text = "\n".join(t.format_line() for t in turns) + ("\n" if turns else "")
        self.transcript_path.write_text(dialogue_text, encoding="utf-8")

        # Compute per-speaker stats
        stats: dict[str, dict[str, Any]] = {}
        for seg in self._segments:
            entry = stats.setdefault(seg.speaker, {"turns": 0, "seconds": 0.0})
            entry["seconds"] += seg.duration_s
        for t in turns:
            stats.setdefault(t.speaker, {"turns": 0, "seconds": 0.0})["turns"] += 1

        started_str = (
            time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(turns[0].start_ms / 1000.0))
            if turns else time.strftime("%Y-%m-%d %H:%M:%S")
        )
        md_lines = [
            "# Транскрибация встречи — Яндекс Телемост",
            "",
            f"- **Встреча:** `{self.meeting_id}` ({self.url})",
            f"- **Начало записи:** {started_str}",
            f"- **Участников с речью:** {len(stats)}",
        ]
        if stats:
            md_lines.append("")
            md_lines.append("## Участники и аудиодорожки")
            for spk, st in stats.items():
                wav_info = (archive_summary.get(spk) or {}).get("wav_path", "")
                wav_note = f" — `{Path(wav_info).name}`" if wav_info else ""
                md_lines.append(
                    f"- **{spk}**: {st['turns']} реплик, ~{round(st['seconds'], 1)} сек речи{wav_note}"
                )
        md_lines.extend(["", "---", "", "## Диалог", ""])
        for t in turns:
            md_lines.append(f"**[{t.timestamp}] {t.speaker}:** {t.text}")
            md_lines.append("")
        self.markdown_path.write_text("\n".join(md_lines), encoding="utf-8")
        return turns
