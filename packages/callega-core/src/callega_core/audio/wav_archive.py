"""Per-participant crash-safe WAV archive and PCM/RIFF utilities."""

from __future__ import annotations

import re
import struct
import threading
from pathlib import Path
from typing import Any

_UNSAFE_FILENAME_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')


def sanitize_speaker_filename(speaker: str) -> str:
    """Convert a speaker display name into a safe Windows/POSIX filename stem."""
    cleaned = _UNSAFE_FILENAME_RE.sub("_", (speaker or "").strip())
    cleaned = re.sub(r"\s+", "_", cleaned).strip("._ ")
    return cleaned[:60] or "Unknown"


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
    """Maintains a separate crash-safe ``.wav`` recording file per participant throughout the call."""

    def __init__(self, participants_dir: Path, sample_rate: int = 16000) -> None:
        self.participants_dir = Path(participants_dir)
        self.sample_rate = sample_rate
        self._lock = threading.Lock()
        self._paths: dict[str, Path] = {}
        self._bytes_written: dict[str, int] = {}

    def append_utterance(self, speaker: str, pcm_bytes: bytes, *, pad_silence_ms: int = 250) -> Path:
        """Append *pcm_bytes* (plus a brief natural pause separator) to *speaker*'s dedicated WAV."""
        if not pcm_bytes:
            raise ValueError("pcm_bytes must not be empty")
        if len(pcm_bytes) % 2:
            pcm_bytes = pcm_bytes[:-1]
        safe = sanitize_speaker_filename(speaker)
        with self._lock:
            self.participants_dir.mkdir(parents=True, exist_ok=True)
            wav_path = self._paths.get(speaker)
            if wav_path is None:
                candidate = self.participants_dir / f"{safe}.wav"
                suffix = 2
                while candidate in self._paths.values():
                    candidate = self.participants_dir / f"{safe}_{suffix}.wav"
                    suffix += 1
                wav_path = candidate
                self._paths[speaker] = wav_path

            prior_bytes = self._bytes_written.get(speaker, 0)
            silence = b"\x00\x00" * int(self.sample_rate * pad_silence_ms / 1000) if prior_bytes > 0 else b""
            chunk = silence + pcm_bytes

            if prior_bytes == 0 or not wav_path.is_file():
                write_pcm_to_wav(wav_path, pcm_bytes, sample_rate=self.sample_rate)
                self._bytes_written[speaker] = len(pcm_bytes)
            else:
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
