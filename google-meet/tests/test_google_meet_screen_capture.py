"""Tests for event-driven screen-share capture, dHash dedup, Tier-1 dialogue context, and tools."""

from __future__ import annotations

import io
import json
from pathlib import Path

from PIL import Image, ImageDraw

from google_meet_plugin import cli, dialogue_engine, meet_bot, process_manager as pm, screen_capture as sc, tools


def _make_slide_bytes(bg: tuple[int, int, int], stripes: list[tuple[int, int, int, int, tuple[int, int, int]]], size=(640, 360)) -> bytes:
    img = Image.new("RGB", size, bg)
    draw = ImageDraw.Draw(img)
    for x0, y0, x1, y1, col in stripes:
        draw.rectangle([x0, y0, x1, y1], fill=col)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=90)
    return buf.getvalue()


def test_screen_share_archive_dhash_dedup_revisit_and_ring_buffer(tmp_path: Path):
    archive = sc.ScreenShareArchive(tmp_path, max_stored_frames=10, dhash_threshold=6)
    slide_a = _make_slide_bytes(
        (15, 20, 30),
        [(20, 20, 620, 90, (240, 240, 240)), (40, 120, 300, 320, (220, 60, 60))],
    )
    slide_b = _make_slide_bytes(
        (240, 240, 245),
        [(320, 40, 600, 330, (25, 35, 160)), (30, 220, 280, 330, (20, 160, 90))],
    )

    r1 = archive.ingest_frame(slide_a, presenter="Anatoly", title="Architecture", luma_diff=42.0)
    assert r1["ok"] and r1["saved"] and not r1["reused"]
    assert r1["frameId"] == "f_0001"
    assert Path(r1["path"]).is_file()
    assert Path(r1["path"]).suffix in {".webp", ".jpg"}

    r2 = archive.ingest_frame(slide_b, presenter="Anatoly", title="Limits Table", luma_diff=88.5)
    assert r2["ok"] and r2["saved"] and not r2["reused"]
    assert r2["frameId"] == "f_0002"
    assert sc.hamming_distance_hex(r1["dhash"], r2["dhash"]) > 6

    # Revisit Slide A -> must reuse f_0001 without writing a new file
    r3 = archive.ingest_frame(slide_a, presenter="Anatoly", title="Architecture", luma_diff=85.0)
    assert r3["ok"] and (not r3["saved"]) and r3["reused"]
    assert r3["frameId"] == "f_0001"
    assert r3["path"] == r1["path"]

    summ = archive.summary()
    assert summ["uniqueFrames"] == 2
    assert summ["totalEvents"] == 3

    unique_rows = sc.read_screen_frames(tmp_path, unique_only=True)
    all_rows = sc.read_screen_frames(tmp_path, unique_only=False)
    assert len(unique_rows) == 2
    assert len(all_rows) == 3
    assert all_rows[-1]["reusedOf"] == "f_0001"

    # Tier-1 compact text digest has no base64/pixels and injects cleanly into DialogueResponder
    digest = archive.recent_context_lines(limit=3)
    assert len(digest) == 3
    assert "Anatoly" in digest[0] and "f_0001" in digest[0]
    assert "повтор слайда" in digest[-1]

    seen_prompts: list[str] = []

    def _fake_llm(messages, **_kw):
        seen_prompts.append(messages[0]["content"])
        return "Вижу таблицу лимитов на экране.", "test:llm"

    responder = dialogue_engine.DialogueResponder(llm_caller=_fake_llm)
    responder.set_screen_context_provider(archive.recent_context_lines)
    res = responder.reply_to_turns([("Евгений", "Что сейчас показано?")])
    assert res is not None
    assert seen_prompts and "Limits Table" in seen_prompts[0] and "f_0001" in seen_prompts[0]


def test_meet_screens_tool_and_cli_parsing(tmp_path: Path, monkeypatch):
    archive = sc.ScreenShareArchive(tmp_path)
    slide = _make_slide_bytes((20, 20, 20), [(40, 40, 600, 300, (255, 200, 0))])
    archive.ingest_frame(slide, presenter="Nikita", title="Demo")
    (tmp_path / "status.json").write_text(
        json.dumps({"screenShareActive": True, "screenPresenter": "Nikita"}), encoding="utf-8"
    )
    monkeypatch.setattr(pm, "_read_active", lambda: {"pid": 0, "meeting_id": "abc-defg-hij", "out_dir": str(tmp_path)})
    monkeypatch.setattr(pm, "_pid_is_recorded_bot", lambda _pid, _rec: False)

    raw = tools.handle_meet_screens({"last": 5, "unique_only": True})
    parsed = json.loads(raw)
    assert parsed["success"] is True
    assert parsed["screenShareActive"] is True
    assert parsed["count"] == 1
    assert parsed["frames"][0]["presenter"] == "Nikita"

    import argparse
    parser = argparse.ArgumentParser()
    cli.register_cli(parser)
    ns = parser.parse_args(["screens", "--last", "3", "--capture-now"])
    assert ns.meet_command == "screens"
    assert ns.last == 3 and ns.capture_now is True


