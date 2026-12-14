"""Speech-to-text client: GigaAM-v4 (strictly without language field), Whisper, stt-postprocess (:8767)."""

from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
import urllib.request
import uuid
from pathlib import Path
from typing import Callable, Optional

from ._http import http_post_keepalive
from .wav_archive import pcm_to_wav_bytes, write_pcm_to_wav

DEFAULT_STT_URL = "http://127.0.0.1:8765/v1/audio/transcriptions"
DEFAULT_POSTPROCESS_URL = "http://127.0.0.1:8767/postprocess"

_NOISE_TEXT_RE = re.compile(r'^[\s.,!?;:\-—…()\[\]]*$')
_CYRILLIC_RE = re.compile(r'[А-Яа-яЁё]')


def build_stt_multipart_body(
    wav_bytes: bytes,
    *,
    filename: str = "utterance.wav",
    model: str = "gigaam-v4",
    language: str = "",
    boundary: Optional[str] = None,
) -> tuple[bytes, str]:
    """Build OpenAI-compatible ``multipart/form-data`` payload for ``/v1/audio/transcriptions``.

    CRITICAL INVARIANT: Wavo GigaAM-v4 endpoints reject requests containing a ``language``
    form field (HTTP 400). Whenever ``model`` starts with ``gigaam``, ``language`` is omitted.
    """
    eff_boundary = boundary or f"----CallegaStt{uuid.uuid4().hex}"
    parts: list[bytes] = []

    def _add_field(name: str, value: str) -> None:
        parts.append(
            f"--{eff_boundary}\r\n"
            f'Content-Disposition: form-data; name="{name}"\r\n\r\n'
            f"{value}\r\n".encode("utf-8")
        )

    eff_model = (model or "gigaam-v4").strip()
    _add_field("model", eff_model)
    _add_field("response_format", "json")
    if language and not eff_model.lower().startswith("gigaam"):
        _add_field("language", language.strip())

    parts.append(
        f"--{eff_boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
        f"Content-Type: audio/wav\r\n\r\n".encode("utf-8")
        + wav_bytes
        + b"\r\n"
    )
    parts.append(f"--{eff_boundary}--\r\n".encode("utf-8"))
    return b"".join(parts), eff_boundary


def multipart_transcribe_wav_bytes(
    wav_bytes: bytes,
    filename: str,
    url: str,
    model: str = "gigaam-v4",
    language: str = "",
    timeout: float = 60.0,
    api_key: str = "",
) -> str:
    """POST in-memory *wav_bytes* to an OpenAI-compatible ``/v1/audio/transcriptions`` endpoint."""
    body, boundary = build_stt_multipart_body(
        wav_bytes,
        filename=filename,
        model=model,
        language=language,
    )
    headers = {
        "Content-Type": f"multipart/form-data; boundary={boundary}",
        "Accept": "application/json, text/plain",
    }
    if api_key and api_key.strip():
        headers["Authorization"] = f"Bearer {api_key.strip()}"

    _status, resp_bytes = http_post_keepalive(url, body, headers=headers, timeout=timeout)
    raw = resp_bytes.decode("utf-8", errors="replace").strip()
    if raw.startswith("{"):
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict) and "text" in parsed:
                return str(parsed["text"] or "").strip()
        except ValueError:
            pass
    return raw


def multipart_transcribe_http(
    wav_path: Path,
    url: str,
    model: str = "gigaam-v4",
    language: str = "",
    timeout: float = 60.0,
    api_key: str = "",
) -> str:
    return multipart_transcribe_wav_bytes(
        wav_path.read_bytes(),
        filename=wav_path.name,
        url=url,
        model=model,
        language=language,
        timeout=timeout,
        api_key=api_key,
    )


