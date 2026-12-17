"""PlatformAdapter ABC and AdapterRegistry for Callega meeting platforms."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

from ..models import PlatformId


@dataclass(frozen=True)
class AdapterCapabilities:
    per_speaker_audio: bool = True
    driverless_mic: bool = True
    driverless_camera_avatar: bool = False
    screen_share_capture: bool = True
    dom_captions_fallback: bool = False
    supports_saved_auth: bool = True
    requires_system_chrome: bool = False


class PlatformAdapter(ABC):
    """Abstract base class for conference platform adapters."""

    platform_id: PlatformId
    display_name: str
    capabilities: AdapterCapabilities

    @abstractmethod
    def matches_url(self, url: str) -> bool:
        """Return True iff *url* belongs to this platform's explicit allowlist."""

    @abstractmethod
    def normalize_url(self, url: str) -> str:
        """Normalize *url* before navigation (e.g. ``?hl=en`` for Google Meet)."""

    @abstractmethod
    def extract_meeting_code(self, url: str) -> str:
        """Extract a deterministic meeting code/id from *url*."""

    @abstractmethod
    def browser_launch_options(self, *, headed: bool, auth_profile_dir: Optional[Path] = None) -> dict[str, Any]:
        """Return Playwright ``chromium.launch`` options preserving headless WebAudio invariants."""

    @abstractmethod
    def build_platform_webrtc_js(
        self,
        bot_guest_name: str,
        *,
        virtual_camera_avatar: bool = True,
        bot_language: str = "ru",
    ) -> str:
        """Return complete pre-navigation WebRTC init-script for this platform."""

    @abstractmethod
    def screen_presenter_selectors(self) -> list[str]:
        """Return platform-specific CSS selectors for screen-share presenter name extraction."""

    @abstractmethod
    async def pre_join_and_admit(
        self,
        page: Any,
        *,
        guest_name: str,
        use_saved_auth: bool = False,
        enable_camera: bool = False,
    ) -> dict[str, Any]:
        """Navigate pre-join screens, mute A/V, fill guest name, and enter the call."""

    @abstractmethod
    async def resolve_call_frame(self, page: Any) -> Any:
        """Return the active call frame (``main_frame`` for Meet, ``/private-join/`` iframe for Telemost)."""

    @abstractmethod
    async def probe_call_state(self, page: Any) -> dict[str, Any]:
        """Return ``{inCall, lobbyWaiting, participantsCount, micMuted, callEnded, errorReason}``."""

    @abstractmethod
    async def set_mic_muted(self, page: Any, muted: bool) -> bool:
        """Mute or unmute the in-call microphone button cleanly."""

    async def set_camera_enabled(self, page: Any, enabled: bool) -> bool:
        """Enable or disable the in-call camera button cleanly (non-abstract default returns False)."""
        return False

    @abstractmethod
    async def leave_call(self, page: Any) -> None:
        """Leave the active call cleanly without clicking wrapper/shell traps."""

    @abstractmethod
    async def run_interactive_auth(self, profile_dir: Path, storage_state_path: Path) -> dict[str, Any]:
        """Run interactive platform login flow and persist ``storage_state.json``."""


class AdapterRegistry:
    """Registry mapping meeting URLs and platform IDs to ``PlatformAdapter`` instances."""

    def __init__(self) -> None:
        self._adapters: dict[str, PlatformAdapter] = {}

    def register(self, adapter: PlatformAdapter) -> None:
        self._adapters[adapter.platform_id] = adapter

    def get(self, platform_id: str) -> Optional[PlatformAdapter]:
        return self._adapters.get(platform_id)

    def list_platforms(self) -> list[str]:
        return list(self._adapters.keys())

    def resolve_for_url(self, url: str) -> Optional[PlatformAdapter]:
        for adapter in self._adapters.values():
            if adapter.matches_url(url):
                return adapter
        return None

    def require_for_url(self, url: str) -> PlatformAdapter:
        adapter = self.resolve_for_url(url)
        if adapter is None:
            raise ValueError(f"Unsupported or disallowed meeting URL: {url!r}")
        return adapter
