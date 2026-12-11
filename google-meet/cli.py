"""CLI commands for the google_meet plugin (``hermes meet <subcommand>``).

  setup / install — preflight and install prerequisites
  auth            — open a browser to sign into Google, save storage state
  join <url>      — join a Meet URL (locally or on a remote node)
  status / transcript / say / stop — drive the active bot
  node            — remote node host management (see node/cli.py)
"""

from __future__ import annotations

import argparse
import contextlib
import importlib.util
import json
import platform
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path
from typing import Optional

from hermes_cli.browser_runtime import chromium_executable
from utils import atomic_json_write

from . import process_manager as pm
from .meet_bot import _is_safe_meet_url, _resolve_browser_executable
from .node.cli import node_command, register_cli as _register_node_cli
from .tools import resolve_node


def _auth_state_path() -> Path:
    return pm.auth_state_path()


def _describe_saved_auth(auth_path: Path) -> str:
    """Summarize saved Google auth file presence without claiming live session validity or echoing secrets."""
    if not auth_path.is_file():
        return "not saved — run: hermes meet auth"
    try:
        data = json.loads(auth_path.read_text(encoding="utf-8-sig"))
    except Exception:
        return f"saved file unreadable or invalid JSON ({auth_path}) — re-run: hermes meet auth"
    cookies = data.get("cookies") if isinstance(data, dict) else None
    if not isinstance(cookies, list) or not cookies:
        return f"saved file missing cookies ({auth_path}) — re-run: hermes meet auth"
    return (
        f"saved ({auth_path}; file present, live session validity not verified — "
        "re-run `hermes meet auth` if Meet asks to verify your account)"
    )


def _probe_local_stt() -> str:
    settings = pm._plugin_settings()
    stt_url = str(settings.get("stt_url") or "http://127.0.0.1:8765/v1/audio/transcriptions").strip()
    models_url = stt_url.rsplit("/audio/transcriptions", 1)[0] + "/models" if "/audio/" in stt_url else ""
    if models_url:
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(models_url, timeout=1.5) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
                ids = [m.get("id") for m in (data.get("data") or []) if isinstance(m, dict)]
                return f"ok — local HTTP STT active ({', '.join(str(i) for i in ids) or stt_url})"
        except Exception:
            pass
    return "local HTTP STT offline — will use CLI / Meet DOM captions fallback"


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
        try:
            warmup_url = tts_url[:-4] + "/warmup"
            req = urllib.request.Request(warmup_url, data=b"{}", headers={"Content-Type": "application/json"}, method="POST")
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(req, timeout=2.0) as resp:
                if resp.status == 200:
                    return f"ok — local TeraTTS v2 active ({tts_url}, default voice={voice})"
        except Exception:
            pass
    return f"local TeraTTS offline ({tts_url}) — will try Silero / Hermes TTS fallback"


# ``hermes meet <sub>`` in help order.
_SUBCOMMAND_HELP = (
    ("setup", "Preflight: playwright, chrome/chromium, STT/TTS, auth"),
    ("preflight", "Alias for setup: check playwright, chrome/chromium, STT/TTS, auth"),
    ("install", "Install prerequisites (Python dependencies, Chromium, platform audio tools)"),
    ("auth", "Sign in to Google and save session state"),
    ("join", "Join a Meet URL"),
    ("status", "Print current Meet bot state"),
    ("transcript", "Print the scraped/transcribed dialogue"),
    ("screens", "List or snapshot captured screen-share keyframes"),
    ("say", "Speak text aloud in an active meeting via TeraTTS v2"),
    ("dialogue", "Enable/disable continuous real-time voice dialogue mode on active call"),
    ("stop", "Leave the current meeting"),
    ("leave", "Alias for stop: leave the current meeting"),
    ("node", "Manage remote meet node hosts (run/list/approve/remove/status/ping)"))


