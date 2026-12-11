"""Tests for Telemost event-driven screen-share capture, dHash dedup, TTS preflight, and tools."""

from __future__ import annotations

import argparse
import io
import json
from pathlib import Path

from PIL import Image, ImageDraw

from yandex_telemost_plugin import cli, dialogue_engine, process_manager as pm, screen_capture as sc, tools


def _slide(bg, rects) -> bytes:
    img = Image.new("RGB", (640, 360), bg)
    d = ImageDraw.Draw(img)
    for r in rects:
        d.rectangle(r[:4], fill=r[4])
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=90)
    return buf.getvalue()


def test_telemost_screen_archive_dedup_and_tool(tmp_path: Path, monkeypatch):
    archive = sc.ScreenShareArchive(tmp_path)
    a = _slide((12, 16, 24), [(20, 20, 620, 90, (250, 250, 250)), (20, 130, 300, 330, (210, 50, 50))])
    b = _slide((245, 245, 245), [(330, 30, 610, 330, (30, 60, 200)), (30, 200, 290, 330, (20, 170, 90))])

    r1 = archive.ingest_frame(a, presenter="Никита", title="PRD")
    r2 = archive.ingest_frame(b, presenter="Никита", title="Схема БД")
    r3 = archive.ingest_frame(a, presenter="Никита", title="PRD")
    assert r1["saved"] and r1["frameId"] == "f_0001"
    assert r2["saved"] and r2["frameId"] == "f_0002"
    assert r3["reused"] and r3["frameId"] == "f_0001"
    assert archive.summary()["uniqueFrames"] == 2

    (tmp_path / "status.json").write_text(
        json.dumps({"screenShareActive": True, "screenPresenter": "Никита"}), encoding="utf-8"
    )
    monkeypatch.setattr(pm, "_read_active", lambda: {"pid": 0, "meeting_id": "tm-123", "out_dir": str(tmp_path)})
    monkeypatch.setattr(pm, "_pid_is_recorded_bot", lambda _p, _r: False)

    res = json.loads(tools.handle_telemost_screens({"last": 2, "unique_only": True}))
    assert res["success"] is True and res["count"] == 2
    assert res["frames"][-1]["frameId"] == "f_0002"

    parser = argparse.ArgumentParser()
    cli.register_cli(parser)
    ns = parser.parse_args(["screens", "--all", "--last", "5"])
    assert ns.telemost_command == "screens" and ns.include_reused is True and ns.last == 5

    # Tier-1 screen digest enters DialogueResponder system prompt
    seen: list[str] = []
    responder = dialogue_engine.DialogueResponder(llm_caller=lambda msgs, **_k: (seen.append(msgs[0]["content"]) or "Ок", "t:m"))
    responder.set_screen_context_provider(archive.recent_context_lines)
    responder.reply_to_turns([("Женя", "Что на экране?")])
    assert seen and "Схема БД" in seen[0] and "Никита" in seen[0]
