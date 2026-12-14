"""TTS synthesis client: TeraTTS v2 (:8774 + /warmup), Silero (:8771), and Qwen3-TTS (:8766).

Applies ``normalize_for_tts_ru`` strictly inside the TTS synthesis branch without mutating
the caller's transcript text.
"""

from __future__ import annotations

import json
import re
import urllib.request
from typing import Optional

from ..dialogue.tts_normalize import normalize_for_tts_ru
from ._http import http_post_keepalive

DEFAULT_TERATTS_URL = "http://127.0.0.1:8774/tts"
DEFAULT_SILERO_URL = "http://127.0.0.1:8771/tts"
DEFAULT_QWEN3_TTS_URL = "http://127.0.0.1:8766/tts"

TERATTS_VOICES: tuple[str, ...] = (
    "ru_m5", "ru_f1", "ru_f2", "ru_m1",
    "eng_f3", "eng_f4_whisper", "eng_f5", "eng_m2_whisper", "eng_m3", "eng_m4",
)
SILERO_VOICES: tuple[str, ...] = ("aidar", "eugene", "xenia", "baya", "kseniya")
QWEN3_VOICES: tuple[str, ...] = ("qwen_ru", "qwen_en", "serena", "ryan", "vivian", "chelsie")


def warmup_tts(tts_url: str = DEFAULT_TERATTS_URL, timeout: float = 35.0) -> bool:
    """Pre-warm TeraTTS v2 (:8774/warmup) or Qwen3-TTS (:8766/warmup) for fast first synthesis."""
    eff_url = (tts_url or "").strip()
    if not eff_url or ":8771" in eff_url or "silero" in eff_url.lower():
        return False
    if eff_url.endswith("/tts"):
        warmup_url = eff_url[:-4] + "/warmup"
    elif eff_url.endswith("/v1/audio/speech"):
        warmup_url = eff_url[:-len("/v1/audio/speech")] + "/warmup"
    else:
        warmup_url = eff_url.rstrip("/") + "/warmup"
    try:
        status, _raw = http_post_keepalive(
            warmup_url,
            b"{}",
            {"Content-Type": "application/json"},
            timeout=timeout,
        )
        return status == 200
    except Exception:
        return False