def register_cli(subparser: argparse.ArgumentParser) -> None:
    """Build the ``hermes meet`` argparse tree (called at plugin load time)."""
    subs = subparser.add_subparsers(dest="meet_command")
    p = {name: subs.add_parser(name, help=help_) for name, help_ in _SUBCOMMAND_HELP}
    p["install"].add_argument("--realtime", action="store_true",
                              help="Also install legacy OS virtual-cable tools (not needed for default WebAudio TeraTTS mode).")
    p["install"].add_argument("--yes", "-y", action="store_true",
                              help="Answer yes to all prompts.")
    p["join"].add_argument("url", help="https://meet.google.com/...")
    p["join"].add_argument("--guest-name", default="Hermes Agent")
    p["join"].add_argument("--duration", default=None, help="e.g. 30m, 2h, 90s")
    p["join"].add_argument("--headed", action="store_true", help="show browser")
    p["join"].add_argument("--mode", choices=("transcribe", "realtime"), default="transcribe",
                           help="transcribe (default) or realtime (enable live voice dialogue)")
    p["join"].add_argument("--dialogue", "--auto-reply", dest="auto_reply", action="store_true",
                           help="Start in continuous real-time voice dialogue mode")
    p["join"].add_argument("--dialogue-prompt", default=None,
                           help="Custom persona/instructions for voice dialogue")
    p["join"].add_argument("--guest", action="store_true",
                           help="Force guest join even if saved Google auth exists")
    p["join"].add_argument("--node", default=None,
                           help="remote node name, or 'auto' to use the sole registered node")
    p["transcript"].add_argument("--last", type=int, default=None)
    p["transcript"].add_argument("--format", choices=("dialogue", "markdown", "segments"), default="dialogue")
    p["transcript"].add_argument("--speaker", default=None)
    p["screens"].add_argument("--last", type=int, default=None)
    p["screens"].add_argument("--all", dest="include_reused", action="store_true", help="Include slide revisit events")
    p["screens"].add_argument("--capture-now", action="store_true", help="Force immediate snapshot of active presentation")
    p["say"].add_argument("text", help="what to say")
    p["say"].add_argument("--voice", default=None,
                          help="TTS voice (TeraTTS: ru_m5 [default], ru_f1, ru_f2, ru_m1; Silero: aidar, eugene, xenia)")
    p["say"].add_argument("--wait-finish", action="store_true", help="Wait until speech finishes playing")
    p["say"].add_argument("--node", default=None)
    p["dialogue"].add_argument("mode", choices=("on", "off"), help="Turn continuous voice dialogue on or off")
    p["dialogue"].add_argument("--prompt", default=None, help="Optional custom persona/context instructions")
    p["dialogue"].add_argument("--voice", default=None, help="Optional TTS voice override (e.g. ru_m5, ru_f1)")
    p["dialogue"].add_argument("--model", default=None, help="Optional fast LLM model override")
    _register_node_cli(p["node"])
    subparser.set_defaults(func=meet_command)


_DISPATCH = {
    "setup": lambda a: _cmd_setup(),
    "preflight": lambda a: _cmd_setup(),
    "install": lambda a: _cmd_install(realtime=bool(a.realtime), assume_yes=bool(a.yes)),
    "auth": lambda a: _cmd_auth(),
    "join": lambda a: _cmd_join(
        url=a.url, guest_name=a.guest_name, duration=a.duration, headed=a.headed,
        mode=a.mode, node=a.node,
        auto_reply=True if bool(getattr(a, "auto_reply", False)) else None,
        dialogue_prompt=getattr(a, "dialogue_prompt", None),
        force_guest=bool(getattr(a, "guest", False)),
    ),
    "status": lambda a: _print_result(pm.status()),
    "transcript": lambda a: _cmd_transcript(
        last=a.last, fmt=getattr(a, "format", "dialogue"), speaker=getattr(a, "speaker", None),
    ),
    "screens": lambda a: _print_result(pm.screens(
        last=a.last,
        unique_only=not bool(getattr(a, "include_reused", False)),
        capture_now=bool(getattr(a, "capture_now", False)),
    )),
    "say": lambda a: _cmd_say(
        text=a.text, node=a.node, voice=getattr(a, "voice", None),
        wait_finish=bool(getattr(a, "wait_finish", False)),
    ),
    "dialogue": lambda a: _cmd_dialogue(a),
    "stop": lambda a: _print_result(pm.stop(reason="hermes meet stop")),
    "leave": lambda a: _print_result(pm.stop(reason="hermes meet leave")),
    "node": node_command}


