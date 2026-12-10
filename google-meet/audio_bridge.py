"""Virtual audio bridge for feeding generated speech into Chrome's mic.

Linux: pactl creates a null-sink plus a virtual source on the sink's monitor; callers set
``PULSE_SOURCE=<source_name>`` in Chrome's env. macOS: verifies BlackHole 2ch is installed.
Windows: verifies a virtual audio playback device (e.g. VB-Cable 'CABLE Input') via WinMM.
"""

from __future__ import annotations

import contextlib
import ctypes
import os
import platform
import subprocess
from typing import Optional


_BLACKHOLE_DEVICE = "BlackHole 2ch"
_SUBPROCESS_TIMEOUT_S = 15.0


class _WAVEOUTCAPSW(ctypes.Structure):
    _fields_ = [
        ("wMid", ctypes.c_ushort),
        ("wPid", ctypes.c_ushort),
        ("vDriverVersion", ctypes.c_uint),
        ("szPname", ctypes.c_wchar * 32),
        ("dwFormats", ctypes.c_uint),
        ("wChannels", ctypes.c_ushort),
        ("wReserved1", ctypes.c_ushort),
        ("dwSupport", ctypes.c_uint),
    ]


def _list_windows_waveout_devices() -> list[tuple[int, str]]:
    """Enumerate Windows waveOut playback devices as ``[(device_id, name), ...]`` via winmm.dll."""
    winmm = getattr(getattr(ctypes, "windll", None), "winmm", None)
    if winmm is None:
        return []
    count = int(winmm.waveOutGetNumDevs())
    devices: list[tuple[int, str]] = []
    for idx in range(count):
        caps = _WAVEOUTCAPSW()
        if winmm.waveOutGetDevCapsW(idx, ctypes.byref(caps), ctypes.sizeof(caps)) == 0:
            name = (caps.szPname or "").strip()
            if name:
                devices.append((idx, name))
    return devices


def _pactl(*args: str, check: bool, timeout: float = _SUBPROCESS_TIMEOUT_S) -> subprocess.CompletedProcess:
    return subprocess.run(["pactl", *args], check=check, capture_output=True, text=True, encoding='utf-8',
                          errors='replace', stdin=subprocess.DEVNULL, timeout=timeout)


class AudioBridge:
    """Virtual audio device for Chrome fake-mic input: ``setup()`` before launch, ``teardown()`` after."""

    def __init__(self, name_prefix: str = "hermes_meet") -> None:
        self._name_prefix = name_prefix
        self._platform: Optional[str] = None
        self._device_name: Optional[str] = None
        self._write_target: Optional[str] = None
        self._module_ids: list[int] = []

    def _ready(self, value: Optional[str]) -> str:
        if not value:
            raise RuntimeError("AudioBridge not set up yet")
        return value

    device_name = property(lambda self: self._ready(self._device_name))
    write_target = property(lambda self: self._ready(self._write_target))

    def setup(self) -> dict:
        """Provision the device; raises RuntimeError on unsupported platforms or missing tools."""
        system = platform.system()
        impl = {
            "Linux": self._setup_linux,
            "Darwin": self._setup_darwin,
            "Windows": self._setup_windows,
        }.get(system)
        if impl is None:
            raise RuntimeError(f"unsupported platform: {system}")
        return impl()

    def teardown(self) -> None:
        """Release the virtual audio device. Idempotent; never raises."""
        for mod_id in reversed(self._module_ids):  # linux only; virtual-source before null-sink
            with contextlib.suppress(Exception):
                _pactl("unload-module", str(mod_id), check=False)
        self._module_ids = []

    def _finish(self, tag: str, device: str, write_target: str, module_ids: list[int]) -> dict:
        self._platform = tag
        self._device_name = device
        self._write_target = write_target
        self._module_ids = module_ids
        return {"platform": tag, "device_name": device, "sample_rate": 48000, "channels": 2,
                "module_ids": list(module_ids), "write_target": write_target}

    def _setup_linux(self) -> dict:
        sink_name = f"{self._name_prefix}_sink"
        src_name = f"{self._name_prefix}_src"
        try:
            sink_out = _pactl(
                "load-module", "module-null-sink", f"sink_name={sink_name}",
                "sink_properties=device.description=HermesMeetSink", check=True)
        except FileNotFoundError as exc:
            raise RuntimeError("pactl not found — install PulseAudio/pipewire-pulse") from exc
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError("pactl load-module null-sink timed out") from exc
        except subprocess.CalledProcessError as exc:
            raise RuntimeError(f"pactl load-module null-sink failed: {exc.stderr or exc}") from exc
        sink_mod_id = self._parse_module_id(sink_out.stdout)
        try:
            src_out = _pactl(
                "load-module", "module-virtual-source", f"source_name={src_name}",
                f"master={sink_name}.monitor", check=True)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
            # Roll back the null-sink we just created so we don't leak it.
            with contextlib.suppress(subprocess.TimeoutExpired):
                _pactl("unload-module", str(sink_mod_id), check=False)
            detail = "timed out" if isinstance(exc, subprocess.TimeoutExpired) else f"failed: {exc.stderr or exc}"
            raise RuntimeError(f"pactl load-module virtual-source {detail}") from exc
        return self._finish("linux", src_name, sink_name, [sink_mod_id, self._parse_module_id(src_out.stdout)])

    def _setup_darwin(self) -> dict:
        try:
            out = subprocess.check_output(["system_profiler", "SPAudioDataType"], text=True, encoding='utf-8',
                                          errors='replace', stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                          timeout=_SUBPROCESS_TIMEOUT_S)
        except FileNotFoundError as exc:
            raise RuntimeError("system_profiler not found (macOS-only command)") from exc
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError("system_profiler timed out") from exc
        except subprocess.CalledProcessError as exc:
            raise RuntimeError(f"system_profiler failed: {exc.output}") from exc
        if "BlackHole" not in out:
            raise RuntimeError("BlackHole virtual audio device not installed. "
                               "Install via: brew install blackhole-2ch")
        return self._finish("darwin", _BLACKHOLE_DEVICE, _BLACKHOLE_DEVICE, [])

    def _setup_windows(self) -> dict:
        preferred = os.environ.get("HERMES_MEET_AUDIO_DEVICE", "").strip()
        devices = _list_windows_waveout_devices()
        if preferred:
            needle = preferred.lower()
            match = next(((idx, name) for idx, name in devices if needle in name.lower()), None)
        else:
            keywords = ("cable input", "vb-audio", "voicemeeter", "virtual")
            match = next(
                ((idx, name) for idx, name in devices if any(k in name.lower() for k in keywords)),
                None,
            )
        if match is None:
            raise RuntimeError(
                "Virtual audio device (VB-Cable 'CABLE Input') not installed. "
                "Install via: winget install VB-Audio.Cable"
            )
        idx, dev_name = match
        return self._finish("windows", dev_name, f"{idx}:{dev_name}", [])

    @staticmethod
    def _parse_module_id(stdout: str) -> int:
        """pactl load-module prints the new module ID as the last token of its first line."""
        text = (stdout or "").strip()
        if not text:
            raise RuntimeError("pactl load-module returned empty stdout")
        token = text.splitlines()[0].strip().split()[-1]
        try:
            return int(token)
        except ValueError as exc:
            raise RuntimeError(f"could not parse pactl module id from: {stdout!r}") from exc
