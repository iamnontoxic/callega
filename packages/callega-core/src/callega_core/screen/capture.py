"""Event-driven screen-share keyframe capture with 0 FPS idle overhead, 160x90 Luma-Diff, 64-bit dHash, and WebP ring buffer.

Pipeline:
  1. 0 FPS while idle: in-browser detector only samples when a presentation/screen-share <video>
     track is live; Luma-Diff on a reusable 160x90 canvas drops static frames in browser RAM.
  2. Stabilization debounce (~900ms) + 64-bit perceptual dHash across the last 30 unique frames:
     prevents blurry mid-scroll frames and reuses existing frame_id on slide revisits.
  3. Compact bounded WebP ring buffer (max 1920px, quality=80, max 120 unique frames on disk)
     plus Tier-1 compact text digest for live dialogue and proactive summaries.
"""

from __future__ import annotations

import base64
import collections
import contextlib
import io
import json
import threading
import time
from pathlib import Path
from typing import Any, Optional, Sequence

from ..models import ScreenFrame


def atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def build_screen_capture_js(
    *,
    drain_global: str = "__callegaDrainScreens",
    luma_threshold: float = 3.5,
    debounce_ms: int = 900,
    max_wait_ms: int = 3500,
    max_width: int = 1920,
    extra_presenter_selectors: Sequence[str] = (),
) -> str:
    """Return an init-script IIFE that installs an event-driven screen-share sampler on ``window``."""
    selectors_json = json.dumps([s for s in extra_presenter_selectors if s])
    return rf"""(() => {{
  if (window.{drain_global}) return;
  const LUMA_THRESHOLD = {float(luma_threshold):.2f};
  const DEBOUNCE_MS = {int(debounce_ms)};
  const MAX_WAIT_MS = {int(max_wait_ms)};
  const MAX_WIDTH = {int(max_width)};
  const SAMPLE_W = 160;
  const SAMPLE_H = 90;
  const EXTRA_PRESENTER_SELECTORS = {selectors_json};

  const st = {{
    sampleCanvas: null,
    sampleCtx: null,
    fullCanvas: null,
    fullCtx: null,
    lastVideo: null,
    lastLuma: null,
    pendingChangeAt: 0,
    lastMotionAt: 0,
    lastDiff: 0,
    emittedFirst: false,
    active: false,
    presenter: '',
    title: '',
  }};

  function ensureSampleCanvas() {{
    if (!st.sampleCanvas) {{
      const c = document.createElement('canvas');
      c.width = SAMPLE_W;
      c.height = SAMPLE_H;
      st.sampleCanvas = c;
      st.sampleCtx = c.getContext('2d', {{ willReadFrequently: true }});
    }}
    return st.sampleCtx;
  }}

  function ensureFullCanvas(w, h) {{
    if (!st.fullCanvas) {{
      st.fullCanvas = document.createElement('canvas');
      st.fullCtx = st.fullCanvas.getContext('2d');
    }}
    if (st.fullCanvas.width !== w || st.fullCanvas.height !== h) {{
      st.fullCanvas.width = w;
      st.fullCanvas.height = h;
    }}
    return st.fullCtx;
  }}

  function isSelfVideo(v) {{
    try {{
      const st = window.__callegaWebrtcState;
      const so = v && v.srcObject;
      if (so && typeof so.getVideoTracks === 'function') {{
        for (const vt of so.getVideoTracks()) {{
          if (!vt) continue;
          if (vt._callegaVirtualAvatar) return true;
          if (st && st.localTrackIds && st.localTrackIds.has(vt.id)) return true;
          if (String(vt.label || '').toLowerCase().includes('callega virtual camera')) return true;
        }}
      }}
      if (v.closest('[class*="selfView" i], [data-self-name], [data-testid*="self" i]')) return true;
      const aria = (v.getAttribute('aria-label') || '').toLowerCase();
      if (/\b(?:you|вы|my camera|моя камера)\b/.test(aria) || aria.includes('my camera') || aria.includes('моя камера')) return true;
    }} catch (_e) {{}}
    return false;
  }}

  function extractPresenter(v) {{
    try {{
      let el = v;
      for (let depth = 0; el && depth < 7; depth += 1, el = el.parentElement) {{
        const ds = (el.getAttribute && (el.getAttribute('data-presenter') || el.getAttribute('data-participant-name'))) || '';
        if (ds && ds.trim()) return ds.trim();
        for (const sel of EXTRA_PRESENTER_SELECTORS) {{
          const node = el.querySelector && el.querySelector(sel);
          if (node && node.textContent && node.textContent.trim()) {{
            return node.textContent.trim();
          }}
        }}
        const aria = (el.getAttribute && el.getAttribute('aria-label')) || '';
        if (aria && /(?:present|screen|презентац|экран|демонстрац)/i.test(aria)) {{
          const cleaned = aria.replace(/\s*\((?:presentation|presenting|презентация)\)\s*/ig, '').trim();
          if (cleaned && cleaned.length <= 80) return cleaned;
        }}
      }}
    }} catch (_e) {{}}
    return 'Screen Share';
  }}

  function scorePresentationVideo(v) {{
    if (!v || v.readyState < 2) return 0;
    const vw = v.videoWidth || 0;
    const vh = v.videoHeight || 0;
    if (vw < 320 || vh < 180) return 0;
    if (isSelfVideo(v)) return 0;

    let score = 0;
    if (v.dataset && (v.dataset.callegaScreen === '1' || v.dataset.hermesScreen === '1' || v.dataset.screenShare === '1')) {{
      score += 200;
    }}
    try {{
      const stream = v.srcObject;
      if (stream && typeof stream.getVideoTracks === 'function') {{
        const vt = stream.getVideoTracks()[0];
        if (vt && vt.readyState === 'live') {{
          const hint = (vt.contentHint || '').toLowerCase();
          const label = (vt.label || '').toLowerCase();
          const settings = (typeof vt.getSettings === 'function' ? vt.getSettings() : null) || {{}};
          if (settings.displaySurface) score += 160;
          if (hint === 'detail' || hint === 'text') score += 120;
          if (/(?:screen|window|tab|monitor|display|presentation|desktop|экран|презентац)/i.test(label)) score += 140;
        }}
      }}
    }} catch (_e) {{}}

    try {{
      let el = v;
      for (let depth = 0; el && depth < 6; depth += 1, el = el.parentElement) {{
        const tid = (el.getAttribute && (el.getAttribute('data-testid') || el.getAttribute('data-test-id'))) || '';
        const cls = typeof el.className === 'string' ? el.className : '';
        const aria = (el.getAttribute && el.getAttribute('aria-label')) || '';
        if (el.getAttribute && (el.getAttribute('data-is-presenting') === 'true' || el.getAttribute('data-presentation-id'))) {{
          score += 150;
          break;
        }}
        if (/(?:screen[-_]?share|presentation|screenshare|sharing|desktop)/i.test(tid + ' ' + cls)) {{
          score += 140;
          break;
        }}
        if (/(?:is presenting|presenting|presentation|screen|демонстрирует|демонстрац|экран|презентация)/i.test(aria)) {{
          score += 120;
          break;
        }}
      }}
    }} catch (_e) {{}}

    const rect = v.getBoundingClientRect ? v.getBoundingClientRect() : {{ width: 0, height: 0 }};
    const visible = rect.width >= 260 && rect.height >= 150;
    if (score > 0 && (visible || (v.dataset && (v.dataset.callegaScreen === '1' || v.dataset.hermesScreen === '1')))) {{
      return score + Math.min(50, Math.floor((vw * vh) / 50000));
    }}
    if (visible && vw >= 640 && vh >= 360 && rect.width >= 320 && rect.height >= 180 && (vw / vh) >= 1.35) {{
      return 60 + Math.min(40, Math.floor((rect.width * rect.height) / 25000));
    }}
    return 0;
  }}

  function findPresentationVideo() {{
    const videos = Array.from(document.querySelectorAll('video'));
    let best = null;
    let bestScore = 0;
    for (const v of videos) {{
      const sc = scorePresentationVideo(v);
      if (sc > bestScore) {{
        bestScore = sc;
        best = v;
      }}
    }}
    return best;
  }}

  function sampleLuma(v) {{
    const ctx = ensureSampleCanvas();
    if (!ctx) return null;
    try {{
      ctx.drawImage(v, 0, 0, SAMPLE_W, SAMPLE_H);
      const data = ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
      const luma = new Uint8Array(SAMPLE_W * SAMPLE_H);
      for (let i = 0, j = 0; i < data.length; i += 4, j += 1) {{
        luma[j] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
      }}
      return luma;
    }} catch (_e) {{
      return null;
    }}
  }}

  function meanAbsDiff(a, b) {{
    if (!a || !b || a.length !== b.length) return 255.0;
    let sum = 0;
    for (let i = 0; i < a.length; i += 1) {{
      const d = a[i] - b[i];
      sum += d < 0 ? -d : d;
    }}
    return sum / a.length;
  }}

  function captureFullDataUrl(v) {{
    const vw = v.videoWidth || 0;
    const vh = v.videoHeight || 0;
    if (!vw || !vh) return null;
    const scale = vw > MAX_WIDTH ? (MAX_WIDTH / vw) : 1.0;
    const tw = Math.max(16, Math.round(vw * scale));
    const th = Math.max(16, Math.round(vh * scale));
    const ctx = ensureFullCanvas(tw, th);
    if (!ctx) return null;
    try {{
      ctx.drawImage(v, 0, 0, tw, th);
      return {{ dataUrl: st.fullCanvas.toDataURL('image/jpeg', 0.86), width: tw, height: th }};
    }} catch (_e) {{
      return null;
    }}
  }}

  function resetState() {{
    st.lastVideo = null;
    st.lastLuma = null;
    st.pendingChangeAt = 0;
    st.lastMotionAt = 0;
    st.lastDiff = 0;
    st.emittedFirst = false;
    st.active = false;
    st.presenter = '';
    st.title = '';
  }}

  window.{drain_global} = (opts) => {{
    const force = Boolean(opts && opts.force);
    const v = findPresentationVideo();
    if (!v) {{
      resetState();
      return {{ active: false, frames: [], presenter: '' }};
    }}
    const now = Date.now();
    if (st.lastVideo !== v) {{
      resetState();
      st.lastVideo = v;
    }}
    st.active = true;
    st.presenter = extractPresenter(v);
    st.title = (v.getAttribute && (v.getAttribute('title') || v.getAttribute('data-slide-title'))) || '';

    const luma = sampleLuma(v);
    if (!luma) {{
      return {{ active: true, frames: [], presenter: st.presenter }};
    }}
    const diff = st.lastLuma ? meanAbsDiff(luma, st.lastLuma) : 255.0;
    st.lastLuma = luma;

    let shouldCapture = false;
    if (force || !st.emittedFirst) {{
      shouldCapture = true;
      st.emittedFirst = true;
      st.pendingChangeAt = 0;
      st.lastMotionAt = 0;
      st.lastDiff = diff;
    }} else if (diff >= LUMA_THRESHOLD) {{
      if (!st.pendingChangeAt) st.pendingChangeAt = now;
      st.lastMotionAt = now;
      st.lastDiff = diff;
      if ((now - st.pendingChangeAt) >= MAX_WAIT_MS) {{
        shouldCapture = true;
        st.pendingChangeAt = 0;
      }}
    }} else if (st.pendingChangeAt > 0 && (now - st.lastMotionAt) >= DEBOUNCE_MS) {{
      shouldCapture = true;
      st.pendingChangeAt = 0;
    }}

    const frames = [];
    if (shouldCapture) {{
      const shot = captureFullDataUrl(v);
      if (shot && shot.dataUrl) {{
        frames.push({{
          dataUrl: shot.dataUrl,
          width: shot.width,
          height: shot.height,
          presenter: st.presenter,
          title: st.title,
          tsMs: now,
          lumaDiff: Math.round(st.lastDiff * 100) / 100,
        }});
      }}
    }}
    return {{ active: true, presenter: st.presenter, frames }};
  }};
}})();
"""