def meet_command(args: argparse.Namespace) -> int:
    sub = args.meet_command
    if not sub:
        print("usage: hermes meet {setup,install,auth,join,status,transcript,say,dialogue,stop,node}")
        return 2
    handler = _DISPATCH.get(sub)
    if handler is None:
        print(f"unknown subcommand: {sub}")
        return 2
    return handler(args)


def _cmd_setup() -> int:
    print("google_meet preflight\n---------------------")
    system = platform.system()
    system_ok = system in {"Linux", "Darwin", "Windows"}
    print(f"  platform       : {system}  [{'ok' if system_ok else 'unsupported'}]")
    pw_ok = importlib.util.find_spec("playwright") is not None
    print("  playwright     : " + ("installed" if pw_ok else "NOT installed — run: hermes meet install"))
    chromium_ok, chromium_msg = False, "unknown"
    if pw_ok:
        try:
            exe = _resolve_browser_executable()
            if not exe:
                from playwright.sync_api import sync_playwright
                with sync_playwright() as p:
                    exe = chromium_executable() or p.chromium.executable_path
            chromium_ok = bool(exe and Path(exe).exists())
            chromium_msg = f"ok ({exe})" if chromium_ok else "not installed — run: hermes meet install"
        except Exception as e:
            chromium_msg = f"probe failed: {e}"
    print(f"  chromium       : {chromium_msg}")
    print(f"  stt backend    : {_probe_local_stt()}")
    print(f"  tts backend    : {_probe_local_tts()}")
    auth_path = _auth_state_path()
    print("  google auth    : " + _describe_saved_auth(auth_path))
    print()
    all_ok = system_ok and pw_ok and chromium_ok
    print("ready. Join a meeting:  hermes meet join https://meet.google.com/abc-defg-hij" if all_ok
          else "not ready yet — fix the items above.")
    return 0 if all_ok else 1