def test_playwright_screen_capture_zero_fps_idle_and_luma_diff(tmp_path: Path):
    from playwright.sync_api import sync_playwright

    js = sc.build_screen_capture_js(
        drain_global="__hermesMeetDrainScreens",
        luma_threshold=3.5,
        debounce_ms=250,
        max_wait_ms=1500,
    )
    archive = sc.ScreenShareArchive(tmp_path)
    exe = meet_bot._resolve_browser_executable()
    launch_kw = {"headless": True}
    if exe:
        launch_kw["executable_path"] = exe
    with sync_playwright() as pw:
        browser = pw.chromium.launch(**launch_kw)
        ctx = browser.new_context()
        ctx.add_init_script(js)
        page = ctx.new_page()
        page.set_content("<html><body><div id='root'>No screen share</div></body></html>")

        # 1. Idle (no screen share): 0 FPS, active=False, 0 frames
        idle = page.evaluate("() => window.__hermesMeetDrainScreens()")
        assert idle["active"] is False
        assert idle["frames"] == []

        # 2. Mount presentation <video> fed by canvas.captureStream()
        page.evaluate("""() => {
            const c = document.createElement('canvas');
            c.width = 640; c.height = 360;
            window.__drawSlide = (mode) => {
                const ctx = c.getContext('2d');
                if (mode === 'A') {
                    ctx.fillStyle = '#111827'; ctx.fillRect(0, 0, 640, 360);
                    ctx.fillStyle = '#f9fafb'; ctx.fillRect(30, 30, 580, 90);
                    ctx.fillStyle = '#ef4444'; ctx.fillRect(30, 150, 260, 180);
                } else {
                    ctx.fillStyle = '#f8fafc'; ctx.fillRect(0, 0, 640, 360);
                    ctx.fillStyle = '#1d4ed8'; ctx.fillRect(320, 30, 290, 300);
                    ctx.fillStyle = '#10b981'; ctx.fillRect(30, 220, 240, 110);
                }
            };
            window.__drawSlide('A');
            const wrap = document.createElement('div');
            wrap.setAttribute('data-is-presenting', 'true');
            wrap.setAttribute('data-presenter', 'Evgeny');
            const v = document.createElement('video');
            v.dataset.hermesScreen = '1';
            v.style.width = '640px'; v.style.height = '360px';
            v.muted = true; v.autoplay = true;
            v.srcObject = c.captureStream(15);
            wrap.appendChild(v);
            document.body.appendChild(wrap);
            return v.play();
        }""")
        page.wait_for_function("() => document.querySelector('video').readyState >= 2")

        # First sample emits Slide A immediately
        s1 = page.evaluate("() => window.__hermesMeetDrainScreens()")
        assert s1["active"] is True and s1["presenter"] == "Evgeny"
        assert len(s1["frames"]) == 1
        r1 = archive.ingest_frame(s1["frames"][0]["dataUrl"], presenter=s1["presenter"])
        assert r1["saved"] is True and r1["frameId"] == "f_0001"

        # Static frame -> dropped by Luma-Diff in browser (0 IPC frames)
        s_static = page.evaluate("() => window.__hermesMeetDrainScreens()")
        assert s_static["active"] is True and s_static["frames"] == []

        # Switch to Slide B -> first poll detects motion, after debounce emits Slide B
        page.evaluate("() => window.__drawSlide('B')")
        page.wait_for_timeout(120)
        s_motion = page.evaluate("() => window.__hermesMeetDrainScreens()")
        assert s_motion["frames"] == []  # waiting for stabilization debounce
        page.wait_for_timeout(320)
        s2 = page.evaluate("() => window.__hermesMeetDrainScreens()")
        assert len(s2["frames"]) == 1
        r2 = archive.ingest_frame(s2["frames"][0]["dataUrl"], presenter=s2["presenter"])
        assert r2["saved"] is True and r2["frameId"] == "f_0002"

        # Switch back to Slide A -> dHash reuses f_0001
        page.evaluate("() => window.__drawSlide('A')")
        page.wait_for_timeout(120)
        page.evaluate("() => window.__hermesMeetDrainScreens()")
        page.wait_for_timeout(320)
        s3 = page.evaluate("() => window.__hermesMeetDrainScreens()")
        assert len(s3["frames"]) == 1
        r3 = archive.ingest_frame(s3["frames"][0]["dataUrl"], presenter=s3["presenter"])
        assert r3["reused"] is True and r3["frameId"] == "f_0001"
        browser.close()
