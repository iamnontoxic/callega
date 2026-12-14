"""Unit tests for event-driven Luma-Diff JS, 64-bit dHash dedup, WebP ring buffer, and Tier-1 digest."""

from __future__ import annotations

import io
from pathlib import Path

from PIL import Image, ImageDraw

from callega_core.screen import (
    ScreenShareArchive,
    build_screen_capture_js,
    compute_dhash64_from_image,
    hamming_distance_hex,
    read_screen_frames,
)


def _slide_bytes(variant: int) -> bytes:
    img = Image.new("RGB", (640, 360), color=(240, 240, 240))
    draw = ImageDraw.Draw(img)
    if variant == 1:
        draw.rectangle([20, 20, 300, 340], fill=(20, 40, 120))
        draw.rectangle([340, 40, 620, 140], fill=(220, 80, 30))
    elif variant == 2:
        draw.rectangle([20, 20, 620, 120], fill=(10, 120, 40))
        draw.ellipse([220, 150, 440, 340], fill=(30, 30, 30))
    else:
        for i in range(6):
            x = 20 + i * 100
            y = 30 + ((variant * 37 + i * 53) % 200)
            draw.rectangle([x, y, x + 70, min(350, y + 90)], fill=((variant * 71) % 255, (i * 40) % 255, 180))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_build_screen_capture_js_preserves_luma_diff_and_debounce():
    js = build_screen_capture_js(extra_presenter_selectors=['[class*="TextName"]'])
    assert "SAMPLE_W = 160" in js
    assert "SAMPLE_H = 90" in js
    assert "DEBOUNCE_MS = 900" in js
    assert "TextName" in js
    assert "__callegaDrainScreens" in js


def test_dhash_deduplication_and_revisit_reuse(tmp_path: Path):
    img1 = Image.open(io.BytesIO(_slide_bytes(1)))
    img2 = Image.open(io.BytesIO(_slide_bytes(2)))
    h1 = compute_dhash64_from_image(img1)
    h2 = compute_dhash64_from_image(img2)
    assert len(h1) == 16 and len(h2) == 16
    assert hamming_distance_hex(h1, h1) == 0
    assert hamming_distance_hex(h1, h2) > 6

    arch = ScreenShareArchive(tmp_path, max_stored_frames=10, max_frames_per_minute=60)
    r1 = arch.ingest_frame(_slide_bytes(1), presenter="Никита", title="Архитектура")
    r2 = arch.ingest_frame(_slide_bytes(2), presenter="Никита", title="Лимиты")
    r1_revisit = arch.ingest_frame(_slide_bytes(1), presenter="Никита", title="Архитектура")

    assert r1["saved"] is True and r1["reused"] is False and r1["frameId"] == "f_0001"
    assert r2["saved"] is True and r2["frameId"] == "f_0002"
    assert r1_revisit["saved"] is False and r1_revisit["reused"] is True
    assert r1_revisit["frameId"] == "f_0001"
    assert Path(r1["path"]).is_file()

    digest = arch.recent_context_lines(limit=3)
    assert len(digest) == 3
    assert "Никита" in digest[0] and "f_0001" in digest[0]
    assert "(повтор слайда)" in digest[2]

    unique_rows = read_screen_frames(tmp_path, unique_only=True)
    assert len(unique_rows) == 2


def test_webp_ring_buffer_evicts_oldest_frames(tmp_path: Path):
    arch = ScreenShareArchive(tmp_path, max_stored_frames=10, max_frames_per_minute=50, dhash_threshold=0)
    paths: list[Path] = []
    for idx in range(3, 18):
        res = arch.ingest_frame(_slide_bytes(idx), presenter="Демо", title=f"Слайд {idx}")
        if res.get("saved"):
            paths.append(Path(res["path"]))
    assert len(paths) > 10
    assert arch.summary()["storedFrames"] == 10
    assert not paths[0].exists()
    assert paths[-1].exists()