def _cmd_install(*, realtime: bool, assume_yes: bool) -> int:
    """PM dependencies + Chromium; ``--realtime`` adds platform audio tools.
    Prompts before system package-manager invocations unless ``--yes``."""
    system = platform.system()
    if system not in {"Linux", "Darwin", "Windows"}:
        print(f"google_meet install: {system} is not supported (linux/macos/windows only)")
        return 1

    def _install_pkgs(prompt: str, cmd: list[str], fail_msg: str) -> None:
        """Confirm (unless --yes) then run a package-manager command, reporting failure."""
        try:
            ok = assume_yes or input(f"{prompt} [y/N] ").strip().lower() in {"y", "yes"}
        except EOFError:
            ok = False
        if not ok:
            print("  skipped (you can run it manually later)")
            return
        print(f"  $ {' '.join(cmd)}")
        # sudo/brew may prompt on the tty; the user explicitly confirmed above.
        if subprocess.run(cmd, check=False, stdin=None).returncode != 0:
            print(fail_msg)

    print("google_meet install\n-------------------")
    print("\n[1/3] Python dependencies (installed with the plugin)")
    missing = [name for name in ("playwright", "websockets") if importlib.util.find_spec(name) is None]
    if missing:
        print(f"  missing: {', '.join(missing)} — run: hermes pm repair, then restart Hermes")
        return 1
    print("  ok")
    print("\n[2/3] PM-managed Chromium")
    import pm as package_manager
    try:
        package_manager.ensure("chromium", explicit=True)
    except Exception as exc:
        print(f"  Chromium install failed: {exc}")
        return 1
    if not realtime:
        print("\n[3/3] skipped (pass --realtime to install audio tooling too)")
    else:
        print("\n[3/3] realtime audio deps")
        if system == "Linux":
            if shutil.which("paplay") and shutil.which("pactl"):
                print("  pulseaudio-utils already installed.")
            else:
                _install_pkgs("  install pulseaudio-utils with apt-get, as root?",
                              ["sudo", "apt-get", "install", "-y", "pulseaudio-utils"],
                              "  apt install failed — install pulseaudio-utils manually")
        elif system == "Darwin":
            try:
                have_bh = "BlackHole" in subprocess.check_output(
                    ["system_profiler", "SPAudioDataType"], text=True, encoding='utf-8', errors='replace',
                    stdin=subprocess.DEVNULL)
            except Exception:
                have_bh = False
            needs = [pkg for pkg, have in (("blackhole-2ch", have_bh), ("ffmpeg", shutil.which("ffmpeg"))) if not have]
            if not needs:
                print("  BlackHole and ffmpeg already installed.")
            elif not shutil.which("brew"):
                print("  missing: " + ", ".join(needs) + "\n"
                      "  install Homebrew first (https://brew.sh) or install the packages manually.")
            else:
                _install_pkgs(f"  install via brew: {' '.join(needs)}?", ["brew", "install", *needs],
                              "  brew install failed — install them manually")
            print("\n  NOTE: macOS does not auto-route audio. Open\n    System Settings → Sound → "
                  "Input\n  and select 'BlackHole 2ch' before starting a realtime meeting.\n  "
                  "hermes will not switch your default input for you.")
        elif system == "Windows":
            from .audio_bridge import _list_windows_waveout_devices
            devs = _list_windows_waveout_devices()
            have_vb = any(any(k in name.lower() for k in ("cable input", "vb-audio", "voicemeeter", "virtual"))
                          for _, name in devs)
            if have_vb:
                print("  Virtual audio playback device already installed.")
            elif shutil.which("winget"):
                _install_pkgs(
                    "  install VB-Audio Virtual Cable via winget?",
                    ["winget", "install", "--id", "VB-Audio.Cable", "-e", "--accept-package-agreements",
                     "--accept-source-agreements"],
                    "  winget install failed — install VB-Cable manually from https://vb-audio.com/Cable/",
                )
            else:
                print("  missing VB-Audio Virtual Cable — download from https://vb-audio.com/Cable/")
            print("\n  NOTE: Windows does not auto-switch your default microphone. Before starting a\n"
                  "  realtime meeting, select 'CABLE Output (VB-Audio Virtual Cable)' as Input in\n"
                  "  Windows Sound Settings (transcribe mode works without any virtual cable).")
    print("\ndone. verify with: hermes meet setup")
    return 0


def _pick_free_port() -> int:
    import socket
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _wait_cdp_ready(port: int, timeout: float = 12.0) -> bool:
    import time
    deadline = time.time() + timeout
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    url = f"http://127.0.0.1:{port}/json/version"
    while time.time() < deadline:
        try:
            with opener.open(url, timeout=1.0) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(0.2)
    return False