def _decode_image_bytes(raw: bytes | str) -> bytes:
    if isinstance(raw, (bytes, bytearray)):
        return bytes(raw)
    text = (raw or "").strip()
    if text.startswith("data:") and "," in text:
        text = text.split(",", 1)[1]
    return base64.b64decode(text)


def compute_dhash64_from_image(img: Any) -> str:
    """Compute a 64-bit horizontal difference hash (dHash) as a 16-char lowercase hex string."""
    from PIL import Image

    resample = getattr(getattr(Image, "Resampling", Image), "BILINEAR", 2)
    gray = img.convert("L").resize((9, 8), resample)
    pixels = gray.tobytes()
    bits = 0
    for row in range(8):
        base = row * 9
        for col in range(8):
            bits = (bits << 1) | (1 if pixels[base + col] > pixels[base + col + 1] else 0)
    return f"{bits:016x}"


def hamming_distance_hex(h1: str, h2: str) -> int:
    """Hamming distance between two 16-char hex 64-bit hashes."""
    if not h1 or not h2:
        return 64
    return (int(h1, 16) ^ int(h2, 16)).bit_count()


class ScreenShareArchive:
    """Deduplicated, bounded WebP keyframe archive for live meeting screen shares."""

    def __init__(
        self,
        out_dir: Path,
        *,
        max_width: int = 1920,
        webp_quality: int = 80,
        dhash_threshold: int = 6,
        dedup_window: int = 30,
        max_stored_frames: int = 120,
        max_frames_per_minute: int = 20,
    ) -> None:
        self.screens_dir = Path(out_dir) / "screens"
        self.index_path = self.screens_dir / "index.jsonl"
        self.latest_path = self.screens_dir / "latest.json"
        self.max_width = max(320, int(max_width))
        self.webp_quality = max(40, min(95, int(webp_quality)))
        self.dhash_threshold = max(0, int(dhash_threshold))
        self.dedup_window = max(5, int(dedup_window))
        self.max_stored_frames = max(10, int(max_stored_frames))
        self.max_frames_per_minute = max(1, int(max_frames_per_minute))

        self._lock = threading.Lock()
        self._active = False
        self._presenter = ""
        self._seq = 0
        self._event_count = 0
        self._recent_unique: collections.deque[dict[str, Any]] = collections.deque(maxlen=self.dedup_window)
        self._stored_unique: collections.deque[dict[str, Any]] = collections.deque()
        self._save_timestamps: collections.deque[float] = collections.deque()
        self._latest_event: Optional[dict[str, Any]] = None
        self._recent_events: collections.deque[dict[str, Any]] = collections.deque(maxlen=30)

    def set_active(self, active: bool, presenter: str = "") -> None:
        with self._lock:
            self._active = bool(active)
            if presenter:
                self._presenter = presenter.strip()
            elif not active:
                self._presenter = ""

    def ingest_frame(
        self,
        data: bytes | str,
        *,
        presenter: str = "",
        title: str = "",
        ts_ms: Optional[int] = None,
        luma_diff: Optional[float] = None,
    ) -> dict[str, Any]:
        """Process one candidate keyframe: compute dHash, dedupe revisits, save compact WebP."""
        raw_bytes = _decode_image_bytes(data)
        if not raw_bytes:
            return {"ok": False, "error": "empty image payload"}

        now_s = time.time()
        eff_ts_ms = int(ts_ms) if ts_ms else int(now_s * 1000)
        clean_presenter = (presenter or self._presenter or "Screen Share").strip()
        clean_title = (title or "").strip()

        from PIL import Image

        with Image.open(io.BytesIO(raw_bytes)) as opened:
            img = opened.convert("RGB")
            if img.width > self.max_width:
                new_h = max(16, int(round(img.height * (self.max_width / float(img.width)))))
                resample = getattr(getattr(Image, "Resampling", Image), "LANCZOS", 1)
                img = img.resize((self.max_width, new_h), resample)
            width, height = img.size
            dhash = compute_dhash64_from_image(img)

            with self._lock:
                self._active = True
                self._presenter = clean_presenter
                matched: Optional[dict[str, Any]] = None
                for prev in reversed(self._recent_unique):
                    if hamming_distance_hex(dhash, str(prev.get("dhash") or "")) <= self.dhash_threshold:
                        matched = prev
                        break

                if matched is not None:
                    self._event_count += 1
                    time_str = time.strftime("%H:%M:%S", time.localtime(eff_ts_ms / 1000.0))
                    ev = {
                        "eventSeq": self._event_count,
                        "frameId": matched["frameId"],
                        "reused": True,
                        "reusedOf": matched["frameId"],
                        "tsMs": eff_ts_ms,
                        "timeStr": time_str,
                        "presenter": clean_presenter,
                        "title": clean_title or matched.get("title", ""),
                        "width": int(matched.get("width") or width),
                        "height": int(matched.get("height") or height),
                        "dhash": dhash,
                        "path": matched["path"],
                        "lumaDiff": luma_diff,
                    }
                    ev["digest"] = self._format_tier1(ev)
                    self._latest_event = ev
                    self._recent_events.append(ev)
                    self._append_index_locked(ev)
                    return {"ok": True, "saved": False, "reused": True, **ev}

                while self._save_timestamps and (now_s - self._save_timestamps[0]) > 60.0:
                    self._save_timestamps.popleft()
                if len(self._save_timestamps) >= self.max_frames_per_minute:
                    return {
                        "ok": True,
                        "saved": False,
                        "reused": False,
                        "rateLimited": True,
                        "dhash": dhash,
                    }

                self.screens_dir.mkdir(parents=True, exist_ok=True)
                self._seq += 1
                frame_id = f"f_{self._seq:04d}"
                out_path = self.screens_dir / f"frame_{self._seq:04d}.webp"
                try:
                    img.save(out_path, format="WEBP", quality=self.webp_quality, method=4)
                except Exception:
                    out_path = self.screens_dir / f"frame_{self._seq:04d}.jpg"
                    img.save(out_path, format="JPEG", quality=84, optimize=True)
                size_bytes = out_path.stat().st_size if out_path.is_file() else 0

                self._save_timestamps.append(now_s)
                self._event_count += 1
                time_str = time.strftime("%H:%M:%S", time.localtime(eff_ts_ms / 1000.0))
                record = {
                    "eventSeq": self._event_count,
                    "frameId": frame_id,
                    "reused": False,
                    "reusedOf": None,
                    "tsMs": eff_ts_ms,
                    "timeStr": time_str,
                    "presenter": clean_presenter,
                    "title": clean_title,
                    "width": width,
                    "height": height,
                    "sizeBytes": size_bytes,
                    "dhash": dhash,
                    "path": str(out_path),
                    "lumaDiff": luma_diff,
                }
                record["digest"] = self._format_tier1(record)
                self._recent_unique.append(record)
                self._stored_unique.append(record)
                while len(self._stored_unique) > self.max_stored_frames:
                    evicted = self._stored_unique.popleft()
                    with contextlib.suppress(OSError):
                        Path(str(evicted.get("path") or "")).unlink(missing_ok=True)

                self._latest_event = record
                self._recent_events.append(record)
                self._append_index_locked(record)
                return {"ok": True, "saved": True, "reused": False, **record}

    @staticmethod
    def _format_tier1(ev: dict[str, Any]) -> str:
        t_str = ev.get("timeStr") or ""
        pres = ev.get("presenter") or "Screen Share"
        title = ev.get("title") or f"{ev.get('width', 0)}x{ev.get('height', 0)}"
        fid = ev.get("frameId") or ""
        reused_tag = " (повтор слайда)" if ev.get("reused") else ""
        return f"[{t_str} Экран ({pres}): {title}{reused_tag} -> {fid}]"

    @staticmethod
    def record_to_frame(rec: dict[str, Any]) -> ScreenFrame:
        return ScreenFrame(
            event_seq=int(rec.get("eventSeq") or 0),
            frame_id=str(rec.get("frameId") or ""),
            reused=bool(rec.get("reused", False)),
            reused_of=rec.get("reusedOf"),
            ts_ms=int(rec.get("tsMs") or 0),
            time_str=str(rec.get("timeStr") or ""),
            presenter=str(rec.get("presenter") or "Screen Share"),
            title=str(rec.get("title") or ""),
            width=int(rec.get("width") or 0),
            height=int(rec.get("height") or 0),
            size_bytes=int(rec.get("sizeBytes") or 0),
            dhash=str(rec.get("dhash") or ""),
            path=str(rec.get("path") or ""),
            luma_diff=rec.get("lumaDiff"),
            digest=str(rec.get("digest") or ""),
        )

    def _append_index_locked(self, record: dict[str, Any]) -> None:
        self.screens_dir.mkdir(parents=True, exist_ok=True)
        with open(self.index_path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")
        atomic_write_json(self.latest_path, record)

    def recent_context_lines(self, limit: int = 3) -> list[str]:
        """Tier-1 compact text digest for live dialogue turns (~40-80 tokens total, zero raw pixels)."""
        with self._lock:
            if not self._recent_events:
                return []
            items = list(self._recent_events)[-max(1, int(limit)):]
        return [self._format_tier1(ev) for ev in items]

    def all_frames(self, *, unique_only: bool = False) -> list[ScreenFrame]:
        with self._lock:
            items = list(self._stored_unique) if unique_only else list(self._recent_events)
        return [self.record_to_frame(ev) for ev in items]

    def summary(self) -> dict[str, Any]:
        with self._lock:
            return {
                "active": self._active,
                "presenter": self._presenter or None,
                "uniqueFrames": self._seq,
                "storedFrames": len(self._stored_unique),
                "totalEvents": self._event_count,
                "screensDir": str(self.screens_dir),
                "indexPath": str(self.index_path),
                "latestFrame": dict(self._latest_event) if self._latest_event else None,
            }


def read_screen_frames(out_dir: Path, *, last: Optional[int] = None, unique_only: bool = False) -> list[dict[str, Any]]:
    """Read captured screen-share keyframes from ``<out_dir>/screens/index.jsonl``."""
    idx_path = Path(out_dir) / "screens" / "index.jsonl"
    if not idx_path.is_file():
        latest_path = Path(out_dir) / "screens" / "latest.json"
        if latest_path.is_file():
            with contextlib.suppress(ValueError, OSError):
                obj = json.loads(latest_path.read_text(encoding="utf-8-sig"))
                return [obj] if isinstance(obj, dict) else []
        return []
    rows: list[dict[str, Any]] = []
    for raw in idx_path.read_text(encoding="utf-8-sig", errors="replace").splitlines():
        if not raw.strip():
            continue
        with contextlib.suppress(ValueError):
            obj = json.loads(raw)
            if isinstance(obj, dict):
                if unique_only and obj.get("reused"):
                    continue
                rows.append(obj)
    if last is not None and last > 0:
        rows = rows[-last:]
    return rows
