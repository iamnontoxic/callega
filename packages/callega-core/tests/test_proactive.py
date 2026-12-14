"""Unit tests for Proactive Colleague summary.json & summary.md generation."""

from __future__ import annotations

import json
from pathlib import Path

from callega_core.models import ScreenFrame, Utterance
from callega_core.proactive import ProactiveColleague


def _sample_utterances() -> list[Utterance]:
    base = 1_765_400_000_000
    return [
        Utterance(seq=1, speaker="Анна", text="Коллеги, мы решили перейти на GigaAM-v4 для всех комнат.", start_ms=base, end_ms=base + 3000),
        Utterance(seq=2, speaker="Олег", text="Срочно нужно настроить мониторинг задержек до пятницы.", start_ms=base + 4000, end_ms=base + 7000),
        Utterance(seq=3, speaker="Мария", text="Я подготовлю чеклист релиза к 15.12.2026.", start_ms=base + 8000, end_ms=base + 11000),
        Utterance(seq=4, speaker="Анна", text="Остаётся открытый вопрос: нужен ли fallback на Whisper в облаке?", start_ms=base + 12000, end_ms=base + 15000),
    ]


def _sample_slides() -> list[ScreenFrame]:
    return [
        ScreenFrame(
            event_seq=1,
            frame_id="f_0001",
            ts_ms=1_765_400_005_000,
            time_str="12:00:05",
            presenter="Анна",
            title="План миграции STT",
            width=1920,
            height=1080,
            digest="[12:00:05 Экран (Анна): План миграции STT -> f_0001]",
        )
    ]


def test_proactive_offline_summary_and_action_plan(tmp_path: Path):
    pro = ProactiveColleague()
    summary = pro.generate(
        meeting_id="tm-20261211",
        utterances=_sample_utterances(),
        screen_frames=_sample_slides(),
        platform="yandex_telemost",
        out_dir=tmp_path,
    )
    assert summary.backend == "offline:deterministic"
    assert "tm-20261211" in summary.executive_summary
    assert len(summary.key_decisions) >= 1
    assert any("GigaAM-v4" in d for d in summary.key_decisions)
    assert len(summary.action_plan) >= 2
    # High priority urgent item sorted first
    assert summary.action_plan[0].priority == "high"
    assert summary.action_plan[0].due == "до пятницы"
    assert any(a.owner == "Мария" and a.due == "к 15.12.2026" for a in summary.action_plan)
    assert len(summary.open_questions) >= 1
    assert len(summary.slides_referenced) == 1

    json_path = tmp_path / "summary.json"
    md_path = tmp_path / "summary.md"
    assert json_path.is_file() and md_path.is_file()
    parsed = json.loads(json_path.read_text(encoding="utf-8"))
    assert parsed["meeting_id"] == "tm-20261211"
    md = md_path.read_text(encoding="utf-8")
    assert "## Executive Summary" in md
    assert "## Key Decisions" in md
    assert "## Action Plan" in md
    assert "## Open Questions" in md
    assert "План миграции STT" in md


def test_proactive_llm_endpoint_and_fallback(tmp_path: Path):
    def _mock_llm(_messages, **_kw):
        return (
            json.dumps({
                "executive_summary": "Согласовали переход на GigaAM-v4 и план релиза.",
                "key_decisions": ["Использовать GigaAM-v4 как основной STT"],
                "action_plan": [
                    {"owner": "Олег", "task": "Настроить алерты латентности", "priority": "high", "due": "пятница"}
                ],
                "open_questions": ["Нужен ли облачный Whisper fallback?"],
            }, ensure_ascii=False),
            "mock:gpt",
        )

    pro = ProactiveColleague(llm_caller=_mock_llm)
    summary = pro.generate(
        meeting_id="gm-llm-test",
        utterances=_sample_utterances(),
        screen_frames=_sample_slides(),
        platform="google_meet",
        out_dir=tmp_path,
    )
    assert summary.backend == "mock:gpt"
    assert summary.action_plan[0].owner == "Олег"
    assert summary.action_plan[0].priority == "high"

    # When LLM raises, falls back cleanly to deterministic offline summary
    def _failing_llm(*_a, **_kw):
        raise RuntimeError("LLM offline")

    pro_fb = ProactiveColleague(llm_caller=_failing_llm)
    fb = pro_fb.generate(meeting_id="gm-fb", utterances=_sample_utterances(), platform="google_meet")
    assert fb.backend == "offline:deterministic"
    assert len(fb.action_plan) >= 2
