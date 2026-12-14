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


def build_core_webrtc_js(
    *,
    bot_guest_name: str = "Callega",
    platform_hook_js: str = "",
    override_gum: bool = True,
    pooled_sfu_mode: bool = False,
    frame_size: int = 1024,
    silence_split_ms: int = 680,
) -> str:
    """Assemble the full pre-navigation WebRTC init-script with an optional platform hook module."""
    guest_json = json.dumps((bot_guest_name or "Callega").strip())
    gum_json = "true" if override_gum else "false"
    pooled_json = "true" if pooled_sfu_mode else "false"
    return (
        _CORE_WEBRTC_TEMPLATE
        .replace("__CALLEGA_BOT_GUEST_NAME__", guest_json)
        .replace("__CALLEGA_OVERRIDE_GUM__", gum_json)
        .replace("__CALLEGA_POOLED_SFU__", pooled_json)
        .replace("__CALLEGA_FRAME_SIZE__", str(int(frame_size)))
        .replace("__CALLEGA_SILENCE_SPLIT_MS__", str(int(silence_split_ms)))
        .replace("__CALLEGA_PLATFORM_HOOK__", platform_hook_js or "// no extra platform hook")
    )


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

  const BOT_NAME = (__CALLEGA_BOT_GUEST_NAME__ || 'Callega').trim().toLowerCase();
  const OVERRIDE_GUM = __CALLEGA_OVERRIDE_GUM__;
  const POOLED_SFU = __CALLEGA_POOLED_SFU__;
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

    const masterTrack = dst.stream.getAudioTracks()[0] || null;
    if (masterTrack) {
      masterTrack.enabled = true;
      state.localTrackIds.add(masterTrack.id);
    }
    state.micBus = {
      ctx, dst, keepOsc, zeroGain, ttsGain, monGain, masterTrack,
      trackIds: new Set(masterTrack ? [masterTrack.id] : []),
      issuedTracks: [],
      activeSources: [],
      playUntilTime: 0,
      speakingUntilMs: 0,
    };
    return state.micBus;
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
            const audioLabel = (matched && matched.label) || 'Virtual Microphone';
            const audioDeviceId = (matched && matched.deviceId) || 'default';
            const audioGroupId = (matched && matched.groupId) || 'default';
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
