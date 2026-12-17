"""Core pre-navigation WebRTC & WebAudio init-script preserving all verified invariants.

Preserved invariants:
  - visibilityState='visible', hidden=false, navigator.webdriver=undefined
  - 48 kHz WebAudio virtual mic bus (state.micBus) with getUserMedia + enumerateDevices label matching
  - RTCPeerConnection + HTMLMediaElement.prototype.srcObject hooks with sendonly transceiver skip
  - Hidden NetEq pull sink (<audio data-internal-sink='1'>, sink._internalSink=true) registered BEFORE srcObject
  - 16 kHz RMS VAD + ~300ms circular pre-roll + V8 GC-root on window.__callegaWebrtcState & rec._nodes
  - window.__flushAllTracks() across frames + window.__callegaStopPlayback() (~1ms barge-in)
"""

from __future__ import annotations

import json
import re


def build_core_webrtc_js(
    *,
    bot_guest_name: str = "Callega",
    platform_hook_js: str = "",
    override_gum: bool = True,
    pooled_sfu_mode: bool = False,
    frame_size: int = 1024,
    silence_split_ms: int = 680,
    virtual_camera_avatar: bool = True,
    avatar_fps: int = 22,
    avatar_width: int = 640,
    avatar_height: int = 360,
    bot_language: str = "ru",
) -> str:
    """Assemble the full pre-navigation WebRTC init-script with an optional platform hook module."""
    guest_json = json.dumps((bot_guest_name or "Callega").strip())
    gum_json = "true" if override_gum else "false"
    pooled_json = "true" if pooled_sfu_mode else "false"
    avatar_json = "true" if virtual_camera_avatar else "false"
    eff_fps = max(1, min(60, int(avatar_fps)))
    eff_w = max(64, int(avatar_width))
    eff_h = max(64, int(avatar_height))
    lang_json = json.dumps((bot_language or "ru").strip().lower())
    replacements = {
        "__CALLEGA_BOT_GUEST_NAME__": guest_json,
        "__CALLEGA_OVERRIDE_GUM__": gum_json,
        "__CALLEGA_POOLED_SFU__": pooled_json,
        "__CALLEGA_FRAME_SIZE__": str(int(frame_size)),
        "__CALLEGA_SILENCE_SPLIT_MS__": str(int(silence_split_ms)),
        "__CALLEGA_VIRTUAL_CAMERA_AVATAR__": avatar_json,
        "__CALLEGA_AVATAR_FPS__": str(eff_fps),
        "__CALLEGA_AVATAR_WIDTH__": str(eff_w),
        "__CALLEGA_AVATAR_HEIGHT__": str(eff_h),
        "__CALLEGA_BOT_LANGUAGE__": lang_json,
        "__CALLEGA_PLATFORM_HOOK__": platform_hook_js or "// no extra platform hook",
    }
    pattern = re.compile("|".join(re.escape(k) for k in replacements))
    return pattern.sub(lambda m: replacements[m.group(0)], _CORE_WEBRTC_TEMPLATE)


