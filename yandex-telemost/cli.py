"""CLI commands for the yandex-telemost plugin (``hermes telemost <subcommand>``)."""

from __future__ import annotations

import argparse
import contextlib
import importlib.util
import json
import platform
import sys
import urllib.request
from pathlib import Path
from typing import Optional

from ._jsonfile import atomic_write_json, read_json
from . import process_manager as pm
from .telemost_bot import find_chromium_executable, is_safe_telemost_url

_SUBCOMMANDS = (
    ("setup", "Preflight: platform, playwright, chromium, STT (GigaAM-v4 / Hermes STT), auth"),
    ("install", "Install/verify Chromium and Python dependencies"),
    ("auth", "Sign in to Yandex Passport and save session state"),
    ("join", "Join a Yandex Telemost URL and transcribe voices per participant"),
    ("status", "Show current Telemost bot state and detected participants"),
    ("transcript", "Print dialogue transcript (dialogue / markdown / segments)"),
    ("screens", "List or snapshot captured screen-share keyframes"),
    ("say", "Speak text aloud into the active Telemost meeting via TTS"),
    ("dialogue", "Enable/disable continuous real-time voice dialogue mode on active call"),
    ("stop", "Flush utterances and leave the active Telemost meeting"),
)


def register_cli(subparser: argparse.ArgumentParser) -> None:
    subs = subparser.add_subparsers(dest="telemost_command")
    p = {name: subs.add_parser(name, help=help_) for name, help_ in _SUBCOMMANDS}
    p["join"].add_argument("url", help="https://telemost.yandex.ru/j/...")
    p["join"].add_argument("--guest-name", default="Hermes Agent")
    p["join"].add_argument("--duration", default=None, help="e.g. 45m, 2h, 90s")
    p["join"].add_argument("--language", default="ru", help="STT language hint (default: ru)")
    p["join"].add_argument("--headed", action="store_true", help="Show Chromium window")
    p["join"].add_argument("--no-save-wavs", action="store_true", help="Do not keep per-speaker WAV archives")
    p["join"].add_argument("--use-saved-auth", action="store_true", help="Join with saved Yandex session instead of guest")
    p["join"].add_argument("--dialogue", "--auto-reply", dest="auto_reply", action="store_true", help="Start in continuous real-time voice dialogue mode")
    p["join"].add_argument("--dialogue-prompt", default=None, help="Custom instructions/persona for voice dialogue")
    p["transcript"].add_argument("--last", type=int, default=None)
    p["transcript"].add_argument("--format", choices=("dialogue", "markdown", "segments"), default="dialogue")
    p["transcript"].add_argument("--speaker", default=None)
    p["screens"].add_argument("--last", type=int, default=None)
    p["screens"].add_argument("--all", dest="include_reused", action="store_true", help="Include slide revisit events")
    p["screens"].add_argument("--capture-now", action="store_true", help="Force immediate snapshot of active presentation")
    p["say"].add_argument("text", help="Text to speak aloud in the meeting")
    p["say"].add_argument("--voice", default=None, help="TTS voice (TeraTTS: ru_m5 [default], ru_f1, ru_f2, ru_m1; Silero: aidar, eugene, xenia)")
    p["say"].add_argument("--wait-finish", action="store_true", help="Wait until speech finishes playing")
    p["dialogue"].add_argument("mode", choices=("on", "off"), help="Turn continuous voice dialogue on or off")
    p["dialogue"].add_argument("--prompt", default=None, help="Optional custom persona/context instructions")
    p["dialogue"].add_argument("--voice", default=None, help="Optional TTS voice override (e.g. ru_m5, ru_f1)")
    p["dialogue"].add_argument("--model", default=None, help="Optional LLM model override")
    subparser.set_defaults(func=telemost_command)


def _probe_local_stt() -> str:
    settings = pm._plugin_settings()
    stt_url = str(settings.get("stt_url") or "http://127.0.0.1:8765/v1/audio/transcriptions").strip()
    models_url = stt_url.rsplit("/audio/transcriptions", 1)[0] + "/models" if "/audio/" in stt_url else ""
    if models_url:
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(models_url, timeout=2.5) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
                ids = [m.get("id") for m in (data.get("data") or []) if isinstance(m, dict)]
                return f"ok — local HTTP STT active ({', '.join(str(i) for i in ids) or stt_url})"
        except Exception:
            pass
    return "local HTTP STT offline — will use Hermes built-in STT fallback"


def _probe_local_tts() -> str:
    settings = pm._plugin_settings()
    tts_url = str(settings.get("tts_url") or "http://127.0.0.1:8774/tts").strip()
    voice = str(settings.get("tts_voice") or "ru_m5").strip()
    probe_url = tts_url[:-4] + "/health" if tts_url.endswith("/tts") else ""
    if probe_url:
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(probe_url, timeout=1.5) as resp:
                if resp.status == 200:
                    return f"ok — local TeraTTS v2 active ({tts_url}, default voice={voice})"
        except Exception:
            pass
    return f"local TeraTTS offline ({tts_url}) — will try Silero / Hermes TTS fallback"


def _describe_auth(path: Path) -> str:
    if not path.is_file():
        return "not saved (guest join works without auth; optional: hermes telemost auth)"
    data = read_json(path)
    cookies = data.get("cookies") if isinstance(data, dict) else None
    if not isinstance(cookies, list) or not cookies:
        return f"saved file missing cookies ({path}) — re-run: hermes telemost auth"
    return f"saved ({path}; session validity not verified live)"