def probe_tts_services(
    *,
    teratts_url: str = DEFAULT_TERATTS_URL,
    silero_url: str = DEFAULT_SILERO_URL,
    qwen3_url: str = DEFAULT_QWEN3_TTS_URL,
    timeout: float = 2.5,
) -> dict[str, bool]:
    """Check health endpoints of local TeraTTS v2, Silero, and Qwen3-TTS services."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    out: dict[str, bool] = {}
    for name, url in (("teratts", teratts_url), ("silero", silero_url), ("qwen3", qwen3_url)):
        eff = (url or "").strip()
        if not eff:
            out[name] = False
            continue
        health_url = eff[:-4] + "/health" if eff.endswith("/tts") else eff.rstrip("/") + "/health"
        try:
            with opener.open(health_url, timeout=timeout) as resp:
                out[name] = 200 <= getattr(resp, "status", 200) < 300
        except Exception:
            out[name] = False
    return out


def synthesize_speech_wav(
    text: str,
    *,
    tts_url: str = DEFAULT_TERATTS_URL,
    voice: str = "ru_m5",
    timeout: float = 35.0,
    normalize_ru: bool = True,
    silero_fallback_url: str = DEFAULT_SILERO_URL,
    qwen3_fallback_url: str = DEFAULT_QWEN3_TTS_URL,
) -> tuple[bytes, str]:
    """Synthesize speech into 24 kHz PCM16 WAV bytes via TeraTTS v2 (:8774), Silero (:8771), or Qwen3-TTS (:8766).

    Normalizes a copy of Russian text via ``normalize_for_tts_ru`` strictly inside the TTS branch.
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
        eff_spk = spk if spk in TERATTS_VOICES else "ru_m5"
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
        _status, raw = http_post_keepalive(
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
        eff_spk = spk if spk in SILERO_VOICES else "aidar"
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
        _status, raw = http_post_keepalive(
            url,
            payload,
            {"Content-Type": "application/json; charset=utf-8"},
            timeout=min(timeout, 15.0),
        )
        if len(raw) > 44 and raw[:4] == b"RIFF":
            return raw, f"silero:{eff_spk}"
        errors.append(f"silero_invalid_wav({len(raw)}B)")
        return None

    def _try_qwen3(url: str, spk: str) -> Optional[tuple[bytes, str]]:
        eff_spk = spk if spk in QWEN3_VOICES else "serena"
        payload = json.dumps(
            {
                "text": tts_text,
                "input": tts_text,
                "voice": eff_spk,
                "speaker": eff_spk,
                "sample_rate": 24000,
                "response_format": "wav",
            },
            ensure_ascii=False,
        ).encode("utf-8")
        _status, raw = http_post_keepalive(
            url,
            payload,
            {"Content-Type": "application/json; charset=utf-8"},
            timeout=timeout,
        )
        if len(raw) > 44 and raw[:4] == b"RIFF":
            return raw, f"qwen3:{eff_spk}"
        errors.append(f"qwen3_invalid_wav({len(raw)}B)")
        return None

    if eff_url:
        low_url = eff_url.lower()
        explicit_qwen3 = ":8766" in eff_url or "qwen" in low_url or raw_voice in QWEN3_VOICES
        explicit_silero = (
            ":8771" in eff_url
            or "silero" in low_url
            or (raw_voice in SILERO_VOICES and ":8774" not in eff_url and "teratts" not in low_url and not explicit_qwen3)
        )
        if explicit_qwen3:
            q_url = eff_url if (":8766" in eff_url or "qwen" in low_url) else qwen3_fallback_url
            try:
                hit = _try_qwen3(q_url, raw_voice)
                if hit is not None:
                    return hit
            except Exception as exc:
                errors.append(f"qwen3_http({exc})")
        elif explicit_silero:
            try:
                hit = _try_silero(eff_url, raw_voice)
                if hit is not None:
                    return hit
            except Exception as exc:
                errors.append(f"silero_http({exc})")
        elif raw_voice in SILERO_VOICES and ":8774" in eff_url:
            if silero_fallback_url:
                try:
                    hit = _try_silero(silero_fallback_url, raw_voice)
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
            if (":8774" in eff_url or "teratts" in low_url) and silero_fallback_url:
                try:
                    hit = _try_silero(silero_fallback_url, raw_voice)
                    if hit is not None:
                        return hit
                except Exception as exc:
                    errors.append(f"silero_fallback({exc})")

    raise RuntimeError("TTS synthesis failed across all backends: " + "; ".join(errors))


class TtsClient:
    """Stateful TTS client wrapper around TeraTTS v2, Silero, and Qwen3-TTS."""

    def __init__(
        self,
        *,
        tts_url: str = DEFAULT_TERATTS_URL,
        voice: str = "ru_m5",
        normalize_ru: bool = True,
        timeout: float = 35.0,
    ) -> None:
        self.tts_url = (tts_url or DEFAULT_TERATTS_URL).strip()
        self.voice = (voice or "ru_m5").strip()
        self.normalize_ru = normalize_ru
        self.timeout = timeout
        self.last_backend: str = "uninitialized"

    def warmup(self) -> bool:
        return warmup_tts(self.tts_url, timeout=self.timeout)

    def synthesize(self, text: str, *, voice: Optional[str] = None) -> tuple[bytes, str]:
        wav_bytes, backend = synthesize_speech_wav(
            text,
            tts_url=self.tts_url,
            voice=voice or self.voice,
            timeout=self.timeout,
            normalize_ru=self.normalize_ru,
        )
        self.last_backend = backend
        return wav_bytes, backend