def _cmd_auth() -> int:
    """Open native Chrome (no Playwright automation flag so Google never blocks sign-in),
    let the user sign into Google, then export storage_state via CDP."""
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("playwright is not installed. Run: hermes meet install")
        return 1
    path = _auth_state_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    profile_dir = path.parent / "chrome-profile"
    profile_dir.mkdir(parents=True, exist_ok=True)
    exe = _resolve_browser_executable() or chromium_executable()
    print("opening Chrome — sign in to Google, then return here and press Enter.\n"
          f"saving storage state to: {path}")
    proc = None
    try:
        if exe and Path(exe).is_file():
            port = _pick_free_port()
            proc = subprocess.Popen(
                [
                    str(exe),
                    f"--remote-debugging-port={port}",
                    f"--user-data-dir={profile_dir}",
                    "--no-first-run",
                    "--no-default-browser-check",
                    "https://accounts.google.com/",
                ],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            if _wait_cdp_ready(port, timeout=12.0):
                with contextlib.suppress(EOFError):
                    input("press Enter after you've signed in ... ")
                with sync_playwright() as pw:
                    browser = pw.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
                    contexts = browser.contexts
                    if not contexts:
                        raise RuntimeError("Chrome CDP returned no browser contexts")
                    atomic_json_write(path, contexts[0].storage_state(), mode=0o600)
                    browser.close()
                with contextlib.suppress(Exception):
                    proc.terminate()
                print("saved. you can now run: hermes meet join <url>")
                return 0
            with contextlib.suppress(Exception):
                proc.terminate()
            proc = None

        with sync_playwright() as pw:
            launch_kw = {"headless": False, "ignore_default_args": ["--enable-automation"]}
            if exe:
                launch_kw["executable_path"] = exe
            else:
                launch_kw["channel"] = "chromium"
            browser = pw.chromium.launch(**launch_kw)
            context = browser.new_context()
            context.new_page().goto("https://accounts.google.com/", wait_until="domcontentloaded")
            with contextlib.suppress(EOFError):
                input("press Enter after you've signed in ... ")
            atomic_json_write(path, context.storage_state(), mode=0o600)
            browser.close()
    except Exception as e:
        if proc is not None:
            with contextlib.suppress(Exception):
                proc.terminate()
        print(f"auth failed: {e}")
        return 1
    print("saved. you can now run: hermes meet join <url>")
    return 0


def _print_result(res: dict) -> int:
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0 if res.get("ok") else 1


def _remote(node: str, op: str, call) -> int:
    """Run *call(client)* against the registered node *node* and print the result."""
    try:
        client, name = resolve_node(node)
    except ImportError as e:
        print(f"node module unavailable: {e}")
        return 1
    if client is None:
        print(f"no registered node matches {node!r}")
        return 1
    try:
        res = call(client)
    except Exception as e:
        print(f"remote {op} failed: {e}")
        return 1
    return _print_result({"node": name, **res})


def _cmd_join(url: str, *, guest_name: str, duration: Optional[str], headed: bool,
              mode: str = "transcribe", node: Optional[str] = None,
              auto_reply: Optional[bool] = None, dialogue_prompt: Optional[str] = None,
              force_guest: bool = False) -> int:
    if not _is_safe_meet_url(url):
        print(f"refusing: not a meet.google.com URL: {url}")
        return 2
    if node:
        return _remote(node, "start_bot", lambda c: c.start_bot(
            url=url, guest_name=guest_name, duration=duration, headed=headed, mode=mode))
    auth = _auth_state_path()
    use_auth = (not force_guest) and auth.is_file()
    return _print_result(pm.start(
        url=url, headed=headed, guest_name=guest_name, duration=duration,
        auth_state=str(auth) if use_auth else None, mode=mode,
        auto_reply=auto_reply, dialogue_prompt=dialogue_prompt,
    ))


def _cmd_say(text: str, node: Optional[str] = None, *, voice: Optional[str] = None,
             wait_finish: bool = False) -> int:
    if not (text or "").strip():
        print("refusing: empty text")
        return 2
    if node:
        return _remote(node, "say", lambda c: c.say(text))
    return _print_result(pm.say(text, voice=voice, wait_finish=wait_finish))


def _cmd_dialogue(args: argparse.Namespace) -> int:
    res = pm.set_dialogue(
        enabled=(args.mode == "on"),
        system_prompt=getattr(args, "prompt", None),
        voice=getattr(args, "voice", None),
        model=getattr(args, "model", None),
    )
    return _print_result(res)


def _cmd_transcript(last: Optional[int], *, fmt: str = "dialogue", speaker: Optional[str] = None) -> int:
    res = pm.transcript(last=last, fmt=fmt, speaker=speaker)
    if not res.get("ok"):
        return _print_result(res)
    if fmt == "markdown":
        print(res.get("markdown", ""))
    elif fmt == "segments":
        print(json.dumps(res.get("segments", []), ensure_ascii=False, indent=2))
    else:
        for ln in res.get("lines", []):
            print(ln)
    return 0


if __name__ == "__main__":  # pragma: no cover
    parser = argparse.ArgumentParser(prog="hermes meet")
    register_cli(parser)
    sys.exit(meet_command(parser.parse_args()))