def _cmd_setup() -> int:
    print("yandex_telemost preflight\n-------------------------")
    system = platform.system()
    sys_ok = system in {"Linux", "Darwin", "Windows"}
    print(f"  platform       : {system}  [{'ok' if sys_ok else 'unsupported'}]")
    pw_ok = importlib.util.find_spec("playwright") is not None
    print("  playwright     : " + ("installed" if pw_ok else "NOT installed — run: hermes telemost install"))
    exe = find_chromium_executable()
    chrom_ok = bool(exe and Path(exe).is_file())
    print(f"  chromium       : {'ok (' + str(exe) + ')' if chrom_ok else 'not found — run: hermes telemost install'}")
    print(f"  stt backend    : {_probe_local_stt()}")
    print(f"  tts backend    : {_probe_local_tts()}")
    print(f"  yandex auth    : {_describe_auth(pm.auth_state_path())}")
    print()
    ready = sys_ok and pw_ok and chrom_ok
    print(
        "ready. Join a meeting:  hermes telemost join https://telemost.yandex.ru/j/<id>"
        if ready else "not ready yet — fix the items above."
    )
    return 0 if ready else 1


def _cmd_install() -> int:
    print("yandex_telemost install\n-----------------------")
    missing = [m for m in ("playwright", "websockets") if importlib.util.find_spec(m) is None]
    if missing:
        print(f"  missing Python packages ({', '.join(missing)}) — run: hermes pm repair")
        return 1
    print("  [1/2] Python dependencies : ok")
    print("  [2/2] Hermes PM Chromium  : checking...")
    try:
        import pm as package_manager
        package_manager.ensure("chromium", explicit=True)
    except Exception as exc:
        print(f"  Chromium ensure failed: {exc}")
        return 1
    print("  done. verify with: hermes telemost setup")
    return 0


def _cmd_auth() -> int:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("playwright not installed — run: hermes telemost install")
        return 1
    path = pm.auth_state_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    print(f"opening Chromium — sign in to Yandex, then press Enter here.\nsaving to: {path}")
    try:
        with sync_playwright() as pw:
            exe = find_chromium_executable()
            kw = {"headless": False}
            if exe:
                kw["executable_path"] = exe
            browser = pw.chromium.launch(**kw)
            context = browser.new_context(locale="ru-RU")
            context.new_page().goto("https://passport.yandex.ru/", wait_until="domcontentloaded")
            with contextlib.suppress(EOFError):
                input("press Enter after signing in ... ")
            atomic_write_json(path, context.storage_state(), mode=0o600)
            browser.close()
    except Exception as exc:
        print(f"auth failed: {exc}")
        return 1
    print("saved.")
    return 0


def _print_json(res: dict) -> int:
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0 if res.get("ok") else 1


def _cmd_join(args: argparse.Namespace) -> int:
    if not is_safe_telemost_url(args.url):
        print(f"refusing: not a valid Yandex Telemost URL: {args.url}")
        return 2
    use_auth = bool(getattr(args, "use_saved_auth", False))
    auth = pm.auth_state_path()
    res = pm.start(
        url=args.url,
        headed=bool(args.headed),
        guest_name=args.guest_name,
        duration=args.duration,
        language=args.language,
        save_participant_wavs=not bool(args.no_save_wavs),
        auth_state=str(auth) if (use_auth and auth.is_file()) else None,
        auto_reply=True if bool(getattr(args, "auto_reply", False)) else None,
        dialogue_prompt=getattr(args, "dialogue_prompt", None),
    )
    return _print_json(res)


def _cmd_transcript(args: argparse.Namespace) -> int:
    res = pm.transcript(last=args.last, fmt=args.format, speaker=args.speaker)
    if not res.get("ok"):
        return _print_json(res)
    if args.format == "markdown":
        print(res.get("markdown", ""))
    elif args.format == "segments":
        print(json.dumps(res.get("segments", []), ensure_ascii=False, indent=2))
    else:
        for ln in res.get("lines", []):
            print(ln)
    return 0


def _cmd_say(args: argparse.Namespace) -> int:
    res = pm.say(
        text=args.text,
        voice=getattr(args, "voice", None),
        wait_finish=bool(getattr(args, "wait_finish", False)),
    )
    return _print_json(res)


def _cmd_dialogue(args: argparse.Namespace) -> int:
    res = pm.set_dialogue(
        enabled=(args.mode == "on"),
        system_prompt=getattr(args, "prompt", None),
        voice=getattr(args, "voice", None),
        model=getattr(args, "model", None),
    )
    return _print_json(res)


def telemost_command(args: argparse.Namespace) -> int:
    sub = getattr(args, "telemost_command", None)
    dispatch = {
        "setup": lambda _a: _cmd_setup(),
        "install": lambda _a: _cmd_install(),
        "auth": lambda _a: _cmd_auth(),
        "join": _cmd_join,
        "status": lambda _a: _print_json(pm.status()),
        "transcript": _cmd_transcript,
        "screens": lambda a: _print_json(pm.screens(
            last=a.last,
            unique_only=not bool(getattr(a, "include_reused", False)),
            capture_now=bool(getattr(a, "capture_now", False)),
        )),
        "say": _cmd_say,
        "dialogue": _cmd_dialogue,
        "stop": lambda _a: _print_json(pm.stop(reason="hermes telemost stop")),
    }
    handler = dispatch.get(sub or "")
    if handler is None:
        print("usage: hermes telemost {setup,install,auth,join,status,transcript,say,dialogue,stop}")
        return 2
    return handler(args)


if __name__ == "__main__":  # pragma: no cover
    parser = argparse.ArgumentParser(prog="hermes telemost")
    register_cli(parser)
    sys.exit(telemost_command(parser.parse_args()))
