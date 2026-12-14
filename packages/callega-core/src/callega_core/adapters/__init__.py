"""Platform adapters and default registry for Callega Core."""

from .base import AdapterCapabilities, AdapterRegistry, PlatformAdapter
from .google_meet import GoogleMeetAdapter, MEET_URL_RE
from .yandex_telemost import TELEMOST_URL_RE, YandexTelemostAdapter


def default_registry() -> AdapterRegistry:
    """Create an ``AdapterRegistry`` pre-populated with verified adapters."""
    reg = AdapterRegistry()
    reg.register(GoogleMeetAdapter())
    reg.register(YandexTelemostAdapter())
    return reg


__all__ = [
    "AdapterCapabilities",
    "AdapterRegistry",
    "GoogleMeetAdapter",
    "MEET_URL_RE",
    "PlatformAdapter",
    "TELEMOST_URL_RE",
    "YandexTelemostAdapter",
    "default_registry",
]
