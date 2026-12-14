"""Proactive Colleague — post-meeting summary and action plan generator.

Produces both ``summary.json`` and ``summary.md`` containing:
  - Executive Summary
  - Key Decisions
  - Action Plan (owner, task, priority, due)
  - Open Questions
from the meeting transcript and Tier-1 screen-share slides, supporting an optional
OpenAI-compatible LLM endpoint as well as a deterministic offline fallback.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Callable, Optional, Sequence

from .dialogue.engine import openai_http_llm_caller
from .models import ActionItem, MeetingSummary, PriorityLevel, ScreenFrame, Utterance, utc_now_iso
from .screen.capture import atomic_write_json

_DECISION_RE = re.compile(
    r"\b(?:решили|договорились|утвердили|утверждаем|принимаем|выбираем|одобрили|фиксируем|decided|agreed|approved|we\s+will\s+go\s+with|consensus)\b",
    re.IGNORECASE,
)
_ACTION_RE = re.compile(
    r"\b(?:сделаю|сделает|возьму\s+на\s+себя|подготовлю|подготовит|настрою|настроит|отправлю|отправит|проверю|проверит|нужно|надо|необходимо|задача|экшен|todo|action\s+item|will\s+do|i['’]?ll|assigned\s+to|follow\s+up)\b",
    re.IGNORECASE,
)
_HIGH_PRIORITY_RE = re.compile(
    r"\b(?:срочно|критично|критический|блокер|высокий\s+приоритет|сегодня|немедленно|urgent|critical|blocker|asap|p0|p1|high\s+priority)\b",
    re.IGNORECASE,
)
_LOW_PRIORITY_RE = re.compile(
    r"\b(?:когда\s+будет\s+время|низкий\s+приоритет|позже|не\s+горит|бэклог|low\s+priority|nice\s+to\s+have|backlog|p3)\b",
    re.IGNORECASE,
)
_DUE_RE = re.compile(
    r"(?:\bдо\s+(?:конца\s+дня|вечера|завтра|понедельника|вторника|среды|четверга|пятницы|субботы|воскресенья|\d{1,2}\.\d{1,2}(?:\.\d{2,4})?)\b"
    r"|\bк\s+(?:понедельнику|вторнику|среде|четвергу|пятнице|завтра|вечеру|\d{1,2}\.\d{1,2}(?:\.\d{2,4})?)\b"
    r"|\b(?:сегодня|завтра|послезавтра|tomorrow|today|eod|eow)\b"
    r"|\bby\s+(?:monday|tuesday|wednesday|thursday|friday|eod|eow|tomorrow|\d{4}-\d{2}-\d{2})\b"
    r"|\b\d{4}-\d{2}-\d{2}\b"
    r"|\b\d{1,2}\.\d{1,2}\.20\d{2}\b)",
    re.IGNORECASE,
)
_OPEN_QUESTION_RE = re.compile(
    r"(?:\?$|\b(?:открытый\s+вопрос|нужно\s+уточнить|неясно|пока\s+не\s+понятно|под\s+вопросом|open\s+question|tbd|to\s+be\s+confirmed|need\s+to\s+clarify)\b)",
    re.IGNORECASE,
)
_ASSIGNEE_RE = re.compile(
    r"(?:^|[,;\s])([А-ЯЁA-Z][а-яёa-z]{2,20})\s+(?:сделает|подготовит|настроит|отправит|проверит|возьм[её]т|отвечает\s+за|will\s+|should\s+)",
)


def _detect_priority(text: str) -> PriorityLevel:
    if _HIGH_PRIORITY_RE.search(text):
        return "high"
    if _LOW_PRIORITY_RE.search(text):
        return "low"
    return "medium"


def _detect_due(text: str) -> Optional[str]:
    m = _DUE_RE.search(text)
    return m.group(0).strip() if m else None


def _detect_owner(speaker: str, text: str, known_participants: Sequence[str]) -> str:
    m = _ASSIGNEE_RE.search(text)
    if m:
        candidate = m.group(1).strip()
        for p in known_participants:
            if p.lower().startswith(candidate.lower()[:4]):
                return p
        return candidate
    return speaker.strip() or "Unassigned"


def _split_sentences(text: str) -> list[str]:
    parts = re.split(r"(?<=[.!?…])\s+", (text or "").strip())
    return [p.strip() for p in parts if p.strip()]


def render_summary_markdown(summary: MeetingSummary) -> str:
    """Render a ``MeetingSummary`` into clean structured Markdown (``summary.md``)."""
    lines: list[str] = [
        f"# Итоги встречи — {summary.meeting_id}",
        "",
        f"- **Платформа:** {summary.platform or 'unknown'}",
        f"- **Сформировано:** {summary.generated_at}",
        f"- **Участники:** {', '.join(summary.participants) if summary.participants else 'не определены'}",
        f"- **Генератор:** `{summary.backend}`",
        "",
        "## Executive Summary",
        "",
        summary.executive_summary.strip() or "Краткое резюме отсутствует.",
        "",
        "## Key Decisions",
        "",
    ]
    if summary.key_decisions:
        for dec in summary.key_decisions:
            lines.append(f"- {dec}")
    else:
        lines.append("- Явных зафиксированных решений не выделено.")

    lines.extend(["", "## Action Plan", ""])
    if summary.action_plan:
        lines.append("| Owner | Task | Priority | Due |")
        lines.append("|---|---|---|---|")
        for item in summary.action_plan:
            due_str = item.due or "—"
            task_esc = item.task.replace("|", "/")
            owner_esc = item.owner.replace("|", "/")
            lines.append(f"| {owner_esc} | {task_esc} | {item.priority} | {due_str} |")
    else:
        lines.append("- Конкретных задач не обнаружено.")

    lines.extend(["", "## Open Questions", ""])
    if summary.open_questions:
        for q in summary.open_questions:
            lines.append(f"- {q}")
    else:
        lines.append("- Открытых вопросов не зафиксировано.")

    if summary.slides_referenced:
        lines.extend(["", "## Screen Share Slides (Tier-1)", ""])
        for sl in summary.slides_referenced:
            lines.append(f"- {sl}")

    lines.append("")
    return "\n".join(lines)


def generate_offline_summary(
    *,
    meeting_id: str,
    utterances: Sequence[Utterance],
    screen_frames: Sequence[ScreenFrame] = (),
    platform: str = "",
) -> MeetingSummary:
    """Deterministic offline summary & action-plan extractor (zero LLM calls)."""
    ordered = sorted(utterances, key=lambda u: (u.start_ms, u.seq))
    participants: list[str] = []
    for u in ordered:
        spk = u.speaker.strip()
        if spk and spk not in participants:
            participants.append(spk)

    slides_referenced: list[str] = []
    seen_slides: set[str] = set()
    for fr in screen_frames:
        line = fr.digest or fr.tier1_line()
        if line and line not in seen_slides:
            seen_slides.add(line)
            slides_referenced.append(line)

    decisions: list[str] = []
    actions: list[ActionItem] = []
    questions: list[str] = []
    seen_decisions: set[str] = set()
    seen_actions: set[str] = set()
    seen_questions: set[str] = set()

    for u in ordered:
        for sent in _split_sentences(u.text):
            norm = sent.lower()
            if _DECISION_RE.search(sent) and norm not in seen_decisions:
                seen_decisions.add(norm)
                decisions.append(f"[{u.speaker}] {sent}")
            if _ACTION_RE.search(sent) and norm not in seen_actions:
                seen_actions.add(norm)
                owner = _detect_owner(u.speaker, sent, participants)
                actions.append(
                    ActionItem(
                        owner=owner,
                        task=sent,
                        priority=_detect_priority(sent),
                        due=_detect_due(sent),
                        source_quote=f"{u.speaker}: {sent}",
                    )
                )
            if _OPEN_QUESTION_RE.search(sent) and norm not in seen_questions:
                seen_questions.add(norm)
                questions.append(f"[{u.speaker}] {sent}")

    # Sort action plan by priority: high -> medium -> low
    prio_order = {"high": 0, "medium": 1, "low": 2}
    actions.sort(key=lambda a: prio_order.get(a.priority, 1))

    if ordered:
        span_sec = max(0.0, (ordered[-1].end_ms - ordered[0].start_ms) / 1000.0)
        exec_parts = [
            f"Встреча `{meeting_id}` ({len(participants)} участн., {len(ordered)} реплик, ~{int(round(span_sec))} сек)."
        ]
        if decisions:
            exec_parts.append(f"Зафиксировано ключевых решений: {len(decisions)}.")
        if actions:
            exec_parts.append(f"Сформирован план действий из {len(actions)} задач(и).")
        if slides_referenced:
            exec_parts.append(f"Проанализировано слайдов шаринга экрана: {len(slides_referenced)}.")
        exec_summary = " ".join(exec_parts)
    else:
        exec_summary = f"Встреча `{meeting_id}` завершилась без распознанных реплик."

    return MeetingSummary(
        meeting_id=meeting_id,
        platform=platform,
        generated_at=utc_now_iso(),
        executive_summary=exec_summary,
        key_decisions=decisions,
        action_plan=actions,
        open_questions=questions,
        participants=participants,
        slides_referenced=slides_referenced,
        backend="offline:deterministic",
    )


def _parse_llm_summary_json(
    raw_text: str,
    *,
    meeting_id: str,
    platform: str,
    participants: list[str],
    slides_referenced: list[str],
    backend_tag: str,
) -> Optional[MeetingSummary]:
    text = (raw_text or "").strip()
    m = re.search(r"\{.*\}", text, re.DOTALL)
    if not m:
        return None
    try:
        data = json.loads(m.group(0))
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None

    raw_actions = data.get("action_plan") or data.get("actionPlan") or []
    action_items: list[ActionItem] = []
    if isinstance(raw_actions, list):
        for item in raw_actions:
            if not isinstance(item, dict) or not str(item.get("task") or "").strip():
                continue
            prio = str(item.get("priority") or "medium").strip().lower()
            if prio not in {"high", "medium", "low"}:
                prio = "medium"
            action_items.append(
                ActionItem(
                    owner=str(item.get("owner") or "Unassigned").strip(),
                    task=str(item.get("task") or "").strip(),
                    priority=prio,  # type: ignore[arg-type]
                    due=str(item["due"]).strip() if item.get("due") else None,
                    source_quote=str(item.get("source_quote") or "").strip(),
                )
            )

    exec_summary = str(data.get("executive_summary") or data.get("executiveSummary") or "").strip()
    if not exec_summary:
        return None

    return MeetingSummary(
        meeting_id=meeting_id,
        platform=platform,
        generated_at=utc_now_iso(),
        executive_summary=exec_summary,
        key_decisions=[str(x).strip() for x in (data.get("key_decisions") or []) if str(x).strip()],
        action_plan=action_items,
        open_questions=[str(x).strip() for x in (data.get("open_questions") or []) if str(x).strip()],
        participants=participants,
        slides_referenced=slides_referenced,
        backend=backend_tag,
    )


class ProactiveColleague:
    """Proactive post-meeting summarizer & action-plan builder (``summary.json`` + ``summary.md``)."""

    def __init__(
        self,
        *,
        llm_endpoint: str = "",
        llm_model: str = "",
        llm_api_key: str = "",
        llm_caller: Optional[Callable[..., tuple[str, str]]] = None,
    ) -> None:
        self.llm_endpoint = (llm_endpoint or "").strip()
        self.llm_model = (llm_model or "").strip()
        self.llm_api_key = (llm_api_key or "").strip()
        self._llm_caller = llm_caller

    def generate(
        self,
        *,
        meeting_id: str,
        utterances: Sequence[Utterance],
        screen_frames: Sequence[ScreenFrame] = (),
        platform: str = "",
        out_dir: Optional[Path] = None,
    ) -> MeetingSummary:
        offline = generate_offline_summary(
            meeting_id=meeting_id,
            utterances=utterances,
            screen_frames=screen_frames,
            platform=platform,
        )
        summary = offline

        if self._llm_caller is not None or self.llm_endpoint:
            transcript_text = "\n".join(
                f"[{u.timestamp}] {u.speaker}: {u.text}" for u in sorted(utterances, key=lambda x: (x.start_ms, x.seq))
            )
            slides_text = "\n".join(offline.slides_referenced) if offline.slides_referenced else "(нет слайдов)"
            messages = [
                {
                    "role": "system",
                    "content": (
                        "Ты — проактивный коллега Callega. Верни СТРОГО валидный JSON с полями: "
                        "executive_summary (string), key_decisions (list[string]), "
                        "action_plan (list[{owner, task, priority: high|medium|low, due}]), "
                        "open_questions (list[string])."
                    ),
                },
                {
                    "role": "user",
                    "content": (
                        f"Встреча: {meeting_id} ({platform})\n\n"
                        f"Слайды шаринга экрана (Tier-1):\n{slides_text}\n\n"
                        f"Транскрипт:\n{transcript_text}"
                    ),
                },
            ]
            try:
                if self._llm_caller is not None:
                    raw_text, tag = self._llm_caller(messages, model=self.llm_model, timeout=25.0)
                else:
                    raw_text, tag = openai_http_llm_caller(
                        messages,
                        endpoint=self.llm_endpoint,
                        model=self.llm_model or "gpt-4o-mini",
                        api_key=self.llm_api_key,
                        timeout=25.0,
                        max_tokens=900,
                    )
                parsed = _parse_llm_summary_json(
                    raw_text,
                    meeting_id=meeting_id,
                    platform=platform,
                    participants=offline.participants,
                    slides_referenced=offline.slides_referenced,
                    backend_tag=tag,
                )
                if parsed is not None:
                    summary = parsed
            except Exception:
                summary = offline

        if out_dir is not None:
            self.write_artifacts(Path(out_dir), summary)
        return summary

    @staticmethod
    def write_artifacts(out_dir: Path, summary: MeetingSummary) -> tuple[Path, Path]:
        out_dir.mkdir(parents=True, exist_ok=True)
        json_path = out_dir / "summary.json"
        md_path = out_dir / "summary.md"
        atomic_write_json(json_path, summary.model_dump(mode="json"))
        md_path.write_text(render_summary_markdown(summary), encoding="utf-8")
        return json_path, md_path
