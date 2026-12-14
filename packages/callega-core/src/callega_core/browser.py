"""Cross-platform Chrome/Chromium resolution, WebRTC launch flags, and multi-frame helpers."""

from __future__ import annotations

import os
import platform
import shutil
from pathlib import Path
from typing import Any, Optional


def default_user_agent() -> str:
    sys_name = platform.system().lower()
    if sys_name == "windows":
        os_part = "Windows NT 10.0; Win64; x64"
    elif sys_name == "darwin":
        os_part = "Macintosh; Intel Mac OS X 10_15_7"
    else:
        os_part = "X11; Linux x86_64"
    return f"Mozilla/5.0 ({os_part}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


def resolve_browser_executable(*, prefer_system_chrome: bool = False) -> Optional[str]:
    """Resolve browser binary: explicit env override -> system Chrome (if preferred) -> Hermes/Playwright Chromium."""
    for env_key in ("CALLEGA_CHROMIUM_EXECUTABLE", "HERMES_CHROMIUM_EXECUTABLE"):
        override = os.environ.get(env_key, "").strip()
        if override and Path(override).is_file():
            return override

    sys_name = platform.system().lower()
    if prefer_system_chrome:
        candidates: list[Path] = []
        if sys_name == "windows":
            candidates.extend([
                Path("C:/Program Files/Google/Chrome/Application/chrome.exe"),
                Path("C:/Program Files (x86)/Google/Chrome/Application/chrome.exe"),
            ])
            local_app = os.environ.get("LOCALAPPDATA", "").strip()
            if local_app:
                candidates.append(Path(local_app) / "Google" / "Chrome" / "Application" / "chrome.exe")
        elif sys_name == "darwin":
            candidates.append(Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"))
        else:
            for bin_name in ("google-chrome", "google-chrome-stable"):
                found = shutil.which(bin_name)
                if found and Path(found).is_file():
                    return found
        for cand in candidates:
            if cand.is_file():
                return str(cand)

    roots: list[Path] = []
    for env_key in ("CALLEGA_HOME", "HERMES_HOME"):
        val = os.environ.get(env_key, "").strip()
        if val:
            roots.append(Path(val))
    local_app = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app:
        roots.append(Path(local_app) / "hermes")
    try:
        roots.append(Path.home() / ".hermes")
    except RuntimeError:
        pass
    rel_candidates = (
        Path("chrome-win64") / "chrome.exe",
        Path("chrome-win") / "chrome.exe",
        Path("chrome-linux") / "chrome",
        Path("chrome-linux64") / "chrome",
        Path("chrome-mac") / "Chromium.app" / "Contents" / "MacOS" / "Chromium",
    )
    for root in roots:
        tools_dir = root / "tools"
        if not tools_dir.is_dir():
            continue
        for chrom_dir in sorted(tools_dir.glob("chromium-*"), reverse=True):
            for rel in rel_candidates:
                exe = chrom_dir / rel
                if exe.is_file():
                    return str(exe)

    # Fallback to system Chrome if Playwright/Hermes Chromium is not installed
    if not prefer_system_chrome:
        fallback_candidates: list[Path] = []
        if sys_name == "windows":
            fallback_candidates.extend([
                Path("C:/Program Files/Google/Chrome/Application/chrome.exe"),
                Path("C:/Program Files (x86)/Google/Chrome/Application/chrome.exe"),
            ])
        elif sys_name == "darwin":
            fallback_candidates.append(Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"))
        else:
            for bin_name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"):
                found = shutil.which(bin_name)
                if found and Path(found).is_file():
                    return found
        for cand in fallback_candidates:
            if cand.is_file():
                return str(cand)
    return None


def build_webrtc_chrome_args(*, headed: bool, offscreen: bool = False) -> list[str]:
    """Build standard anti-throttling & headless WebAudio clock Chromium flags."""
    args = [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        "--autoplay-policy=no-user-gesture-required",
        "--disable-blink-features=AutomationControlled",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--disable-features=CalculateNativeWinOcclusion",
    ]
    if not headed:
        if offscreen:
            args.extend(["--window-position=-32000,-32000", "--window-size=1280,800"])
        # CRITICAL HEADLESS WEBAUDIO CLOCK RULE: prevents AudioContext.currentTime freezing at 0 on Windows
        args.append("--disable-audio-output")
    return args


def iter_live_frames(page: Any) -> list[Any]:
    """Return all live non-blank frames of a Playwright page (main frame + child iframes)."""
    if page is None:
        return []
    raw_frames = getattr(page, "frames", None)
    if not isinstance(raw_frames, (list, tuple)) or not raw_frames:
        return [page]
    out: list[Any] = []
    for fr in raw_frames:
        try:
            if hasattr(fr, "is_detached") and fr.is_detached():
                continue
            f_url = getattr(fr, "url", "") or ""
            if f_url in ("", "about:blank"):
                continue
            out.append(fr)
        except Exception:
            continue
    return out or [page]


async def flush_all_tracks_across_frames(page: Any) -> int:
    """Invoke ``window.__flushAllTracks()`` across every frame in ``page.frames``."""
    total = 0
    for fr in iter_live_frames(page):
        try:
            eval_fn = getattr(fr, "evaluate", None)
            if eval_fn is None:
                continue
            res = eval_fn(
                "() => (typeof window.__flushAllTracks === 'function' ? window.__flushAllTracks() : 0)"
            )
            if hasattr(res, "__await__"):
                res = await res
            if isinstance(res, (int, float)):
                total += int(res)
        except Exception:
            continue
    return total
