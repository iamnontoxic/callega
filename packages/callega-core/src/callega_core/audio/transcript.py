"""Thread-safe persistent meeting transcript store (segments.jsonl, transcript.txt, transcript.md)."""

from __future__ import annotations

import contextlib
import json
import re
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

from ..models import Utterance


@dataclass
class UtteranceSegment:
    seq: int
    speaker: str
    text: str
    start_ms: int
    end_ms: int
    track_id: str = ""
    participant_wav: str = ""
    is_bot: bool = False
    stt_backend: str = ""
    source: str = "webrtc_stt"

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
            "isBot": self.is_bot,
            "sttBackend": self.stt_backend,
            "source": self.source,
        }

    def to_utterance(self) -> Utterance:
        return Utterance(
            seq=self.seq,
            speaker=self.speaker,
            text=self.text,
            start_ms=self.start_ms,
            end_ms=self.end_ms,
            track_id=self.track_id,
            participant_wav=self.participant_wav,
            is_bot=self.is_bot,
            stt_backend=self.stt_backend,
            source=self.source,
        )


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
    micro-phrases from the same speaker when gap <= *merge_gap_ms*."""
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


class TranscriptStore:
    """Thread-safe persistent store writing ``segments.jsonl``, ``transcript.txt``, and ``transcript.md``."""

    def __init__(
        self,
        out_dir: Path,
        *,
        meeting_id: str,
        url: str,
        platform_label: str = "Callega",
    ) -> None:
        self.out_dir = Path(out_dir)
        self.meeting_id = meeting_id
        self.url = url
        self.platform_label = platform_label
        self.segments_path = self.out_dir / "segments.jsonl"
        self.transcript_path = self.out_dir / "transcript.txt"
        self.markdown_path = self.out_dir / "transcript.md"
        self._lock = threading.Lock()
        self._segments: list[UtteranceSegment] = []
        self.out_dir.mkdir(parents=True, exist_ok=True)

    def add_segment(
        self,
        segment: UtteranceSegment | Utterance,
        archive_summary: Optional[dict[str, Any]] = None,
    ) -> int:
        if isinstance(segment, Utterance):
            seg = UtteranceSegment(
                seq=segment.seq,
                speaker=segment.speaker,
                text=segment.text,
                start_ms=segment.start_ms,
                end_ms=segment.end_ms,
                track_id=segment.track_id,
                participant_wav=segment.participant_wav,
                is_bot=segment.is_bot,
                stt_backend=segment.stt_backend,
                source=segment.source,
            )
        else:
            seg = segment
        if not seg.text.strip():
            return self.turn_count()
        with self._lock:
            self._segments.append(seg)
            with self.segments_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(seg.to_dict(), ensure_ascii=False) + "\n")
            turns = self._rewrite_outputs_locked(archive_summary or {})
            return len(turns)

    def segments(self) -> list[UtteranceSegment]:
        with self._lock:
            return list(self._segments)

    def utterances(self) -> list[Utterance]:
        with self._lock:
            return [s.to_utterance() for s in self._segments]

    def turns(self) -> list[DialogueTurn]:
        with self._lock:
            return build_dialogue_turns(self._segments)

    def turn_count(self) -> int:
        with self._lock:
            return len(build_dialogue_turns(self._segments))

    def segment_count(self) -> int:
        with self._lock:
            return len(self._segments)

    def load_existing(self) -> int:
        if not self.segments_path.is_file():
            return 0
        loaded = 0
        with self._lock:
            self._segments.clear()
            for raw in self.segments_path.read_text(encoding="utf-8-sig", errors="replace").splitlines():
                if not raw.strip():
                    continue
                with contextlib.suppress(ValueError):
                    obj = json.loads(raw)
                    if isinstance(obj, dict) and obj.get("text"):
                        self._segments.append(
                            UtteranceSegment(
                                seq=int(obj.get("seq") or (loaded + 1)),
                                speaker=str(obj.get("speaker") or "Участник"),
                                text=str(obj.get("text") or ""),
                                start_ms=int(obj.get("startMs") or 0),
                                end_ms=int(obj.get("endMs") or 0),
                                track_id=str(obj.get("trackId") or ""),
                                participant_wav=str(obj.get("participantWav") or ""),
                                is_bot=bool(obj.get("isBot", False)),
                                stt_backend=str(obj.get("sttBackend") or ""),
                                source=str(obj.get("source") or "webrtc_stt"),
                            )
                        )
                        loaded += 1
        return loaded

    def _rewrite_outputs_locked(self, archive_summary: dict[str, Any]) -> list[DialogueTurn]:
        turns = build_dialogue_turns(self._segments)
        dialogue_text = "\n".join(t.format_line() for t in turns) + ("\n" if turns else "")
        self.transcript_path.write_text(dialogue_text, encoding="utf-8")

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
            f"# Транскрибация встречи — {self.platform_label}",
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


DialogueTranscriptStore = TranscriptStore
