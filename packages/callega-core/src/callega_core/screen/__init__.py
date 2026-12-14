"""Event-driven screen-share capture, 64-bit dHash dedup, WebP ring-buffer, and Tier-1 digest."""

from .capture import (
    ScreenShareArchive,
    atomic_write_json,
    build_screen_capture_js,
    compute_dhash64_from_image,
    hamming_distance_hex,
    read_screen_frames,
)

__all__ = [
    "ScreenShareArchive",
    "atomic_write_json",
    "build_screen_capture_js",
    "compute_dhash64_from_image",
    "hamming_distance_hex",
    "read_screen_frames",
]