def postprocess_text(
    raw_text: str,
    postprocess_url: str,
    lang: str = "ru",
    timeout: float = 4.0,
) -> str:
    """Polish raw ASR text (capitalization, punctuation, ITN) via local CPU postprocessor (:8767)."""
    if not postprocess_url or not raw_text.strip():
        return raw_text
    env_flag = os.environ.get("CALLEGA_STT_POSTPROCESS", os.environ.get("HERMES_STT_POSTPROCESS", "1"))
    if env_flag.strip().lower() in {"0", "false", "no", "off"}:
        return raw_text
    try:
        payload = json.dumps({"text": raw_text, "lang": lang or "ru"}, ensure_ascii=False).encode("utf-8")
        status, resp_bytes = http_post_keepalive(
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
    """Optional fallback to local HermesSpeechTools gigaam_stt.py bridge when present."""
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
                with tempfile.TemporaryDirectory(prefix="callega-cli-stt-") as td:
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


def probe_stt_services(
    stt_url: str = DEFAULT_STT_URL,
    postprocess_url: str = DEFAULT_POSTPROCESS_URL,
    timeout: float = 3.0,
) -> dict[str, bool]:
    """Probe local/manual STT endpoint and punctuation postprocessor (:8767)."""
    stt_ok = False
    pp_ok = False
    eff_stt = (stt_url or "").strip()
    if eff_stt:
        models_url = eff_stt.rsplit("/audio/transcriptions", 1)[0] + "/models" if "/audio/" in eff_stt else eff_stt
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(models_url, timeout=timeout) as resp:
                stt_ok = 200 <= getattr(resp, "status", 200) < 300
        except Exception:
            stt_ok = False
    eff_pp = (postprocess_url or "").strip()
    if eff_pp:
        try:
            payload = json.dumps({"text": "проверка связи", "lang": "ru"}, ensure_ascii=False).encode("utf-8")
            st_code, _ = http_post_keepalive(
                eff_pp,
                payload,
                {"Content-Type": "application/json; charset=utf-8"},
                timeout=timeout,
            )
            pp_ok = st_code == 200
        except Exception:
            pp_ok = False
    return {"stt": stt_ok, "postprocess": pp_ok}


class SttTranscriber:
    """Unified STT client supporting local GigaAM-v4, Whisper, manual/remote endpoints, and :8767 postprocess."""

    def __init__(
        self,
        *,
        stt_url: str = DEFAULT_STT_URL,
        stt_model: str = "gigaam-v4",
        language: str = "ru",
        postprocess_url: Optional[str] = None,
        api_key: str = "",
        fallback_url: str = "",
        fallback_model: str = "whisper-1",
        custom_fn: Optional[Callable[[Path], str]] = None,
    ) -> None:
        self.stt_url = (stt_url or "").strip()
        self.stt_model = (stt_model or "gigaam-v4").strip()
        self.language = (language or "").strip()
        if postprocess_url is None:
            self.postprocess_url = os.environ.get(
                "CALLEGA_STT_POSTPROCESS_URL",
                os.environ.get("HERMES_STT_POSTPROCESS_URL", DEFAULT_POSTPROCESS_URL),
            ).strip()
        else:
            self.postprocess_url = postprocess_url.strip()
        self.api_key = (api_key or "").strip()
        self.fallback_url = (fallback_url or "").strip()
        self.fallback_model = (fallback_model or "whisper-1").strip()
        self._custom_fn = custom_fn
        self.last_backend = "uninitialized"
        self.consecutive_errors = 0

    def _should_postprocess_ru(self, text: str) -> bool:
        if not text:
            return False
        if not self.language or self.language.lower().startswith("ru"):
            return True
        return bool(_CYRILLIC_RE.search(text))

    def transcribe_pcm(self, pcm_bytes: bytes, *, sample_rate: int = 16000, tmp_dir: Optional[Path] = None) -> str:
        if not pcm_bytes or len(pcm_bytes) < int(sample_rate * 2 * 0.2):
            return ""
        if self._custom_fn is None and self.stt_url:
            try:
                wav_bytes = pcm_to_wav_bytes(pcm_bytes, sample_rate=sample_rate)
                text = multipart_transcribe_wav_bytes(
                    wav_bytes,
                    filename="utterance.wav",
                    url=self.stt_url,
                    model=self.stt_model,
                    language=self.language,
                    api_key=self.api_key,
                )
                if self._should_postprocess_ru(text):
                    text = postprocess_text(text, self.postprocess_url, lang="ru")
                self.last_backend = f"http:{self.stt_model}"
                self.consecutive_errors = 0
                return self._clean(text)
            except Exception:
                pass
        with tempfile.TemporaryDirectory(prefix="callega-utt-", dir=str(tmp_dir) if tmp_dir else None) as td:
            wav_path = write_pcm_to_wav(Path(td) / "utterance.wav", pcm_bytes, sample_rate=sample_rate)
            return self.transcribe_wav(wav_path)

    def transcribe_wav(self, wav_path: Path) -> str:
        if self._custom_fn is not None:
            self.last_backend = "custom"
            self.consecutive_errors = 0
            return self._clean(self._custom_fn(wav_path))

        errors: list[str] = []
        endpoints: list[tuple[str, str]] = []
        if self.stt_url:
            endpoints.append((self.stt_url, self.stt_model))
        if self.fallback_url and self.fallback_url != self.stt_url:
            endpoints.append((self.fallback_url, self.fallback_model))

        for ep_url, ep_model in endpoints:
            try:
                text = multipart_transcribe_http(
                    wav_path,
                    url=ep_url,
                    model=ep_model,
                    language=self.language,
                    # The primary provider's credential must never follow a fallback.
                    api_key=self.api_key if ep_url == self.stt_url else "",
                )
                if self._should_postprocess_ru(text):
                    text = postprocess_text(text, self.postprocess_url, lang="ru")
                self.last_backend = f"http:{ep_model}"
                self.consecutive_errors = 0
                return self._clean(text)
            except Exception as exc:
                # Provider error bodies may echo credentials into worker events.
                errors.append(f"http({ep_model}:{type(exc).__name__})")

        try:
            cli_text = _speech_tools_cli_transcribe(wav_path)
            if cli_text is not None:
                self.last_backend = "cli:gigaam_stt"
                self.consecutive_errors = 0
                return self._clean(cli_text)
        except Exception as exc:
            errors.append(f"speech_tools_cli({exc})")

        self.consecutive_errors += 1
        raise RuntimeError("STT failed across all backends: " + "; ".join(errors))

    @staticmethod
    def _clean(text: str) -> str:
        s = re.sub(r"\s+", " ", (text or "")).strip()
        if not s or _NOISE_TEXT_RE.match(s):
            return ""
        return s