_CORE_WEBRTC_TEMPLATE = r"""
(() => {
  if (window.__callegaWebrtcInstalled) return;
  window.__callegaWebrtcInstalled = true;

  try {
    Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => undefined });
  } catch (_e) {}
  try {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  } catch (_e) {}

  const BOT_DISPLAY_NAME = (__CALLEGA_BOT_GUEST_NAME__ || 'Callega').trim() || 'Callega';
  const BOT_NAME = BOT_DISPLAY_NAME.toLowerCase();
  const OVERRIDE_GUM = __CALLEGA_OVERRIDE_GUM__;
  const POOLED_SFU = __CALLEGA_POOLED_SFU__;
  const VIRTUAL_CAMERA_AVATAR = __CALLEGA_VIRTUAL_CAMERA_AVATAR__;
  const AVATAR_FPS = __CALLEGA_AVATAR_FPS__;
  const AVATAR_W = __CALLEGA_AVATAR_WIDTH__;
  const AVATAR_H = __CALLEGA_AVATAR_HEIGHT__;
  const BOT_LANG = (__CALLEGA_BOT_LANGUAGE__ || 'ru').toLowerCase();
  const SAMPLE_RATE = 16000;
  const FRAME_SIZE = __CALLEGA_FRAME_SIZE__;
  const FRAME_MS = (FRAME_SIZE / SAMPLE_RATE) * 1000;
  const SPEECH_START_RMS = 0.008;
  const SPEECH_CONT_RMS = 0.0045;
  const SILENCE_SPLIT_MS = __CALLEGA_SILENCE_SPLIT_MS__;
  const MAX_UTTERANCE_MS = 12000;
  const MIN_VOICED_MS = 220;
  const PREROLL_MS = 300;
  const PREROLL_BYTES = Math.round(SAMPLE_RATE * (PREROLL_MS / 1000)) * 2;

  // GC-root retained on window so V8 never collects active AudioContext / nodes mid-call
  const state = {
    seq: 0,
    pcs: [],
    selfParticipantId: '',
    goloomPeers: new Map(),
    goloomVadUntil: new Map(),
    goloomVadTs: new Map(),
    goloomCurrentVadPids: new Set(),
    goloomCurrentVadTs: 0,
    goloomAudioSlotPeers: new Map(),
    csrcNames: new Map(),
    nameToCsrc: new Map(),
    sharedCsrcs: new Set(),
    explicitSpeakerMap: new Map(),
    lastUnboundCsrc: { csrc: '', ts: 0 },
    domUnmutedPeers: new Set(),
    localTrackIds: new Set(),
    capturedTracks: new Map(),
    utteranceQueue: [],
    peerNames: new Map(),
    streamNames: new Map(),
    trackNames: new Map(),
    midNames: new Map(),
    ssrcNames: new Map(),
    domParticipants: new Set(),
    fallbackOrder: new Map(),
    fallbackCounter: 0,
    activeDomSpeakers: [],
    audioCtx: null,
    micBus: null,
    avatarBus: null,
    avatarDesired: {
      mode: 'listening',
      subtitle: '',
      decisionCard: '',
      enabled: true,
    },
    avatarUnloadBound: false,
    sinkContainer: null,
    peerBotNames: new Set(),
    peerBotPeerIds: new Set(),
    voiceTuning: {
      shortSilenceMs: SILENCE_SPLIT_MS,
      maxTurnMs: MAX_UTTERANCE_MS,
      bargeInMs: 300,
    },
    micGate: {
      leaseId: '',
      fence: 0,
      expiresAtMs: 0,
      watchdogTimer: null,
    },
    platformHooks: {
      cleanName: null,
      resolveSpeaker: null,
      scanDom: null,
      isPooledTrack: null,
      onTrackRecorder: null,
    },
  };
  window.__callegaWebrtcState = state;

  function baseCleanName(raw) {
    if (typeof raw !== 'string') return '';
    const s = raw.replace(/\s+/g, ' ').trim();
    if (!s || s.length > 80) return '';
    const low = s.toLowerCase();
    if (low === BOT_NAME || low === 'you' || low === 'вы' || low === 'unknown' || low.includes('(you)') || low.includes('(вы)')) {
      return '';
    }
    return s;
  }

  function cleanName(raw) {
    if (state.platformHooks.cleanName) {
      return state.platformHooks.cleanName(raw, baseCleanName);
    }
    return baseCleanName(raw);
  }

  function isFallbackName(name) {
    return /^(?:Участник|Participant) \d+$/.test(String(name || ''));
  }

  function stableFallback(key) {
    const k = String(key || 'unknown');
    if (!state.fallbackOrder.has(k)) {
      state.fallbackCounter += 1;
      state.fallbackOrder.set(k, 'Участник ' + state.fallbackCounter);
    }
    return state.fallbackOrder.get(k);
  }

  function bindCsrc(csrc, name, opts) {
    const clean = cleanName(name);
    if (!csrc || !clean || isFallbackName(clean)) return;
    const key = String(csrc);
    if (state.sharedCsrcs.has(key)) return;
    const allowRotate = !!(opts && opts.allowRotate);
    const prevKeyForName = state.nameToCsrc.get(clean);
    if (prevKeyForName && prevKeyForName !== key) {
      if (!allowRotate) return;
      state.csrcNames.delete(prevKeyForName);
    }
    state.csrcNames.set(key, clean);
    state.nameToCsrc.set(clean, key);
    for (const u of state.utteranceQueue) {
      if (u.csrc === key && (!u.speaker || isFallbackName(u.speaker))) {
        u.speaker = clean;
      }
    }
  }

  // 1. Persistent 48 kHz silent WebAudio virtual microphone bus
  function ensureMicBus() {
    if (state.micBus && state.micBus.ctx && state.micBus.ctx.state !== 'closed') {
      if (state.micBus.ctx.state === 'suspended') {
        state.micBus.ctx.resume().catch(() => {});
      }
      return state.micBus;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    let ctx;
    try {
      ctx = new AC({ sampleRate: 48000 });
    } catch (_e) {
      ctx = new AC();
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const dst = ctx.createMediaStreamDestination();
    const keepOsc = ctx.createOscillator();
    const zeroGain = ctx.createGain();
    zeroGain.gain.value = 0;
    keepOsc.connect(zeroGain);
    zeroGain.connect(dst);
    keepOsc.start();

    const ttsGain = ctx.createGain();
    ttsGain.gain.value = 1.0;
    ttsGain.connect(dst);

    const monGain = ctx.createGain();
    monGain.gain.value = 0;
    ttsGain.connect(monGain);
    monGain.connect(ctx.destination);

    let analyser = null;
    let freqBins = null;
    let timeDomain = null;
    try {
      analyser = ctx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.76;
      ttsGain.connect(analyser);
      freqBins = new Uint8Array(analyser.frequencyBinCount);
      timeDomain = new Uint8Array(analyser.fftSize);
    } catch (_e) {}

    const masterTrack = dst.stream.getAudioTracks()[0] || null;
    if (masterTrack) {
      masterTrack.enabled = true;
      state.localTrackIds.add(masterTrack.id);
    }
    state.micBus = {
      ctx, dst, keepOsc, zeroGain, ttsGain, monGain, analyser, freqBins, timeDomain, masterTrack,
      trackIds: new Set(masterTrack ? [masterTrack.id] : []),
      issuedTracks: [],
      activeSources: [],
      playUntilTime: 0,
      speakingUntilMs: 0,
    };
    return state.micBus;
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    const rad = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  function renderStaticAvatarBackdrop(ctx, w, h) {
    if (!ctx) return;
    const grad = ctx.createRadialGradient(w * 0.5, h * 0.42, Math.min(w, h) * 0.05, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
    grad.addColorStop(0, '#16181D');
    grad.addColorStop(0.55, '#111214');
    grad.addColorStop(1, '#0C0D10');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Subtle 24px architectural micro-grid
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.026)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0.5; x < w; x += 24) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    for (let y = 0.5; y < h; y += 24) {
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();
    ctx.restore();

    // Cached 64x64 monochrome film grain tile
    try {
      const grain = document.createElement('canvas');
      grain.width = 64;
      grain.height = 64;
      const gctx = grain.getContext('2d');
      if (gctx) {
        let seed = 133742;
        for (let py = 0; py < 64; py += 2) {
          for (let px = 0; px < 64; px += 2) {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            if ((seed & 7) === 0) {
              gctx.fillStyle = (seed & 8) ? 'rgba(255, 255, 255, 0.022)' : 'rgba(0, 0, 0, 0.035)';
              gctx.fillRect(px, py, 2, 2);
            }
          }
        }
        const pat = ctx.createPattern(grain, 'repeat');
        if (pat) {
          ctx.fillStyle = pat;
          ctx.fillRect(0, 0, w, h);
        }
      }
    } catch (_e) {}
  }

  function avatarStatusMeta(effectiveState) {
    const isEn = BOT_LANG.startsWith('en');
    if (effectiveState === 'speaking') {
      return { label: isEn ? 'Speaking' : 'Говорит', dot: '#FFFFFF', accent: '#FFFFFF' };
    }
    if (effectiveState === 'thinking') {
      return { label: isEn ? 'Thinking…' : 'Формулирует…', dot: '#EAB308', accent: '#EAB308' };
    }
    if (effectiveState === 'muted' || effectiveState === 'quiet') {
      return { label: isEn ? 'Recording' : 'Запись идёт', dot: '#8E94A0', accent: '#8E94A0' };
    }
    return { label: isEn ? 'Listening' : 'Слушает', dot: '#34D399', accent: '#34D399' };
  }

  function renderAvatarFrame(av, force) {
    if (!av || !av.ctx2d) return;
    const speakingLive = typeof window.__callegaIsSpeaking === 'function' && window.__callegaIsSpeaking();
    const effectiveState = speakingLive ? 'speaking' : (av.mode || 'listening');
    av.tickCount += 1;
    const isEco = effectiveState === 'muted' || effectiveState === 'quiet';
    if (!force && isEco && av.renderedOnce && (av.tickCount % 2 === 1)) {
      return;
    }

    const dt = (isEco && !force) ? (2 / Math.max(1, AVATAR_FPS)) : (1 / Math.max(1, AVATAR_FPS));
    av.phaseRad = (av.phaseRad + dt) % 628.3185;
    av.orbitRad = (av.orbitRad + dt * 1.15) % 628.3185;

    let liveRms = 0;
    let freqBins = null;
    const bus = state.micBus;
    if (bus && bus.analyser && bus.timeDomain && bus.freqBins) {
      try {
        bus.analyser.getByteTimeDomainData(bus.timeDomain);
        bus.analyser.getByteFrequencyData(bus.freqBins);
        freqBins = bus.freqBins;
        let sumSq = 0;
        for (let i = 0; i < bus.timeDomain.length; i++) {
          const norm = (bus.timeDomain[i] - 128) / 128;
          sumSq += norm * norm;
        }
        liveRms = Math.min(1, Math.sqrt(sumSq / bus.timeDomain.length) * 2.4);
      } catch (_e) {}
    }
    if (effectiveState === 'speaking') {
      const synth = 0.14 + 0.11 * Math.abs(Math.sin(av.phaseRad * 3.4)) + 0.07 * Math.abs(Math.sin(av.phaseRad * 6.1));
      const driven = liveRms >= 0.025 ? liveRms : synth;
      av.smoothRms = av.smoothRms * 0.62 + driven * 0.38;
    } else {
      av.smoothRms = av.smoothRms * 0.78;
      if (av.smoothRms < 0.002) av.smoothRms = 0;
    }

    const ctx = av.ctx2d;
    const w = av.canvas.width;
    const h = av.canvas.height;
    const s = Math.min(w / 640, h / 360);
    const cx = w * 0.5;
    const cy = h * 0.45;

    if (av.bgCanvas) {
      ctx.drawImage(av.bgCanvas, 0, 0);
    } else {
      ctx.fillStyle = '#111214';
      ctx.fillRect(0, 0, w, h);
    }

    const meta = avatarStatusMeta(effectiveState);
    const rms = av.smoothRms;

    // Subtle ambient aura
    ctx.save();
    const auraR = (effectiveState === 'speaking' ? (108 + rms * 52) : (88 + Math.sin(av.phaseRad * 1.96) * 5)) * s;
    const aura = ctx.createRadialGradient(cx, cy, 12 * s, cx, cy, auraR);
    if (effectiveState === 'thinking') {
      aura.addColorStop(0, 'rgba(234, 179, 8, 0.16)');
      aura.addColorStop(1, 'rgba(234, 179, 8, 0)');
    } else if (effectiveState === 'speaking') {
      aura.addColorStop(0, 'rgba(255, 255, 255, ' + (0.14 + rms * 0.18).toFixed(3) + ')');
      aura.addColorStop(1, 'rgba(255, 255, 255, 0)');
    } else if (effectiveState === 'listening') {
      aura.addColorStop(0, 'rgba(52, 211, 153, 0.10)');
      aura.addColorStop(1, 'rgba(52, 211, 153, 0)');
    } else {
      aura.addColorStop(0, 'rgba(142, 148, 160, 0.07)');
      aura.addColorStop(1, 'rgba(142, 148, 160, 0)');
    }
    ctx.fillStyle = aura;
    ctx.beginPath();
    ctx.arc(cx, cy, auraR, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // State-driven rings & radial audio waveform
    ctx.save();
    if (effectiveState === 'speaking') {
      for (let k = 0; k < 3; k++) {
        const wavePhase = (av.phaseRad * 1.8 + k * 1.05) % 3.15;
        const ringR = (52 + k * 14 + rms * (22 + k * 12) + wavePhase * 6) * s;
        const alpha = Math.max(0.06, (0.42 - k * 0.10) * (0.65 + rms * 0.8));
        ctx.strokeStyle = 'rgba(255, 255, 255, ' + alpha.toFixed(3) + ')';
        ctx.lineWidth = (2.1 - k * 0.45) * s;
        ctx.beginPath();
        ctx.arc(cx, cy, ringR, 0, Math.PI * 2);
        ctx.stroke();
      }
      // 16-ray radial spectrum around core
      const rays = 16;
      const baseRayR = (42 + rms * 8) * s;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
      ctx.lineWidth = 2.4 * s;
      ctx.lineCap = 'round';
      for (let i = 0; i < rays; i++) {
        const ang = (i / rays) * Math.PI * 2 + av.phaseRad * 0.35;
        let binEnergy = 0;
        if (freqBins && freqBins.length > 0 && liveRms >= 0.025) {
          const bIdx = Math.min(freqBins.length - 1, Math.floor((i * freqBins.length) / rays));
          binEnergy = freqBins[bIdx] / 255;
        } else {
          binEnergy = 0.25 + 0.55 * Math.abs(Math.sin(av.phaseRad * 4.2 + i * 0.9)) * (0.5 + rms);
        }
        const rayLen = (6 + binEnergy * 24 + rms * 14) * s;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(ang) * baseRayR, cy + Math.sin(ang) * baseRayR);
        ctx.lineTo(cx + Math.cos(ang) * (baseRayR + rayLen), cy + Math.sin(ang) * (baseRayR + rayLen));
        ctx.stroke();
      }
    } else if (effectiveState === 'thinking') {
      // Outer rotating dashed orbit (1.15 rad/s)
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(av.orbitRad);
      ctx.setLineDash([8 * s, 6 * s]);
      ctx.strokeStyle = 'rgba(234, 179, 8, 0.78)';
      ctx.lineWidth = 2.2 * s;
      ctx.beginPath();
      ctx.arc(0, 0, 56 * s, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      // Counter-rotating inner arc
      ctx.rotate(-av.orbitRad * 2.15);
      ctx.strokeStyle = 'rgba(245, 245, 247, 0.45)';
      ctx.lineWidth = 1.8 * s;
      ctx.beginPath();
      ctx.arc(0, 0, 46 * s, -0.4, Math.PI * 0.95);
      ctx.stroke();
      ctx.restore();
    } else if (effectiveState === 'listening') {
      // Smooth breathing outer ring (period = 3.2s, R = 54 +/- 3.5px)
      const breath = Math.sin(av.phaseRad * ((Math.PI * 2) / 3.2));
      const rOuter = (54 + breath * 3.5) * s;
      ctx.strokeStyle = 'rgba(245, 245, 247, ' + (0.28 + breath * 0.08).toFixed(3) + ')';
      ctx.lineWidth = 1.8 * s;
      ctx.beginPath();
      ctx.arc(cx, cy, rOuter, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(52, 211, 153, ' + (0.22 + breath * 0.08).toFixed(3) + ')';
      ctx.lineWidth = 1.2 * s;
      ctx.beginPath();
      ctx.arc(cx, cy, (64 + breath * 4.5) * s, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      ctx.strokeStyle = 'rgba(142, 148, 160, 0.20)';
      ctx.lineWidth = 1.4 * s;
      ctx.beginPath();
      ctx.arc(cx, cy, 52 * s, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();

    // Monochrome Callega squircle/orb core
    ctx.save();
    const coreScale = effectiveState === 'speaking' ? (1 + rms * 0.30) : (effectiveState === 'listening' ? (1 + Math.sin(av.phaseRad * 1.96) * 0.025) : 1);
    const coreSize = 68 * s * coreScale;
    const coreAlpha = (effectiveState === 'muted' || effectiveState === 'quiet') ? 0.48 : (effectiveState === 'speaking' ? 1.0 : 0.90);
    ctx.globalAlpha = coreAlpha;
    drawRoundedRect(ctx, cx - coreSize / 2, cy - coreSize / 2, coreSize, coreSize, coreSize * 0.32);
    ctx.fillStyle = effectiveState === 'speaking' ? '#FFFFFF' : '#F5F5F7';
    ctx.fill();

    // Inner Callega monochrome waveform mark (5 crisp vertical bars)
    const barCount = 5;
    const barW = Math.max(2.5, 4.4 * s * coreScale);
    const barGap = 4.2 * s * coreScale;
    const totalW = barCount * barW + (barCount - 1) * barGap;
    const startX = cx - totalW / 2;
    ctx.fillStyle = '#111214';
    for (let i = 0; i < barCount; i++) {
      const distFromMid = Math.abs(i - 2);
      let barFrac = 0.34 - distFromMid * 0.07;
      if (effectiveState === 'speaking') {
        const fVal = (freqBins && freqBins.length > 8 && liveRms >= 0.025)
          ? (freqBins[i * 4 + 2] / 255)
          : (0.35 + 0.55 * Math.abs(Math.sin(av.phaseRad * 6.5 + i * 1.1)));
        barFrac = 0.24 + fVal * 0.46;
      } else if (effectiveState === 'thinking') {
        barFrac = 0.22 + 0.26 * (0.5 + 0.5 * Math.sin(av.phaseRad * 4.5 - i * 0.85));
      } else if (effectiveState === 'listening') {
        barFrac = (0.36 - distFromMid * 0.07) + 0.06 * Math.sin(av.phaseRad * 2.2 + i * 0.7);
      }
      const bh = Math.max(6 * s, coreSize * Math.min(0.68, barFrac));
      const bx = startX + i * (barW + barGap);
      const by = cy - bh / 2;
      drawRoundedRect(ctx, bx, by, barW, bh, barW / 2);
      ctx.fill();
    }
    ctx.restore();

    // Optional live decision card (top-right)
    if (av.decisionCard) {
      ctx.save();
      const cardFont = Math.round(12 * s);
      ctx.font = '500 ' + cardFont + 'px -apple-system, BlinkMacSystemFont, Segoe UI, Inter, sans-serif';
      const maxCardW = Math.round(w * 0.44);
      let cardText = String(av.decisionCard);
      while (cardText.length > 8 && ctx.measureText(cardText).width > maxCardW - 28 * s) {
        cardText = cardText.slice(0, -2) + '…';
      }
      const tw = ctx.measureText(cardText).width;
      const cw = Math.min(maxCardW, tw + 30 * s);
      const ch = 30 * s;
      const rx = w - cw - 18 * s;
      const ry = 16 * s;
      drawRoundedRect(ctx, rx, ry, cw, ch, 10 * s);
      ctx.fillStyle = 'rgba(24, 26, 32, 0.86)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = '#34D399';
      ctx.beginPath();
      ctx.arc(rx + 12 * s, ry + ch / 2, 3.2 * s, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#F5F5F7';
      ctx.textBaseline = 'middle';
      ctx.fillText(cardText, rx + 21 * s, ry + ch / 2 + 0.5);
      ctx.restore();
    }

    // Bottom-left crisp status pill: Bot display name + localized status
    ctx.save();
    const fontSize = Math.max(11, Math.round(13 * s));
    ctx.font = '600 ' + fontSize + 'px -apple-system, BlinkMacSystemFont, Segoe UI, Inter, sans-serif';
    const pillText = av.subtitle
      ? (BOT_DISPLAY_NAME + ' · ' + meta.label + ' · ' + av.subtitle)
      : (BOT_DISPLAY_NAME + ' · ' + meta.label);
    const textW = ctx.measureText(pillText).width;
    const padX = 14 * s;
    const dotR = 4.2 * s;
    const pillH = Math.round(32 * s);
    const pillW = Math.min(w - 36 * s, Math.round(textW + padX * 2 + dotR * 2 + 10 * s));
    const px = Math.round(18 * s);
    const py = Math.round(h - pillH - 18 * s);

    drawRoundedRect(ctx, px, py, pillW, pillH, pillH / 2);
    ctx.fillStyle = 'rgba(22, 24, 29, 0.84)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = meta.dot;
    ctx.beginPath();
    ctx.arc(px + padX + dotR, py + pillH / 2, dotR, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#F5F5F7';
    ctx.textBaseline = 'middle';
    ctx.fillText(pillText, px + padX + dotR * 2 + 8 * s, py + pillH / 2 + 0.5);
    ctx.restore();

    av.renderedOnce = true;
    av.frameCount += 1;
  }

  function teardownAvatarBus(stopTracks) {
    const prev = state.avatarBus;
    if (!prev) return;
    if (prev.timerId !== null && prev.timerId !== undefined) {
      try { clearInterval(prev.timerId); } catch (_e) {}
      prev.timerId = null;
    }
    if (stopTracks) {
      try { if (prev.masterTrack && prev.masterTrack.readyState === 'live') prev.masterTrack.stop(); } catch (_e) {}
      if (Array.isArray(prev.issuedTracks)) {
        prev.issuedTracks.forEach((t) => { try { if (t && t.readyState === 'live') t.stop(); } catch (_e) {} });
      }
    }
    if (prev.canvas && prev.canvas.parentNode) {
      try { prev.canvas.parentNode.removeChild(prev.canvas); } catch (_e) {}
    }
    state.avatarBus = null;
  }

  function ensureAvatarBus() {
    if (state.avatarBus && state.avatarBus.masterTrack && state.avatarBus.masterTrack.readyState === 'live') {
      return state.avatarBus;
    }
    if (state.avatarBus) {
      teardownAvatarBus(false);
    }
    const container = ensureSinkContainer();
    const canvas = document.createElement('canvas');
    canvas.width = AVATAR_W;
    canvas.height = AVATAR_H;
    canvas.setAttribute('data-callega-avatar-canvas', '1');
    if (container) container.appendChild(canvas);
    const ctx2d = canvas.getContext('2d', { alpha: false });

    const bgCanvas = document.createElement('canvas');
    bgCanvas.width = AVATAR_W;
    bgCanvas.height = AVATAR_H;
    renderStaticAvatarBackdrop(bgCanvas.getContext('2d'), AVATAR_W, AVATAR_H);

    const desired = state.avatarDesired || {};
    const av = {
      canvas,
      ctx2d,
      bgCanvas,
      mode: desired.mode || 'listening',
      subtitle: desired.subtitle || '',
      decisionCard: desired.decisionCard || '',
      phaseRad: 0,
      orbitRad: 0,
      smoothRms: 0,
      tickCount: 0,
      frameCount: 0,
      renderedOnce: false,
      enabled: desired.enabled !== undefined ? !!desired.enabled : true,
      stream: null,
      masterTrack: null,
      issuedTracks: [],
      timerId: null,
    };

    renderAvatarFrame(av, true);
    av.stream = canvas.captureStream ? canvas.captureStream(AVATAR_FPS) : null;
    av.masterTrack = (av.stream && av.stream.getVideoTracks()[0]) || null;
    if (av.masterTrack) {
      av.masterTrack.enabled = av.enabled;
      av.masterTrack._callegaVirtualAvatar = true;
      state.localTrackIds.add(av.masterTrack.id);
    }
    av.timerId = setInterval(() => renderAvatarFrame(av, false), Math.max(16, Math.round(1000 / AVATAR_FPS)));
    if (!state.avatarUnloadBound) {
      state.avatarUnloadBound = true;
      try {
        window.addEventListener('pagehide', () => {
          state.avatarUnloadBound = false;
          teardownAvatarBus(true);
        }, { once: true });
      } catch (_e) {}
    }
    state.avatarBus = av;
    return av;
  }

  function decodePcmWavToAudioBuffer(ctx, bytes) {
    if (!bytes || bytes.byteLength < 44) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tag = (off) => String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
    if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
    let audioFormat = 0, numChannels = 0, sampleRate = 0, bitsPerSample = 0;
    let dataOffset = -1, dataSize = 0, off = 12;
    while (off + 8 <= bytes.byteLength) {
      const cid = tag(off);
      const csize = dv.getUint32(off + 4, true);
      const body = off + 8;
      if (cid === 'fmt ' && csize >= 16 && body + 16 <= bytes.byteLength) {
        audioFormat = dv.getUint16(body, true);
        numChannels = dv.getUint16(body + 2, true);
        sampleRate = dv.getUint32(body + 4, true);
        bitsPerSample = dv.getUint16(body + 14, true);
      } else if (cid === 'data') {
        dataOffset = body;
        dataSize = Math.min(csize, bytes.byteLength - body);
        break;
      }
      off = body + csize + (csize & 1);
    }
    if (dataOffset < 0 || dataSize <= 0 || numChannels < 1 || sampleRate < 8000) return null;
    if (audioFormat === 1 && bitsPerSample === 16) {
      const frames = Math.floor(dataSize / (numChannels * 2));
      if (frames <= 0) return null;
      const buf = ctx.createBuffer(numChannels, frames, sampleRate);
      for (let ch = 0; ch < numChannels; ch++) {
        const out = buf.getChannelData(ch);
        for (let i = 0; i < frames; i++) {
          out[i] = dv.getInt16(dataOffset + (i * numChannels + ch) * 2, true) / 32768.0;
        }
      }
      return buf;
    }
    return null;
  }

  function makeSyntheticDeviceInfo(deviceId, groupId, kind, label) {
    const proto = (typeof window.MediaDeviceInfo === 'function' && window.MediaDeviceInfo.prototype)
      ? window.MediaDeviceInfo.prototype
      : Object.prototype;
    const obj = Object.create(proto);
    Object.defineProperties(obj, {
      deviceId: { value: deviceId, enumerable: true, configurable: true },
      groupId: { value: groupId, enumerable: true, configurable: true },
      kind: { value: kind, enumerable: true, configurable: true },
      label: { value: label, enumerable: true, configurable: true },
      toJSON: {
        value: () => ({ deviceId, groupId, kind, label }),
        enumerable: false,
        configurable: true,
      },
    });
    return obj;
  }

  if (OVERRIDE_GUM && navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function') {
    const origEnum = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
    navigator.mediaDevices.enumerateDevices = async function() {
      let real = [];
      try { real = await origEnum(); } catch (_e) { real = []; }
      const out = Array.isArray(real) ? real.slice() : [];
      const synthetic = [
        makeSyntheticDeviceInfo('callega-virtual-mic', 'callega-virtual-av', 'audioinput', 'Callega Virtual Microphone'),
      ];
      if (VIRTUAL_CAMERA_AVATAR) {
        synthetic.push(
          makeSyntheticDeviceInfo('callega-virtual-cam', 'callega-virtual-av', 'videoinput', 'Callega Virtual Camera')
        );
      }
      const existingKeys = new Set(out.map((d) => String((d && d.kind) || '') + ':' + String((d && d.deviceId) || '')));
      const prepend = synthetic.filter((d) => !existingKeys.has(d.kind + ':' + d.deviceId));
      return prepend.concat(out);
    };
  }

  if (OVERRIDE_GUM && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async function(constraints) {
      try {
        const wantAudio = !!(constraints && constraints.audio);
        const wantVideo = !!(constraints && constraints.video);
        const tracks = [];
        let devs = [];
        if ((wantAudio || wantVideo) && navigator.mediaDevices.enumerateDevices) {
          try { devs = await navigator.mediaDevices.enumerateDevices(); } catch (_e) {}
        }
        if (wantAudio) {
          const bus = ensureMicBus();
          if (bus && bus.masterTrack) {
            const reqDevId = (typeof constraints.audio === 'object' && constraints.audio)
              ? (typeof constraints.audio.deviceId === 'string'
                  ? constraints.audio.deviceId
                  : (constraints.audio.deviceId && (constraints.audio.deviceId.exact || constraints.audio.deviceId.ideal)))
              : '';
            const matched = (reqDevId && devs.find((d) => d.kind === 'audioinput' && d.deviceId === reqDevId))
              || devs.find((d) => d.kind === 'audioinput' && d.label)
              || devs.find((d) => d.kind === 'audioinput');
            const audioLabel = (matched && matched.label) || 'Callega Virtual Microphone';
            const audioDeviceId = (matched && matched.deviceId) || 'callega-virtual-mic';
            const audioGroupId = (matched && matched.groupId) || 'callega-virtual-av';
            const cloned = bus.masterTrack.clone();
            cloned.enabled = true;
            if (audioLabel) {
              try { Object.defineProperty(cloned, 'label', { get: () => audioLabel, configurable: true }); } catch (_e) {}
            }
            if (typeof cloned.getSettings === 'function') {
              const origSettings = cloned.getSettings.bind(cloned);
              cloned.getSettings = () => ({ ...origSettings(), deviceId: audioDeviceId, groupId: audioGroupId });
            }
            state.localTrackIds.add(cloned.id);
            bus.trackIds.add(cloned.id);
            bus.issuedTracks.push(cloned);
            tracks.push(cloned);
          }
        }
        if (wantVideo) {
          if (VIRTUAL_CAMERA_AVATAR) {
            const av = ensureAvatarBus();
            if (av && av.masterTrack) {
              const clonedVid = av.masterTrack.clone();
              clonedVid.enabled = av.enabled !== false;
              clonedVid._callegaVirtualAvatar = true;
              try { Object.defineProperty(clonedVid, 'label', { get: () => 'Callega Virtual Camera', configurable: true }); } catch (_e) {}
              if (typeof clonedVid.getSettings === 'function') {
                const origVSettings = clonedVid.getSettings.bind(clonedVid);
                clonedVid.getSettings = () => ({
                  ...origVSettings(),
                  width: AVATAR_W,
                  height: AVATAR_H,
                  frameRate: AVATAR_FPS,
                  aspectRatio: AVATAR_W / AVATAR_H,
                  deviceId: 'callega-virtual-cam',
                  groupId: 'callega-virtual-av',
                  facingMode: 'user',
                });
              }
              clonedVid.getCapabilities = () => ({
                width: { min: 160, max: AVATAR_W },
                height: { min: 90, max: AVATAR_H },
                frameRate: { min: 1, max: 30 },
                deviceId: 'callega-virtual-cam',
                groupId: 'callega-virtual-av',
                facingMode: ['user'],
              });
              state.localTrackIds.add(clonedVid.id);
              av.issuedTracks.push(clonedVid);
              tracks.push(clonedVid);
            }
          } else {
            const canvas = document.createElement('canvas');
            canvas.width = 16; canvas.height = 16;
            const ctx2d = canvas.getContext('2d');
            if (ctx2d) { ctx2d.fillStyle = '#111'; ctx2d.fillRect(0, 0, 16, 16); }
            const vStream = canvas.captureStream ? canvas.captureStream(1) : null;
            if (vStream) {
              for (const t of vStream.getVideoTracks()) {
                t.enabled = false;
                state.localTrackIds.add(t.id);
                tracks.push(t);
              }
            }
          }
        }
        if (tracks.length > 0) return new MediaStream(tracks);
      } catch (_e) {}
      const stream = await origGUM(constraints);
      for (const t of stream.getTracks()) state.localTrackIds.add(t.id);
      return stream;
    };
  }

  function ensureAudioContext() {
    if (!state.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      state.audioCtx = new AC({ sampleRate: SAMPLE_RATE });
    }
    if (state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(() => {});
    }
    return state.audioCtx;
  }

  function ensureSinkContainer() {
    if (!state.sinkContainer && document.documentElement) {
      const div = document.createElement('div');
      div.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;';
      div.setAttribute('data-callega-sinks', '1');
      document.documentElement.appendChild(div);
      state.sinkContainer = div;
    }
    return state.sinkContainer;
  }

  function floatToInt16Bytes(float32Arr) {
    const int16 = new Int16Array(float32Arr.length);
    for (let i = 0; i < float32Arr.length; i++) {
      let s = float32Arr[i];
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    return new Uint8Array(int16.buffer);
  }

  function concatUint8(chunks) {
    let total = 0;
    for (const c of chunks) total += c.byteLength;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.byteLength; }
    return out;
  }

  function uint8ToBase64(bytes) {
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  function pushPreroll(rec, pcm) {
    rec.preroll.push(pcm);
    rec.prerollBytes += pcm.byteLength;
    while (rec.prerollBytes > PREROLL_BYTES && rec.preroll.length > 0) {
      const overflow = rec.prerollBytes - PREROLL_BYTES;
      const head = rec.preroll[0];
      if (head.byteLength <= overflow) {
        rec.preroll.shift();
        rec.prerollBytes -= head.byteLength;
      } else {
        const cut = overflow - (overflow % 2);
        if (cut > 0) {
          rec.preroll[0] = head.subarray(cut);
          rec.prerollBytes -= cut;
        }
        break;
      }
    }
  }

  function defaultResolveSpeaker(rec, isVoiced) {
    const now = Date.now();
    let activeCsrc = null;
    let activeSsrc = null;
    if (rec.receiver) {
      try {
        const csrcs = rec.receiver.getContributingSources ? rec.receiver.getContributingSources() : [];
        if (csrcs.length > 0) activeCsrc = String(csrcs[0].source);
        const ssrcs = rec.receiver.getSynchronizationSources ? rec.receiver.getSynchronizationSources() : [];
        if (ssrcs.length > 0) activeSsrc = String(ssrcs[0].source);
      } catch (_e) {}
    }
    const pooled = POOLED_SFU || (state.platformHooks.isPooledTrack ? state.platformHooks.isPooledTrack(rec, activeCsrc) : false);
    if (activeCsrc && state.csrcNames.has(activeCsrc)) {
      return { name: state.csrcNames.get(activeCsrc), ssrc: activeCsrc, csrc: activeCsrc, confident: true };
    }
    if (!pooled) {
      if (state.trackNames.has(rec.track.id)) return { name: state.trackNames.get(rec.track.id), ssrc: activeSsrc, csrc: activeCsrc, confident: true };
      if (rec.mid && state.midNames.has(String(rec.mid))) return { name: state.midNames.get(String(rec.mid)), ssrc: activeSsrc, csrc: activeCsrc, confident: true };
      if (rec.streamId && state.streamNames.has(rec.streamId)) return { name: state.streamNames.get(rec.streamId), ssrc: activeSsrc, csrc: activeCsrc, confident: true };
    }
    const fallbackKey = activeCsrc ? ('csrc:' + activeCsrc) : ('track:' + rec.track.id);
    return { name: stableFallback(fallbackKey), ssrc: activeSsrc, csrc: activeCsrc, confident: false };
  }

  function resolveTrackSpeaker(rec, isVoiced) {
    if (state.platformHooks.resolveSpeaker) {
      return state.platformHooks.resolveSpeaker(rec, isVoiced, defaultResolveSpeaker);
    }
    return defaultResolveSpeaker(rec, isVoiced);
  }

  function attachTrackRecorder(track, stream, receiver, transceiver) {
    if (!track || track.kind !== 'audio') return;
    if (state.localTrackIds.has(track.id)) return;
    if (transceiver && (transceiver.direction === 'sendonly' || transceiver.currentDirection === 'sendonly')) return;
    if (state.capturedTracks.has(track.id)) {
      const existing = state.capturedTracks.get(track.id);
      if (stream && !existing.stream) { existing.stream = stream; existing.streamId = stream.id || existing.streamId; }
      if (receiver && !existing.receiver) existing.receiver = receiver;
      if (transceiver && existing.mid === null && transceiver.mid !== null) existing.mid = transceiver.mid;
      return;
    }

    const rec = {
      track,
      stream: stream || null,
      streamId: stream ? stream.id : '',
      receiver: receiver || null,
      mid: transceiver && transceiver.mid !== undefined ? transceiver.mid : null,
      lastSsrc: null,
      lastCsrc: null,
      preroll: [],
      prerollBytes: 0,
      active: false,
      chunks: [],
      voicedMs: 0,
      silenceMs: 0,
      totalMs: 0,
      startMs: 0,
      lastVoicedMs: 0,
      activeSsrcInUtterance: null,
      activeCsrcInUtterance: null,
      activeSpeakerInUtterance: '',
      speakerVotes: new Map(),
      utterancesCount: 0,
      lastSpeaker: '',
      flush: null,
      teardown: null,
      _nodes: null,
    };
    // INVARIANT: Register in capturedTracks BEFORE creating/assigning hidden NetEq sink srcObject
    state.capturedTracks.set(track.id, rec);

    const ctx = ensureAudioContext();
    const dedicatedStream = new MediaStream([track]);

    // INVARIANT: Hidden NetEq pull sink with data-internal-sink='1' & _internalSink=true
    const container = ensureSinkContainer();
    let sinkAudio = null;
    if (container) {
      sinkAudio = document.createElement('audio');
      sinkAudio._internalSink = true;
      sinkAudio.setAttribute('data-internal-sink', '1');
      sinkAudio.autoplay = true;
      sinkAudio.playsInline = true;
      sinkAudio.muted = true;
      sinkAudio.volume = 0;
      sinkAudio.srcObject = dedicatedStream;
      container.appendChild(sinkAudio);
      sinkAudio.play().catch(() => {});
    }

    const source = ctx.createMediaStreamSource(dedicatedStream);
    const processor = ctx.createScriptProcessor(FRAME_SIZE, 1, 1);
    const zeroGain = ctx.createGain();
    zeroGain.gain.value = 0;
    source.connect(processor);
    processor.connect(zeroGain);
    zeroGain.connect(ctx.destination);
    // INVARIANT: Retain WebAudio graph references to prevent V8 GC mid-call
    rec._nodes = { source, processor, zeroGain, sinkAudio, dedicatedStream };

    function emitUtterance(endMs) {
      if (!rec.active) return;
      const chunks = rec.chunks;
      const voicedMs = rec.voicedMs;
      const startMs = rec.startMs;
      const speechEndMs = rec.lastVoicedMs > 0 ? rec.lastVoicedMs : endMs;
      const votes = rec.speakerVotes;
      const csrcInUtt = rec.activeCsrcInUtterance;
      rec.active = false;
      rec.chunks = [];
      rec.voicedMs = 0;
      rec.silenceMs = 0;
      rec.totalMs = 0;
      rec.lastVoicedMs = 0;
      rec.activeSsrcInUtterance = null;
      rec.activeCsrcInUtterance = null;
      rec.activeSpeakerInUtterance = '';
      rec.speakerVotes = new Map();

      if (voicedMs < MIN_VOICED_MS || chunks.length === 0) return;
      let bestSpeaker = '';
      if (csrcInUtt && !state.sharedCsrcs.has(csrcInUtt) && state.csrcNames.has(csrcInUtt)) {
        bestSpeaker = state.csrcNames.get(csrcInUtt);
      } else {
        let bestScore = -1;
        votes.forEach((score, spk) => {
          const w = score * (isFallbackName(spk) ? 0.15 : 1.0);
          if (w > bestScore) { bestScore = w; bestSpeaker = spk; }
        });
      }
      const fallbackResolved = resolveTrackSpeaker(rec, false);
      if (!bestSpeaker) bestSpeaker = fallbackResolved.name;
      const peerIdInUtt = (fallbackResolved && fallbackResolved.peerId) ? String(fallbackResolved.peerId) : '';
      const confidentInUtt = !isFallbackName(bestSpeaker) && !!bestSpeaker;
      const lowSpeaker = String(bestSpeaker || '').trim().toLowerCase();
      let sourceKind = 'unknown';
      if (lowSpeaker && lowSpeaker === BOT_NAME) {
        sourceKind = 'self_bot';
      } else if ((peerIdInUtt && state.peerBotPeerIds.has(peerIdInUtt)) || (lowSpeaker && state.peerBotNames.has(lowSpeaker))) {
        sourceKind = 'peer_bot';
      } else if (confidentInUtt) {
        sourceKind = 'human';
      }
      rec.lastSpeaker = bestSpeaker;
      rec.utterancesCount += 1;
      state.seq += 1;
      const pcmBytes = concatUint8(chunks);
      state.utteranceQueue.push({
        seq: state.seq,
        trackId: track.id,
        streamId: rec.streamId,
        ssrc: csrcInUtt || rec.lastSsrc,
        csrc: csrcInUtt || null,
        speaker: bestSpeaker,
        peerId: peerIdInUtt || null,
        confident: confidentInUtt,
        sourceKind,
        voicedMs: Math.round(voicedMs),
        startMs: Math.round(startMs),
        endMs: Math.round(speechEndMs),
        speechEndMs: Math.round(speechEndMs),
        sampleRate: SAMPLE_RATE,
        pcmBase64: uint8ToBase64(pcmBytes),
      });
    }

    rec.flush = () => emitUtterance(Date.now());

    processor.onaudioprocess = (ev) => {
      const input = ev.inputBuffer.getChannelData(0);
      let sumSq = 0;
      for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
      const rms = Math.sqrt(sumSq / input.length);
      const pcm = floatToInt16Bytes(input);
      const now = Date.now();
      const isVoiced = rms >= SPEECH_CONT_RMS;
      const resolved = resolveTrackSpeaker(rec, isVoiced);

      if (!rec.active) {
        if (rms >= SPEECH_START_RMS) {
          const preMs = (rec.prerollBytes / 2 / SAMPLE_RATE) * 1000;
          rec.active = true;
          rec.startMs = now - preMs;
          rec.lastVoicedMs = now;
          rec.chunks = [...rec.preroll, pcm];
          rec.preroll = [];
          rec.prerollBytes = 0;
          rec.voicedMs = FRAME_MS;
          rec.silenceMs = 0;
          rec.totalMs = preMs + FRAME_MS;
          rec.activeSsrcInUtterance = resolved.ssrc;
          rec.activeCsrcInUtterance = resolved.csrc || null;
          rec.activeSpeakerInUtterance = resolved.confident ? resolved.name : '';
          rec.speakerVotes.set(resolved.name, rms);
        } else {
          pushPreroll(rec, pcm);
        }
      } else {
        if (rms >= SPEECH_CONT_RMS) {
          rec.preroll = [];
          rec.prerollBytes = 0;
          rec.chunks.push(pcm);
          rec.totalMs += FRAME_MS;
          rec.voicedMs += FRAME_MS;
          rec.silenceMs = 0;
          rec.lastVoicedMs = now;
          rec.speakerVotes.set(resolved.name, (rec.speakerVotes.get(resolved.name) || 0) + rms);
        } else {
          rec.chunks.push(pcm);
          rec.totalMs += FRAME_MS;
          rec.silenceMs += FRAME_MS;
          pushPreroll(rec, pcm);
        }
        const dynSilenceMs = (state.voiceTuning && state.voiceTuning.shortSilenceMs) || SILENCE_SPLIT_MS;
        const dynMaxMs = (state.voiceTuning && state.voiceTuning.maxTurnMs) || MAX_UTTERANCE_MS;
        if (rec.silenceMs >= dynSilenceMs || rec.totalMs >= dynMaxMs) {
          emitUtterance(now);
        }
      }
    };

    rec.teardown = () => {
      try { rec.flush(); } catch (_e) {}
      try { processor.disconnect(); source.disconnect(); zeroGain.disconnect(); } catch (_e) {}
      if (sinkAudio && sinkAudio.parentNode) sinkAudio.parentNode.removeChild(sinkAudio);
      state.capturedTracks.delete(track.id);
    };
    track.addEventListener('ended', () => rec.teardown());
    if (state.platformHooks.onTrackRecorder) state.platformHooks.onTrackRecorder(rec);
  }

  // 2. Hook RTCPeerConnection (skip sendonly transceivers)
  const OrigPC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
  if (OrigPC) {
    function WrappedRTCPeerConnection(...args) {
      const pc = new OrigPC(...args);
      state.pcs.push(pc);
      pc.addEventListener('track', (ev) => {
        try {
          if (ev.track && ev.track.kind === 'audio') {
            const tr = ev.transceiver;
            if (tr && (tr.direction === 'sendonly' || tr.currentDirection === 'sendonly')) return;
            const stream = (ev.streams && ev.streams[0]) || null;
            attachTrackRecorder(ev.track, stream, ev.receiver || null, tr || null);
          }
        } catch (_e) {}
      });
      return pc;
    }
    WrappedRTCPeerConnection.prototype = OrigPC.prototype;
    Object.assign(WrappedRTCPeerConnection, OrigPC);
    window.RTCPeerConnection = WrappedRTCPeerConnection;
    if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = WrappedRTCPeerConnection;
  }

  // 3. Hook HTMLMediaElement.prototype.srcObject (skip internal NetEq sinks)
  const mediaProto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
  const srcObjDesc = mediaProto ? Object.getOwnPropertyDescriptor(mediaProto, 'srcObject') : null;
  if (srcObjDesc && srcObjDesc.set) {
    Object.defineProperty(mediaProto, 'srcObject', {
      configurable: true,
      enumerable: srcObjDesc.enumerable,
      get: srcObjDesc.get,
      set(val) {
        srcObjDesc.set.call(this, val);
        if (this && (this._internalSink || (this.hasAttribute && this.hasAttribute('data-internal-sink')))) return;
        try {
          if (val && typeof val.getAudioTracks === 'function') {
            ensureAudioContext();
            val.getAudioTracks().forEach((t) => attachTrackRecorder(t, val, null, null));
          }
        } catch (_e) {}
      },
    });
  }

  // 4. Periodic transceiver & DOM scan (skip sendonly and internal sinks)
  function scanCore() {
    try {
      state.pcs.forEach((pc) => {
        if (!pc || pc.connectionState === 'closed') return;
        const trs = pc.getTransceivers ? pc.getTransceivers() : [];
        trs.forEach((tr) => {
          if (!tr || tr.direction === 'sendonly' || tr.currentDirection === 'sendonly' || tr.currentDirection === 'stopped') return;
          const recvr = tr.receiver;
          const trk = recvr && recvr.track;
          if (trk && trk.kind === 'audio' && trk.readyState === 'live') {
            attachTrackRecorder(trk, null, recvr, tr);
          }
        });
      });
      document.querySelectorAll('video, audio').forEach((el) => {
        if (el._internalSink || (el.hasAttribute && el.hasAttribute('data-internal-sink'))) return;
        const so = el.srcObject;
        if (so && typeof so.getAudioTracks === 'function') {
          so.getAudioTracks().forEach((t) => attachTrackRecorder(t, so, null, null));
        }
      });
      if (state.platformHooks.scanDom) state.platformHooks.scanDom();
    } catch (_e) {}
  }
  setInterval(scanCore, 250);

  // 5. Public bridge API (consistent across all platforms)
  window.__callegaPlayWav = async (b64Audio, opts) => {
    const bus = ensureMicBus();
    if (!bus || !bus.ctx) return { ok: false, error: 'WebAudio unavailable' };
    if (bus.ctx.state === 'suspended') {
      try { await bus.ctx.resume(); } catch (_e) {}
    }
    const bin = atob(b64Audio);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    let audioBuf = decodePcmWavToAudioBuffer(bus.ctx, bytes);
    if (!audioBuf) audioBuf = await bus.ctx.decodeAudioData(bytes.buffer.slice(0));
    if (!audioBuf || !audioBuf.duration) return { ok: false, error: 'Decoded empty audio buffer' };

    const nowCtx = bus.ctx.currentTime;
    const warmupSec = (opts && typeof opts.warmupSec === 'number') ? opts.warmupSec : 0.06;
    const startAt = Math.max(nowCtx + warmupSec, bus.playUntilTime || 0);
    const src = bus.ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(bus.ttsGain);
    bus.activeSources.push(src);
    src.onended = () => {
      const idx = bus.activeSources.indexOf(src);
      if (idx >= 0) bus.activeSources.splice(idx, 1);
      try { src.disconnect(); } catch (_e) {}
    };
    src.start(startAt);
    bus.playUntilTime = startAt + audioBuf.duration + 0.06;
    const totalWaitSec = (bus.playUntilTime - nowCtx) + 0.16;
    bus.speakingUntilMs = Date.now() + Math.ceil(totalWaitSec * 1000);
    return { ok: true, durationSec: Math.round(audioBuf.duration * 100) / 100, ctxSampleRate: bus.ctx.sampleRate };
  };

  window.__callegaStopPlayback = () => {
    const bus = state.micBus;
    if (!bus) return 0;
    let stopped = 0;
    const active = (bus.activeSources || []).slice();
    bus.activeSources = [];
    for (const src of active) {
      try { src.stop(0); stopped += 1; } catch (_e) {}
      try { src.disconnect(); } catch (_e) {}
    }
    bus.playUntilTime = 0;
    bus.speakingUntilMs = 0;
    return stopped;
  };

  window.__callegaIsSpeaking = () => {
    const bus = state.micBus;
    if (!bus || !bus.ctx) return false;
    if (bus.activeSources && bus.activeSources.length > 0) return true;
    if (bus.playUntilTime && bus.ctx.currentTime < bus.playUntilTime + 0.10) return true;
    if (bus.speakingUntilMs && Date.now() < bus.speakingUntilMs) return true;
    return false;
  };

  window.__callegaPlayWakeChime = async (opts) => {
    const bus = ensureMicBus();
    if (!bus || !bus.ctx || !bus.ttsGain) return { ok: false, error: 'WebAudio unavailable' };
    if (bus.ctx.state === 'suspended') {
      try { await bus.ctx.resume(); } catch (_e) {}
    }
    const durationSec = (opts && typeof opts.durationSec === 'number' && opts.durationSec > 0.03 && opts.durationSec <= 0.5)
      ? opts.durationSec
      : 0.12;
    const peakGain = (opts && typeof opts.gain === 'number' && opts.gain > 0 && opts.gain <= 0.4)
      ? opts.gain
      : 0.12;
    const now = bus.ctx.currentTime + 0.005;
    const env = bus.ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(peakGain, now + 0.018);
    env.gain.setValueAtTime(peakGain * 0.85, now + durationSec * 0.55);
    env.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);
    env.connect(bus.ttsGain);

    const osc1 = bus.ctx.createOscillator();
    const osc2 = bus.ctx.createOscillator();
    const h2Gain = bus.ctx.createGain();
    osc1.type = 'sine';
    osc2.type = 'sine';
    osc1.frequency.setValueAtTime(587.33, now);
    osc2.frequency.setValueAtTime(880.0, now);
    h2Gain.gain.value = 0.42;
    osc1.connect(env);
    osc2.connect(h2Gain);
    h2Gain.connect(env);
    osc1.onended = () => {
      try { osc1.disconnect(); } catch (_e) {}
      try { osc2.disconnect(); } catch (_e) {}
      try { h2Gain.disconnect(); } catch (_e) {}
      try { env.disconnect(); } catch (_e) {}
    };
    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + durationSec + 0.01);
    osc2.stop(now + durationSec + 0.01);
    return { ok: true, durationMs: Math.round(durationSec * 1000) };
  };

  window.__callegaAvatar = {
    setState(nextState, meta) {
      const allowed = ['listening', 'thinking', 'speaking', 'muted', 'quiet'];
      const norm = String(nextState || '').trim().toLowerCase();
      const target = allowed.includes(norm) ? norm : 'listening';
      state.avatarDesired.mode = target;
      if (meta && typeof meta.subtitle === 'string') state.avatarDesired.subtitle = meta.subtitle.slice(0, 48);
      if (meta && typeof meta.decisionCard === 'string') state.avatarDesired.decisionCard = meta.decisionCard.slice(0, 140);
      const av = state.avatarBus;
      if (av) {
        av.mode = state.avatarDesired.mode;
        av.subtitle = state.avatarDesired.subtitle;
        av.decisionCard = state.avatarDesired.decisionCard;
        renderAvatarFrame(av, true);
      }
      const effectiveState = window.__callegaIsSpeaking() ? 'speaking' : state.avatarDesired.mode;
      return {
        ok: true,
        initialized: !!av,
        state: state.avatarDesired.mode,
        effectiveState,
        trackLive: !!(av && av.masterTrack && av.masterTrack.readyState === 'live'),
      };
    },
    getState() {
      const av = state.avatarBus;
      const speaking = window.__callegaIsSpeaking();
      if (!av) {
        const mode = state.avatarDesired ? state.avatarDesired.mode : 'muted';
        return {
          initialized: false,
          state: mode,
          effectiveState: speaking ? 'speaking' : mode,
          subtitle: state.avatarDesired ? state.avatarDesired.subtitle : '',
          decisionCard: state.avatarDesired ? state.avatarDesired.decisionCard : '',
          rms: 0,
          frameCount: 0,
          trackLive: false,
        };
      }
      const effectiveState = speaking ? 'speaking' : av.mode;
      return {
        initialized: true,
        state: av.mode,
        effectiveState,
        subtitle: av.subtitle,
        decisionCard: av.decisionCard,
        rms: Math.round(av.smoothRms * 1000) / 1000,
        frameCount: av.frameCount,
        width: AVATAR_W,
        height: AVATAR_H,
        fps: AVATAR_FPS,
        trackLive: !!(av.masterTrack && av.masterTrack.readyState === 'live'),
      };
    },
    setDecisionCard(text) {
      const card = typeof text === 'string' ? text.trim().slice(0, 140) : '';
      state.avatarDesired.decisionCard = card;
      const av = state.avatarBus;
      if (av) {
        av.decisionCard = card;
        renderAvatarFrame(av, true);
      }
      return { ok: true, decisionCard: card };
    },
    setEnabled(flag) {
      const nextEnabled = !!flag;
      state.avatarDesired.enabled = nextEnabled;
      const av = state.avatarBus;
      if (av) {
        av.enabled = nextEnabled;
        if (av.masterTrack) { try { av.masterTrack.enabled = nextEnabled; } catch (_e) {} }
        av.issuedTracks.forEach((t) => { try { t.enabled = nextEnabled; } catch (_e) {} });
      }
      return nextEnabled;
    },
  };

  function classifyRecSource(rec) {
    const resolved = resolveTrackSpeaker(rec, true);
    const spk = String((rec.activeSpeakerInUtterance || (resolved && resolved.name) || rec.lastSpeaker || '')).trim();
    const low = spk.toLowerCase();
    const pid = (resolved && resolved.peerId) ? String(resolved.peerId) : '';
    const confident = !!spk && !isFallbackName(spk) && (!!rec.activeSpeakerInUtterance || !!(resolved && resolved.confident));
    let sourceKind = 'unknown';
    if (low && low === BOT_NAME) {
      sourceKind = 'self_bot';
    } else if ((pid && state.peerBotPeerIds.has(pid)) || (low && state.peerBotNames.has(low))) {
      sourceKind = 'peer_bot';
    } else if (confident) {
      sourceKind = 'human';
    }
    return { speaker: spk, peerId: pid, confident, sourceKind };
  }

  window.__callegaSetRoomRoster = (bots) => {
    state.peerBotNames = new Set();
    state.peerBotPeerIds = new Set();
    if (Array.isArray(bots)) {
      for (const b of bots) {
        if (!b || typeof b !== 'object') continue;
        const dn = String(b.display_name || b.displayName || '').trim().toLowerCase();
        if (dn) state.peerBotNames.add(dn);
        if (Array.isArray(b.aliases)) {
          for (const a of b.aliases) {
            const al = String(a || '').trim().toLowerCase();
            if (al) state.peerBotNames.add(al);
          }
        }
        const pid = String(b.platform_peer_id || b.platformPeerId || '').trim();
        if (pid) state.peerBotPeerIds.add(pid);
      }
    }
    return { names: state.peerBotNames.size, peerIds: state.peerBotPeerIds.size };
  };

  window.__callegaConfigureVoice = (opts) => {
    if (!opts || typeof opts !== 'object') return state.voiceTuning;
    if (typeof opts.shortSilenceMs === 'number' && opts.shortSilenceMs >= 300 && opts.shortSilenceMs <= 2000) {
      state.voiceTuning.shortSilenceMs = Math.round(opts.shortSilenceMs);
    }
    if (typeof opts.maxTurnMs === 'number' && opts.maxTurnMs >= 5000 && opts.maxTurnMs <= 25000) {
      state.voiceTuning.maxTurnMs = Math.round(opts.maxTurnMs);
    }
    if (typeof opts.bargeInMs === 'number' && opts.bargeInMs >= 150 && opts.bargeInMs <= 1000) {
      state.voiceTuning.bargeInMs = Math.round(opts.bargeInMs);
    }
    return state.voiceTuning;
  };

  window.__callegaOpenMicGate = (leaseId, fence, ttlMs) => {
    const gate = state.micGate;
    if (gate.watchdogTimer) {
      clearTimeout(gate.watchdogTimer);
      gate.watchdogTimer = null;
    }
    const effTtl = Math.max(400, Math.min(Number(ttlMs) || 2000, 15000));
    gate.leaseId = String(leaseId || '');
    gate.fence = Number(fence) || 0;
    gate.expiresAtMs = Date.now() + effTtl;
    gate.watchdogTimer = setTimeout(() => {
      // Local mic_watchdog_v1: auto-stop WebAudio if floor lease expires unrenewed
      if (gate.expiresAtMs > 0 && Date.now() >= gate.expiresAtMs - 20) {
        window.__callegaStopPlayback();
        gate.leaseId = '';
        gate.expiresAtMs = 0;
        gate.watchdogTimer = null;
      }
    }, effTtl);
    return { ok: true, leaseId: gate.leaseId, fence: gate.fence, ttlMs: effTtl };
  };

  window.__callegaCloseMicGate = () => {
    const gate = state.micGate;
    if (gate.watchdogTimer) {
      clearTimeout(gate.watchdogTimer);
      gate.watchdogTimer = null;
    }
    gate.leaseId = '';
    gate.expiresAtMs = 0;
    return window.__callegaStopPlayback();
  };

  window.__callegaGetActiveSources = (minVoicedMs) => {
    const threshold = (typeof minVoicedMs === 'number' && minVoicedMs > 0) ? minVoicedMs : MIN_VOICED_MS;
    const out = [];
    state.capturedTracks.forEach((rec) => {
      if (!rec.active || rec.silenceMs > 200 || rec.voicedMs < threshold) return;
      const info = classifyRecSource(rec);
      out.push({
        trackId: rec.track ? rec.track.id : '',
        speaker: info.speaker,
        peerId: info.peerId || null,
        sourceKind: info.sourceKind,
        voicedMs: Math.round(rec.voicedMs),
        silenceMs: Math.round(rec.silenceMs),
      });
    });
    return out;
  };

  window.__callegaIsRemoteSpeaking = (minVoicedMs) => {
    const threshold = (typeof minVoicedMs === 'number' && minVoicedMs > 0)
      ? minVoicedMs
      : ((state.voiceTuning && state.voiceTuning.bargeInMs) || 300);
    let humanSpeaking = false;
    state.capturedTracks.forEach((rec) => {
      if (rec.active && rec.voicedMs >= threshold && rec.silenceMs <= 200) {
        const info = classifyRecSource(rec);
        // Two-phase barge-in triggers ONLY on confirmed human speakers (never peer_bot / unknown)
        if (info.sourceKind === 'human') humanSpeaking = true;
      }
    });
    return humanSpeaking;
  };

  window.__flushAllTracks = () => {
    state.capturedTracks.forEach((rec) => {
      try { if (rec.flush) rec.flush(); } catch (_e) {}
    });
    return state.utteranceQueue.length;
  };

  window.__callegaDrainAudio = () => {
    ensureAudioContext();
    scanCore();
    const utterances = state.utteranceQueue.slice();
    state.utteranceQueue = [];
    const participants = new Set();
    const addPart = (v) => {
      const c = cleanName(v);
      if (c && !isFallbackName(c)) participants.add(c);
    };
    if (state.goloomPeers.size > 0) state.goloomPeers.forEach((p) => addPart(p.name));
    else state.peerNames.forEach(addPart);
    state.domParticipants.forEach(addPart);
    let liveTracks = 0;
    let remoteSpeaking = false;
    const activeSources = [];
    const bargeThreshold = (state.voiceTuning && state.voiceTuning.bargeInMs) || 300;
    state.capturedTracks.forEach((rec) => {
      if (rec.track && rec.track.readyState === 'live') liveTracks += 1;
      if (rec.active && rec.voicedMs >= MIN_VOICED_MS && rec.silenceMs <= 200) {
        const info = classifyRecSource(rec);
        activeSources.push({
          trackId: rec.track ? rec.track.id : '',
          speaker: info.speaker,
          peerId: info.peerId || null,
          sourceKind: info.sourceKind,
          voicedMs: Math.round(rec.voicedMs),
        });
        if (info.sourceKind === 'human' && rec.voicedMs >= bargeThreshold) {
          remoteSpeaking = true;
        }
      }
    });
    return {
      utterances,
      activeTracks: liveTracks,
      remoteSpeaking,
      activeSources,
      selfPeerId: state.selfParticipantId || null,
      participants: Array.from(participants),
    };
  };

  // 6. Platform-specific signaling & DOM attribution hook
  __CALLEGA_PLATFORM_HOOK__
})();
"""
