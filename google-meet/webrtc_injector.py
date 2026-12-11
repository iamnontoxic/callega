"""Browser init-script for driverless WebAudio virtual mic and per-speaker WebRTC capture in Google Meet.

Injected via ``BrowserContext.add_init_script`` BEFORE any page script runs:
  1. Overrides ``navigator.mediaDevices.getUserMedia`` with a 48 kHz WebAudio virtual microphone
     bus (``state.micBus``) so TTS audio plays directly into outbound WebRTC senders without
     VB-Cable/BlackHole or Chrome's 440 Hz synthetic fake-mic beep.
  2. Hooks ``RTCPeerConnection`` and ``HTMLMediaElement.prototype.srcObject`` to capture every
     remote audio ``MediaStreamTrack`` on an isolated 16 kHz WebAudio pipeline with a hidden
     NetEq pull sink.
  3. Segments utterances with a low-latency RMS VAD (~128 ms frame buffer, ~480 ms silence split)
     and attributes speakers using RTP CSRC/SSRC, Google Meet DOM participant tiles
     (``[data-participant-id]``, ``[data-self-name]``, active voice indicators), and live
     DOM-caption speaker hints.
"""

from __future__ import annotations

import json


def build_webrtc_init_script(bot_guest_name: str = "Hermes Agent", *, override_gum: bool = True) -> str:
    """Return the JS init script configured with *bot_guest_name* so self-labels are ignored."""
    guest_json = json.dumps((bot_guest_name or "Hermes Agent").strip())
    gum_json = "true" if override_gum else "false"
    return (
        _WEBRTC_TEMPLATE
        .replace("__HERMES_BOT_GUEST_NAME__", guest_json)
        .replace("__HERMES_OVERRIDE_GUM__", gum_json)
    )


_WEBRTC_TEMPLATE = r"""
(() => {
  if (window.__hermesMeetWebrtcInstalled) return;
  window.__hermesMeetWebrtcInstalled = true;

  try {
    Object.defineProperty(navigator, 'webdriver', { configurable: true, get: () => undefined });
  } catch (_e) {}
  try {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  } catch (_e) {}

  const BOT_NAME = (__HERMES_BOT_GUEST_NAME__ || 'Hermes Agent').trim().toLowerCase();
  const OVERRIDE_GUM = __HERMES_OVERRIDE_GUM__;
  const SAMPLE_RATE = 16000;
  const FRAME_SIZE = 2048; // ~128ms at 16kHz
  const FRAME_MS = (FRAME_SIZE / SAMPLE_RATE) * 1000;
  const SPEECH_START_RMS = 0.008;
  const SPEECH_CONT_RMS = 0.0045;
  const SILENCE_SPLIT_SHORT_MS = 660;
  const SILENCE_SPLIT_LONG_MS = 740;
  const MAX_UTTERANCE_MS = 12000;
  const MIN_VOICED_MS = 220;
  const PREROLL_MS = 288; // 288ms circular PCM ring pre-roll (~250-320ms)
  const PREROLL_BYTES = Math.floor((SAMPLE_RATE * PREROLL_MS) / 1000) * 2;

  const state = {
    seq: 0,
    pcs: [],
    csrcNames: new Map(),      // String(csrc) -> name
    nameToCsrc: new Map(),     // name -> String(csrc)
    lastUnboundCsrc: { csrc: '', ts: 0 },
    domUnmutedPeers: new Set(),
    localTrackIds: new Set(),
    capturedTracks: new Map(), // track.id -> TrackRecorder
    utteranceQueue: [],
    peerNames: new Map(),      // participantId / peerId -> name
    streamNames: new Map(),    // streamId -> name
    trackNames: new Map(),     // trackId -> name
    midNames: new Map(),       // mid -> name
    ssrcNames: new Map(),      // String(ssrc) -> name
    domParticipants: new Set(),
    fallbackOrder: new Map(),  // stable key -> 'Участник N'
    fallbackCounter: 0,
    activeDomSpeakers: [],     // [{name, ts, weight}]
    audioCtx: null,
    micBus: null,
    sinkContainer: null,
  };

  function cleanName(raw) {
    if (typeof raw !== 'string') return '';
    let s = raw.replace(/\s+/g, ' ').trim();
    if (!s || s.length > 80) return '';
    // Strip common Meet trailing decorations like '(Presentation)' or ', Muted'
    s = s.replace(/\s*\((?:you|вы|presentation|презентация)\)\s*$/i, '').trim();
    if (!s) return '';
    const low = s.toLowerCase();
    if (
      low === BOT_NAME ||
      low === 'you' ||
      low === 'вы' ||
      low === 'unknown' ||
      low.includes('(you)') ||
      low.includes('(вы)')
    ) {
      return '';
    }
    // Ignore Google Meet UI chrome, toolbar buttons, status banners, and pre-join controls
    if (/^(?:join now|ask to join|switch here|other ways to join|join here too|got it|dismiss|close|leave call|return to home screen|turn on microphone|turn off microphone|turn on camera|turn off camera|turn on captions|turn off captions|captions|settings|more options|meeting details|people|participants|chat with everyone|activities|host controls|present now|raise hand|send a reaction|pin to screen|unpin|mute|unmute|keep_off|mic_off|mic|videocam|videocam_off|more_vert|call_end|closed_caption|you[’']re the only one here|asking to join.*|continue without microphone.*|присоединиться|попросить войти|понятно|закрыть|покинуть встречу|выключить микрофон|отключить микрофон|включить микрофон|выключить камеру|включить камеру|субтитры|участники|чат|действия|ещё|еще|настройки)$/i.test(s)) {
      return '';
    }
    // Filter Material icon ligature tokens (single snake_case ASCII words like 'visual_effects', 'frame_person')
    if (/^[a-z]+(?:_[a-z0-9]+)+$/.test(s)) {
      return '';
    }
    return s;
  }

  function isFallbackName(name) {
    return /^(?:Участник|Participant) \d+$/.test(String(name || ''));
  }

  function bindCsrc(csrc, name) {
    const clean = cleanName(name);
    if (!csrc || !clean || isFallbackName(clean)) return;
    const key = String(csrc);
    state.csrcNames.set(key, clean);
    state.nameToCsrc.set(clean, key);
    for (const u of state.utteranceQueue) {
      if (u.csrc === key && (!u.speaker || isFallbackName(u.speaker))) {
        u.speaker = clean;
      }
    }
    state.capturedTracks.forEach((r) => {
      if (r.active && r.activeCsrcInUtterance === key) {
        r.speakerVotes.set(clean, (r.speakerVotes.get(clean) || 0) + 4.0);
      }
    });
  }

  function stableFallback(key) {
    const k = String(key || 'unknown');
    if (!state.fallbackOrder.has(k)) {
      state.fallbackCounter += 1;
      state.fallbackOrder.set(k, 'Участник ' + state.fallbackCounter);
    }
    return state.fallbackOrder.get(k);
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
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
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
      ctx,
      dst,
      keepOsc,
      zeroGain,
      ttsGain,
      monGain,
      masterTrack,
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
    let audioFormat = 0;
    let numChannels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let dataOffset = -1;
    let dataSize = 0;
    let off = 12;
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
    if (audioFormat === 3 && bitsPerSample === 32) {
      const frames = Math.floor(dataSize / (numChannels * 4));
      if (frames <= 0) return null;
      const buf = ctx.createBuffer(numChannels, frames, sampleRate);
      for (let ch = 0; ch < numChannels; ch++) {
        const out = buf.getChannelData(ch);
        for (let i = 0; i < frames; i++) {
          out[i] = dv.getFloat32(dataOffset + (i * numChannels + ch) * 4, true);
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
          canvas.width = 16;
          canvas.height = 16;
          const ctx2d = canvas.getContext('2d');
          if (ctx2d) {
            ctx2d.fillStyle = '#111';
            ctx2d.fillRect(0, 0, 16, 16);
          }
          const vStream = canvas.captureStream ? canvas.captureStream(1) : null;
          if (vStream) {
            const vMatch = devs.find((d) => d.kind === 'videoinput' && d.label) || devs.find((d) => d.kind === 'videoinput');
            const videoLabel = (vMatch && vMatch.label) || '';
            for (const t of vStream.getVideoTracks()) {
              t.enabled = false;
              if (videoLabel) {
                try { Object.defineProperty(t, 'label', { get: () => videoLabel, configurable: true }); } catch (_e) {}
              }
              state.localTrackIds.add(t.id);
              tracks.push(t);
            }
          }
        }
        if (tracks.length > 0) {
          return new MediaStream(tracks);
        }
      } catch (_e) {}
      const stream = await origGUM(constraints);
      for (const t of stream.getTracks()) state.localTrackIds.add(t.id);
      return stream;
    };
  }

  // 2. Passive SDP & signaling metadata indexing
  function indexSdpMetadata(sdp) {
    if (typeof sdp !== 'string' || sdp.length < 20) return;
    const sections = sdp.split(/\r?\nm=/);
    for (let i = 1; i < sections.length; i++) {
      const sec = sections[i];
      if (!sec.startsWith('audio ')) continue;
      const midMatch = sec.match(/(?:^|\r?\n)a=mid:([^\r\n]+)/);
      const mid = midMatch ? midMatch[1].trim() : '';
      const msidMatch = sec.match(/(?:^|\r?\n)a=msid:([^\s\r\n]+)(?:\s+([^\r\n]+))?/);
      const streamId = msidMatch ? msidMatch[1].trim() : '';
      const trackId = (msidMatch && msidMatch[2]) ? msidMatch[2].trim() : '';
      let mappedName = (streamId && state.peerNames.get(streamId)) || (streamId && state.streamNames.get(streamId)) || '';
      const ssrcRe = /(?:^|\r?\n)a=ssrc:(\d+)\s+(cname|msid):([^\s\r\n]+)/g;
      let m;
      while ((m = ssrcRe.exec(sec)) !== null) {
        const ssrc = m[1];
        const token = m[3];
        const peerNm = state.peerNames.get(token) || state.streamNames.get(token) || mappedName;
        if (peerNm) {
          mappedName = peerNm;
          state.ssrcNames.set(ssrc, peerNm);
        }
      }
      if (mappedName) {
        if (mid) state.midNames.set(mid, mappedName);
        if (streamId) state.streamNames.set(streamId, mappedName);
        if (trackId) state.trackNames.set(trackId, mappedName);
      }
    }
  }

  function indexSignalingObject(obj, inheritedName, depth) {
    if (!obj || typeof obj !== 'object' || depth > 8) return;
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length && i < 160; i++) {
        indexSignalingObject(obj[i], inheritedName, depth + 1);
      }
      return;
    }
    if (typeof obj.sdp === 'string') {
      indexSdpMetadata(obj.sdp);
    }
    const peerId = obj.participantId || obj.participant_id || obj.peerId || obj.peer_id || obj.endpointId || obj.deviceId || obj.id;
    const candidateRaw =
      obj.displayName || obj.display_name || obj.fullName || obj.full_name ||
      obj.participantName || obj.speakerName || obj.userName;
    const directName = cleanName(candidateRaw);
    const knownPeerName = (!directName && peerId && (typeof peerId === 'string' || typeof peerId === 'number'))
      ? (state.peerNames.get(String(peerId)) || '')
      : '';
    const name = directName || knownPeerName || inheritedName || '';
    if (name) {
      if (peerId && (typeof peerId === 'string' || typeof peerId === 'number')) {
        state.peerNames.set(String(peerId), name);
      }
      const streamId = obj.streamId || obj.stream_id || obj.msid;
      if (streamId && typeof streamId === 'string') {
        state.streamNames.set(streamId.split(' ')[0], name);
      }
      const trackId = obj.trackId || obj.track_id || obj.audioTrackId;
      if (trackId && typeof trackId === 'string') {
        state.trackNames.set(trackId, name);
      }
      const ssrcs = [];
      if (obj.ssrc !== undefined && obj.ssrc !== null) ssrcs.push(obj.ssrc);
      if (obj.csrc !== undefined && obj.csrc !== null) ssrcs.push(obj.csrc);
      if (Array.isArray(obj.ssrcs)) ssrcs.push(...obj.ssrcs);
      for (const s of ssrcs) {
        if (typeof s === 'number' || (typeof s === 'string' && /^\d+$/.test(s))) {
          state.ssrcNames.set(String(s), name);
          bindCsrc(String(s), name);
        }
      }
    }
    for (const k of Object.keys(obj)) {
      const val = obj[k];
      if (val && typeof val === 'object') {
        indexSignalingObject(val, name, depth + 1);
      }
    }
  }

  // 3. Google Meet DOM participant tile & active-speaker scanner
  function isSelfTile(tile) {
    if (!tile || !tile.querySelector) return false;
    const selfEl = tile.querySelector('[data-self-name]');
    if (selfEl) {
      const attr = (selfEl.getAttribute('data-self-name') || '').trim().toLowerCase();
      const txt = (selfEl.innerText || selfEl.textContent || '').trim().toLowerCase();
      // Meet marks the local user's own tile with 'You' / 'Вы' or the bot's own guest name
      if (attr === 'you' || attr === 'вы' || attr === BOT_NAME) {
        if (!txt || txt === 'you' || txt === 'вы' || txt === BOT_NAME || txt.includes('(you)') || txt.includes('(вы)')) {
          return true;
        }
      }
      if (txt === 'you' || txt === 'вы' || txt === BOT_NAME || txt.endsWith('(you)') || txt.endsWith('(вы)')) {
        return true;
      }
    }
    const fullTxt = (tile.innerText || '').trim();
    const firstLine = (fullTxt.split(/\r?\n/)[0] || '').trim().toLowerCase();
    if (firstLine === 'you' || firstLine === 'вы' || firstLine === BOT_NAME || firstLine.endsWith('(you)') || firstLine.endsWith('(вы)')) {
      return true;
    }
    return false;
  }

  function extractMeetTileName(el) {
    let cur = el;
    for (let d = 0; cur && d < 8; d++, cur = cur.parentElement) {
      if (cur === document.body || cur === document.documentElement) break;
      if (cur.querySelectorAll && cur.querySelectorAll('[data-participant-id]').length > 1) break;
      if (isSelfTile(cur)) return '';

      const pid = cur.getAttribute && (cur.getAttribute('data-participant-id') || cur.getAttribute('data-requested-participant-id'));
      // Meet tile name selectors across layouts (grid tile, filmstrip, sidebar listitem)
      const nameSelectors = [
        '[data-self-name]',
        'div.zs7s8d',
        'div.dwSJ2e',
        'div.zWGUib',
        'div.KcIKyf',
        '[jsname="r4nke"]',
        'span.notranslate',
        '[class*="participantName" i]',
      ];
      for (const sel of nameSelectors) {
        const nodes = cur.querySelectorAll ? cur.querySelectorAll(sel) : [];
        for (const node of nodes) {
          const txt = cleanName((node.innerText || node.textContent || '').split(/\r?\n/)[0] || '');
          if (txt) {
            if (pid) state.peerNames.set(String(pid), txt);
            return txt;
          }
          const selfAttr = cleanName(node.getAttribute && (node.getAttribute('data-self-name') || ''));
          if (selfAttr) {
            if (pid) state.peerNames.set(String(pid), selfAttr);
            return selfAttr;
          }
        }
      }
      if (cur.getAttribute) {
        const aria = cur.getAttribute('aria-label') || '';
        if (aria && (pid || cur.getAttribute('role') === 'listitem')) {
          const firstPart = cleanName(aria.split(',')[0]);
          if (firstPart && firstPart.length <= 60) {
            if (pid) state.peerNames.set(String(pid), firstPart);
            return firstPart;
          }
        }
      }
      if (pid) {
        const lines = (cur.innerText || '').split(/\r?\n/);
        for (const ln of lines) {
          const c = cleanName(ln);
          if (c) {
            state.peerNames.set(String(pid), c);
            return c;
          }
        }
      }
    }
    return '';
  }

  function isMeetTileSpeaking(tile) {
    if (!tile || !tile.querySelector) return false;
    if (tile.getAttribute('data-speaking') === 'true') return true;
    const cls = String(tile.className || '');
    if (/speaking|active[-_]?speaker|talking/i.test(cls)) return true;
    if (tile.querySelector('[data-speaking="true"], [aria-label*="speaking" i], [class*="speaking" i], [class*="activeSpeaker" i]')) {
      return true;
    }
    // Google Meet renders a 3-bar sound indicator (jscontroller=ES310d / class gjg47c / IisKdb)
    // whose bar transforms change when a participant is actively speaking.
    const eqBars = tile.querySelectorAll('div.gjg47c > div, div.IisKdb > div, [jscontroller="ES310d"] div');
    for (const bar of eqBars) {
      const st = bar.getAttribute('style') || '';
      if (/scale(?:Y|3d)?\((?!0(?:\.0+)?[,)])[0-9.]+/i.test(st)) {
        // Ignore idle min-scale (~0.1-0.2) vs active voice deflection (>0.28)
        const m = st.match(/scaleY?\(([0-9.]+)\)/i);
        if (!m || parseFloat(m[1]) > 0.28) return true;
      }
    }
    return false;
  }

  function isMeetTileMuted(tile) {
    if (!tile || !tile.querySelector) return false;
    if (tile.querySelector('[data-is-muted="true"], [aria-label*="muted" i], [aria-label*="микрофон отключен" i], [aria-label*="микрофон выключен" i]')) {
      return true;
    }
    return false;
  }

  function scanDomParticipants() {
    try {
      state.pcs.forEach((pc) => {
        try {
          if (pc.connectionState === 'closed') return;
          if (pc.remoteDescription && pc.remoteDescription.sdp) indexSdpMetadata(pc.remoteDescription.sdp);
          const trs = pc.getTransceivers ? pc.getTransceivers() : [];
          trs.forEach((tr) => {
            if (!tr || tr.direction === 'sendonly' || tr.currentDirection === 'sendonly' || tr.currentDirection === 'stopped') return;
            const recvr = tr.receiver;
            const trk = recvr && recvr.track;
            if (trk && trk.kind === 'audio' && trk.readyState === 'live') {
              attachTrackRecorder(trk, null, recvr, tr);
            }
          });
        } catch (_e) {}
      });

      const mediaEls = document.querySelectorAll('video, audio');
      mediaEls.forEach((el) => {
        if (el._hermesInternalSink || (el.hasAttribute && el.hasAttribute('data-hermes-sink'))) return;
        const so = el.srcObject;
        if (so && typeof so.getTracks === 'function') {
          so.getAudioTracks().forEach((t) => attachTrackRecorder(t, so, null, null));
          const tileName = extractMeetTileName(el);
          if (tileName) {
            if (so.id) state.streamNames.set(so.id, tileName);
            so.getAudioTracks().forEach((t) => state.trackNames.set(t.id, tileName));
          }
        }
      });

      const now = Date.now();
      const tiles = document.querySelectorAll('[data-participant-id], [data-requested-participant-id], [role="listitem"][data-participant-id]');
      if (tiles.length > 0) {
        state.domParticipants.clear();
        state.domUnmutedPeers.clear();
      }
      tiles.forEach((tile) => {
        if (isSelfTile(tile)) return;
        const nm = extractMeetTileName(tile);
        if (!nm) return;
        state.domParticipants.add(nm);
        if (!isMeetTileMuted(tile)) {
          state.domUnmutedPeers.add(nm);
        }
        if (isMeetTileSpeaking(tile)) {
          state.activeDomSpeakers.push({ name: nm, ts: now, weight: 2.0 });
        }
      });

      if (state.activeDomSpeakers.length > 50) {
        state.activeDomSpeakers = state.activeDomSpeakers.filter((x) => now - x.ts < 5000);
      }
    } catch (_e) {}
  }
  setInterval(scanDomParticipants, 450);

  // 4. WebAudio 16 kHz capture & VAD pipeline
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
      div.setAttribute('data-hermes-meet-sinks', '1');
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
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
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

  function resolveTrackSpeaker(rec, isVoiced) {
    const direct = cleanName(rec.track._hermesSpeaker || (rec.stream && rec.stream._hermesSpeaker) || '');
    if (direct) return { name: direct, ssrc: rec.lastSsrc, csrc: rec.lastCsrc || null };

    const now = Date.now();
    let activeCsrc = null;
    let csrcFresh = false;
    let activeSsrc = null;
    if (rec.receiver) {
      try {
        const csrcs = rec.receiver.getContributingSources ? rec.receiver.getContributingSources() : [];
        let bestC = null;
        for (const entry of csrcs) {
          const age = typeof entry.timestamp === 'number' ? Math.abs(now - entry.timestamp) : 0;
          if (age > 1600) continue;
          const lvl = typeof entry.audioLevel === 'number' ? entry.audioLevel : (1.0 - Math.min(age, 1500) / 3000);
          if (!bestC || lvl > bestC.lvl) bestC = { src: String(entry.source), lvl, age };
        }
        if (bestC) {
          activeCsrc = bestC.src;
          csrcFresh = bestC.age <= 750;
        }
        const ssrcs = rec.receiver.getSynchronizationSources ? rec.receiver.getSynchronizationSources() : [];
        let bestS = null;
        for (const entry of ssrcs) {
          const age = typeof entry.timestamp === 'number' ? Math.abs(now - entry.timestamp) : 0;
          if (age > 1600) continue;
          const lvl = typeof entry.audioLevel === 'number' ? entry.audioLevel : 0.5;
          if (!bestS || lvl > bestS.lvl) bestS = { src: String(entry.source), lvl };
        }
        if (bestS) activeSsrc = bestS.src;
      } catch (_e) {}
    }

    const effectiveSrc = activeCsrc || activeSsrc;
    if (activeCsrc) {
      rec.lastCsrc = activeCsrc;
      rec.lastSsrc = activeCsrc;
      if (state.csrcNames.has(activeCsrc)) {
        return { name: state.csrcNames.get(activeCsrc), ssrc: activeCsrc, csrc: activeCsrc };
      }
    } else if (activeSsrc) {
      rec.lastSsrc = activeSsrc;
      if (state.ssrcNames.has(activeSsrc)) {
        return { name: state.ssrcNames.get(activeSsrc), ssrc: activeSsrc, csrc: null };
      }
    }

    if (state.trackNames.has(rec.track.id)) {
      return { name: state.trackNames.get(rec.track.id), ssrc: effectiveSrc, csrc: activeCsrc };
    }
    if (rec.mid && state.midNames.has(String(rec.mid))) {
      return { name: state.midNames.get(String(rec.mid)), ssrc: effectiveSrc, csrc: activeCsrc };
    }
    if (rec.streamId && state.streamNames.has(rec.streamId)) {
      return { name: state.streamNames.get(rec.streamId), ssrc: effectiveSrc, csrc: activeCsrc };
    }
    if (rec.streamId && state.peerNames.has(rec.streamId)) {
      return { name: state.peerNames.get(rec.streamId), ssrc: effectiveSrc, csrc: activeCsrc };
    }

    function canAssignToCsrc(nm) {
      const c = cleanName(nm);
      if (!c || isFallbackName(c)) return false;
      if (!activeCsrc) return true;
      const bound = state.nameToCsrc.get(c);
      return !bound || bound === activeCsrc;
    }

    // Active DOM / caption speaker hints
    const vadCandidates = new Set();
    for (const x of state.activeDomSpeakers) {
      if ((now - x.ts) < 2200 && canAssignToCsrc(x.name)) {
        vadCandidates.add(cleanName(x.name));
      }
    }
    if (vadCandidates.size === 1) {
      const chosen = Array.from(vadCandidates)[0];
      if (isVoiced && activeCsrc && csrcFresh) bindCsrc(activeCsrc, chosen);
      return { name: chosen, ssrc: effectiveSrc, csrc: activeCsrc };
    }

    // Single unmuted remote participant in Meet DOM
    const unmutedCandidates = new Set();
    state.domUnmutedPeers.forEach((nm) => {
      if (canAssignToCsrc(nm)) unmutedCandidates.add(nm);
    });
    if (unmutedCandidates.size === 1) {
      const chosen = Array.from(unmutedCandidates)[0];
      if (isVoiced && activeCsrc && csrcFresh) bindCsrc(activeCsrc, chosen);
      return { name: chosen, ssrc: effectiveSrc, csrc: activeCsrc };
    }

    // Single remote participant in call (1-on-1 with bot) or CSRC set-elimination
    const remotePeers = new Set();
    state.domParticipants.forEach((v) => { if (cleanName(v)) remotePeers.add(v); });
    state.peerNames.forEach((v) => { if (cleanName(v)) remotePeers.add(v); });
    if (remotePeers.size === 1) {
      const chosen = Array.from(remotePeers)[0];
      if (isVoiced && activeCsrc && csrcFresh) bindCsrc(activeCsrc, chosen);
      return { name: chosen, ssrc: effectiveSrc, csrc: activeCsrc };
    }
    if (activeCsrc) {
      const unassignedPeers = [];
      remotePeers.forEach((nm) => {
        if (canAssignToCsrc(nm)) unassignedPeers.push(nm);
      });
      if (unassignedPeers.length === 1) {
        const chosen = unassignedPeers[0];
        if (isVoiced && csrcFresh) bindCsrc(activeCsrc, chosen);
        return { name: chosen, ssrc: effectiveSrc, csrc: activeCsrc };
      }
      if (isVoiced && csrcFresh && !state.csrcNames.has(activeCsrc)) {
        state.lastUnboundCsrc = { csrc: activeCsrc, ts: now };
      }
    }

    const fallbackKey = activeCsrc
      ? ('csrc:' + activeCsrc)
      : (activeSsrc ? ('ssrc:' + activeSsrc) : (rec.streamId ? ('stream:' + rec.streamId) : ('track:' + rec.track.id)));
    return { name: stableFallback(fallbackKey), ssrc: effectiveSrc, csrc: activeCsrc };
  }

  function attachTrackRecorder(track, stream, receiver, transceiver) {
    if (!track || track.kind !== 'audio') return;
    if (state.localTrackIds.has(track.id)) return;
    if (state.capturedTracks.has(track.id)) {
      const existing = state.capturedTracks.get(track.id);
      if (stream && !existing.stream) {
        existing.stream = stream;
        existing.streamId = stream.id || existing.streamId;
      }
      if (receiver && !existing.receiver) existing.receiver = receiver;
      if (transceiver && existing.mid === null && transceiver.mid !== null) existing.mid = transceiver.mid;
      return;
    }

    const createPrerollRing = (cap) => ({ buf: new Uint8Array(cap), cap, writePos: 0, filled: 0 });
    const pushPrerollRing = (ring, pcmBytes) => {
      if (!ring || !pcmBytes || !pcmBytes.byteLength) return;
      const cap = ring.cap;
      let src = pcmBytes;
      if (src.byteLength >= cap) {
        src = src.subarray(src.byteLength - cap);
        ring.buf.set(src, 0);
        ring.writePos = 0;
        ring.filled = cap;
        return;
      }
      const firstLen = Math.min(src.byteLength, cap - ring.writePos);
      ring.buf.set(src.subarray(0, firstLen), ring.writePos);
      const rem = src.byteLength - firstLen;
      if (rem > 0) ring.buf.set(src.subarray(firstLen), 0);
      ring.writePos = (ring.writePos + src.byteLength) % cap;
      ring.filled = Math.min(cap, ring.filled + src.byteLength);
    };
    const drainPrerollRing = (ring) => {
      if (!ring || ring.filled <= 0) return new Uint8Array(0);
      const out = new Uint8Array(ring.filled);
      if (ring.filled < ring.cap) {
        out.set(ring.buf.subarray(0, ring.filled), 0);
      } else {
        const tailLen = ring.cap - ring.writePos;
        out.set(ring.buf.subarray(ring.writePos, ring.cap), 0);
        if (ring.writePos > 0) out.set(ring.buf.subarray(0, ring.writePos), tailLen);
      }
      ring.writePos = 0;
      ring.filled = 0;
      return out;
    };

    const rec = {
      track,
      stream: stream || null,
      streamId: stream ? stream.id : '',
      receiver: receiver || null,
      mid: transceiver && transceiver.mid !== undefined ? transceiver.mid : null,
      lastSsrc: null,
      lastCsrc: null,
      prerollRing: createPrerollRing(PREROLL_BYTES),
      active: false,
      chunks: [],
      trailingSilentFrames: 0,
      voicedMs: 0,
      silenceMs: 0,
      totalMs: 0,
      startMs: 0,
      lastVoicedMs: 0,
      activeSsrcInUtterance: null,
      activeCsrcInUtterance: null,
      speakerVotes: new Map(),
      utterancesCount: 0,
      lastSpeaker: '',
      teardown: null,
    };
    // Register BEFORE setting sinkAudio.srcObject to prevent re-entrant srcObject recursion
    state.capturedTracks.set(track.id, rec);

    const ctx = ensureAudioContext();
    const dedicatedStream = new MediaStream([track]);

    const container = ensureSinkContainer();
    let sinkAudio = null;
    if (container) {
      sinkAudio = document.createElement('audio');
      sinkAudio._hermesInternalSink = true;
      sinkAudio.setAttribute('data-hermes-sink', '1');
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
    rec._nodes = { source, processor, zeroGain, sinkAudio, dedicatedStream };

    function emitUtterance(endMs) {
      if (!rec.active) return;
      let chunks = rec.chunks;
      const trailingSilent = rec.trailingSilentFrames;
      const voicedMs = rec.voicedMs;
      const startMs = rec.startMs;
      const speechEndMs = rec.lastVoicedMs > 0 ? rec.lastVoicedMs : endMs;
      const votes = rec.speakerVotes;
      const csrcInUtt = rec.activeCsrcInUtterance;
      rec.active = false;
      rec.chunks = [];
      rec.trailingSilentFrames = 0;
      rec.voicedMs = 0;
      rec.silenceMs = 0;
      rec.totalMs = 0;
      rec.lastVoicedMs = 0;
      rec.activeSsrcInUtterance = null;
      rec.activeCsrcInUtterance = null;
      rec.speakerVotes = new Map();

      if (trailingSilent > 2 && chunks.length > trailingSilent) {
        const excess = trailingSilent - 2;
        const recycle = chunks.slice(chunks.length - excess);
        chunks = chunks.slice(0, chunks.length - excess);
        for (const c of recycle) pushPrerollRing(rec.prerollRing, c);
      }
      if (voicedMs < MIN_VOICED_MS || chunks.length === 0) return;

      let bestSpeaker = '';
      if (csrcInUtt && state.csrcNames.has(csrcInUtt)) {
        bestSpeaker = state.csrcNames.get(csrcInUtt);
      } else {
        let bestScore = -1;
        votes.forEach((score, spk) => {
          const bonus = isFallbackName(spk) ? 0.15 : 1.0;
          const weighted = score * bonus;
          if (weighted > bestScore) {
            bestScore = weighted;
            bestSpeaker = spk;
          }
        });
      }
      if (!bestSpeaker) {
        bestSpeaker = resolveTrackSpeaker(rec, false).name;
      }
      if (csrcInUtt && bestSpeaker && !isFallbackName(bestSpeaker) && !state.csrcNames.has(csrcInUtt)) {
        bindCsrc(csrcInUtt, bestSpeaker);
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
        startMs: Math.round(startMs),
        endMs: Math.round(speechEndMs),
        speechEndMs: Math.round(speechEndMs),
        emittedAtMs: Math.round(endMs),
        sampleRate: SAMPLE_RATE,
        pcmBase64: uint8ToBase64(pcmBytes),
      });
    }

    rec.flush = () => emitUtterance(Date.now());

    processor.onaudioprocess = (ev) => {
      const input = ev.inputBuffer.getChannelData(0);
      let sumSq = 0;
      for (let i = 0; i < input.length; i++) {
        sumSq += input[i] * input[i];
      }
      const rms = Math.sqrt(sumSq / input.length);
      const pcm = floatToInt16Bytes(input);
      const now = Date.now();
      const isVoiced = rms >= SPEECH_CONT_RMS;
      const resolved = resolveTrackSpeaker(rec, isVoiced);

      if (!rec.active) {
        if (rms >= SPEECH_START_RMS) {
          const pre = drainPrerollRing(rec.prerollRing);
          const preMs = (pre.byteLength / 2 / SAMPLE_RATE) * 1000;
          rec.active = true;
          rec.startMs = now - FRAME_MS - preMs;
          rec.lastVoicedMs = now;
          rec.chunks = pre.byteLength > 0 ? [pre, pcm] : [pcm];
          rec.trailingSilentFrames = 0;
          rec.voicedMs = FRAME_MS;
          rec.silenceMs = 0;
          rec.totalMs = preMs + FRAME_MS;
          rec.activeSsrcInUtterance = resolved.ssrc;
          rec.activeCsrcInUtterance = resolved.csrc || null;
          rec.speakerVotes.set(resolved.name, rms);
        } else {
          pushPrerollRing(rec.prerollRing, pcm);
        }
      } else {
        const csrcSwitched = !!(resolved.csrc && rec.activeCsrcInUtterance && resolved.csrc !== rec.activeCsrcInUtterance);
        const ssrcSwitched = !!(!resolved.csrc && !rec.activeCsrcInUtterance && resolved.ssrc && rec.activeSsrcInUtterance && resolved.ssrc !== rec.activeSsrcInUtterance);
        if ((csrcSwitched || ssrcSwitched) && rms >= SPEECH_CONT_RMS) {
          emitUtterance(now - FRAME_MS);
          const pre = drainPrerollRing(rec.prerollRing);
          const preMs = (pre.byteLength / 2 / SAMPLE_RATE) * 1000;
          rec.active = true;
          rec.startMs = now - FRAME_MS - preMs;
          rec.lastVoicedMs = now;
          rec.chunks = pre.byteLength > 0 ? [pre, pcm] : [pcm];
          rec.trailingSilentFrames = 0;
          rec.voicedMs = FRAME_MS;
          rec.silenceMs = 0;
          rec.totalMs = preMs + FRAME_MS;
          rec.activeSsrcInUtterance = resolved.ssrc;
          rec.activeCsrcInUtterance = resolved.csrc || null;
          rec.speakerVotes.set(resolved.name, rms);
          return;
        }
        if (resolved.csrc && !rec.activeCsrcInUtterance && rms >= SPEECH_CONT_RMS) {
          rec.activeCsrcInUtterance = resolved.csrc;
        }
        rec.chunks.push(pcm);
        rec.totalMs += FRAME_MS;
        if (rms >= SPEECH_CONT_RMS) {
          rec.voicedMs += FRAME_MS;
          rec.silenceMs = 0;
          rec.trailingSilentFrames = 0;
          rec.lastVoicedMs = now;
          rec.speakerVotes.set(resolved.name, (rec.speakerVotes.get(resolved.name) || 0) + rms);
        } else {
          rec.silenceMs += FRAME_MS;
          rec.trailingSilentFrames += 1;
        }
        const silenceSplitMs = rec.voicedMs >= 900 ? SILENCE_SPLIT_LONG_MS : SILENCE_SPLIT_SHORT_MS;
        if (rec.silenceMs >= silenceSplitMs || rec.totalMs >= MAX_UTTERANCE_MS) {
          emitUtterance(now);
        }
      }
    };

    rec.teardown = () => {
      try { rec.flush(); } catch (_e) {}
      try { processor.disconnect(); source.disconnect(); zeroGain.disconnect(); } catch (_e) {}
      if (sinkAudio && sinkAudio.parentNode) sinkAudio.parentNode.removeChild(sinkAudio);
    };
    track.addEventListener('ended', () => rec.teardown());
  }

  // 5. Hook RTCPeerConnection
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
      pc.addEventListener('datachannel', (ev) => {
        try {
          const ch = ev.channel;
          if (!ch) return;
          ch.addEventListener('message', (mev) => {
            try {
              let raw = typeof mev.data === 'string' ? mev.data : '';
              if (!raw && mev.data instanceof ArrayBuffer && mev.data.byteLength < 250000) {
                raw = new TextDecoder().decode(new Uint8Array(mev.data));
              }
              if (raw && raw.length > 2) {
                const c0 = raw.charCodeAt(0);
                if (c0 === 123 || c0 === 91) indexSignalingObject(JSON.parse(raw), '', 0);
              }
            } catch (_e) {}
          });
        } catch (_e) {}
      });
      return pc;
    }
    WrappedRTCPeerConnection.prototype = OrigPC.prototype;
    Object.assign(WrappedRTCPeerConnection, OrigPC);
    window.RTCPeerConnection = WrappedRTCPeerConnection;
    if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = WrappedRTCPeerConnection;
  }

  // 6. Hook HTMLMediaElement.prototype.srcObject setter
  const mediaProto = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
  const srcObjDesc = mediaProto ? Object.getOwnPropertyDescriptor(mediaProto, 'srcObject') : null;
  if (srcObjDesc && srcObjDesc.set) {
    Object.defineProperty(mediaProto, 'srcObject', {
      configurable: true,
      enumerable: srcObjDesc.enumerable,
      get: srcObjDesc.get,
      set(val) {
        srcObjDesc.set.call(this, val);
        if (this && (this._hermesInternalSink || (this.hasAttribute && this.hasAttribute('data-hermes-sink')))) return;
        try {
          if (val && typeof val.getAudioTracks === 'function') {
            ensureAudioContext();
            val.getAudioTracks().forEach((t) => attachTrackRecorder(t, val, null, null));
          }
        } catch (_e) {}
      },
    });
  }

  // 7. Public bridge globals for Google Meet bot
  window.__hermesMeetRegisterSpeaker = (key, name) => {
    const clean = cleanName(name);
    if (!clean || !key) return false;
    state.trackNames.set(String(key), clean);
    state.streamNames.set(String(key), clean);
    state.ssrcNames.set(String(key), clean);
    bindCsrc(String(key), clean);
    return true;
  };

  window.__hermesMeetHintSpeaker = (rawSpeaker) => {
    const clean = cleanName(rawSpeaker);
    if (!clean || isFallbackName(clean)) return false;
    const now = Date.now();
    state.domParticipants.add(clean);
    state.activeDomSpeakers.push({ name: clean, ts: now, weight: 5.0 });

    const activeRecs = [];
    state.capturedTracks.forEach((r) => {
      if (r.active) activeRecs.push(r);
    });
    if (activeRecs.length === 1) {
      const r = activeRecs[0];
      r.speakerVotes.set(clean, (r.speakerVotes.get(clean) || 0) + 5.0);
      if (r.activeCsrcInUtterance && !state.csrcNames.has(r.activeCsrcInUtterance)) {
        const bound = state.nameToCsrc.get(clean);
        if (!bound || bound === r.activeCsrcInUtterance) {
          bindCsrc(r.activeCsrcInUtterance, clean);
        }
      }
    } else if (state.lastUnboundCsrc.csrc && (now - state.lastUnboundCsrc.ts) < 2500 && !state.csrcNames.has(state.lastUnboundCsrc.csrc)) {
      const bound = state.nameToCsrc.get(clean);
      if (!bound || bound === state.lastUnboundCsrc.csrc) {
        bindCsrc(state.lastUnboundCsrc.csrc, clean);
      }
    }
    // Upgrade recent fallback utterances emitted right before the DOM caption rendered
    for (const u of state.utteranceQueue) {
      if ((now - u.endMs) <= 3500 && (!u.speaker || isFallbackName(u.speaker))) {
        u.speaker = clean;
        if (u.csrc && !state.csrcNames.has(u.csrc)) {
          bindCsrc(u.csrc, clean);
        }
      }
    }
    return true;
  };

  window.__hermesMeetPlayWav = async (b64Audio, opts) => {
    const bus = ensureMicBus();
    if (!bus || !bus.ctx) return { ok: false, error: 'WebAudio unavailable' };
    if (bus.ctx.state === 'suspended') {
      try { await bus.ctx.resume(); } catch (_e) {}
    }
    const bin = atob(b64Audio);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

    let audioBuf = decodePcmWavToAudioBuffer(bus.ctx, bytes);
    if (!audioBuf) {
      audioBuf = await bus.ctx.decodeAudioData(bytes.buffer.slice(0));
    }
    if (!audioBuf || !audioBuf.duration) {
      return { ok: false, error: 'Decoded empty audio buffer' };
    }

    const waitMs = (opts && typeof opts.waitSenderMs === 'number') ? opts.waitSenderMs : 1200;
    const deadline = Date.now() + waitMs;
    let sendersReady = 0;
    let replacedSenders = 0;

    const collectOutboundAudioSenders = () => {
      const found = [];
      const seen = new Set();
      for (const pc of state.pcs) {
        if (!pc || pc.connectionState === 'closed' || pc.signalingState === 'closed') continue;
        const trs = pc.getTransceivers ? pc.getTransceivers() : [];
        for (const tr of trs) {
          if (!tr || tr.stopped) continue;
          const dir = tr.direction || tr.currentDirection || '';
          if (dir !== 'sendonly' && dir !== 'sendrecv') continue;
          const sender = tr.sender;
          if (!sender || seen.has(sender)) continue;
          const st = sender.track;
          const rt = tr.receiver && tr.receiver.track;
          if ((st && st.kind === 'audio') || (!st && rt && rt.kind === 'audio')) {
            seen.add(sender);
            found.push(sender);
          }
        }
        const senders = pc.getSenders ? pc.getSenders() : [];
        for (const sender of senders) {
          if (!sender || seen.has(sender)) continue;
          if (sender.track && sender.track.kind === 'audio') {
            seen.add(sender);
            found.push(sender);
          }
        }
      }
      return found;
    };

    const ensureSendersAttached = async (allowForceAttach) => {
      let ready = 0;
      const senders = collectOutboundAudioSenders();
      for (const sender of senders) {
        if (sender.track && sender.track.readyState === 'live') {
          if (!bus.trackIds.has(sender.track.id) && bus.masterTrack) {
            try {
              const fresh = bus.masterTrack.clone();
              fresh.enabled = true;
              state.localTrackIds.add(fresh.id);
              bus.trackIds.add(fresh.id);
              bus.issuedTracks.push(fresh);
              await sender.replaceTrack(fresh);
              replacedSenders += 1;
            } catch (_e) {}
          } else {
            sender.track.enabled = true;
          }
          ready += 1;
        } else if (allowForceAttach && bus.masterTrack) {
          try {
            const fresh = bus.masterTrack.clone();
            fresh.enabled = true;
            state.localTrackIds.add(fresh.id);
            bus.trackIds.add(fresh.id);
            bus.issuedTracks.push(fresh);
            await sender.replaceTrack(fresh);
            replacedSenders += 1;
            ready += 1;
          } catch (_e) {}
        }
      }
      return ready;
    };

    if (collectOutboundAudioSenders().length > 0) {
      while (Date.now() < deadline) {
        sendersReady = await ensureSendersAttached(false);
        if (sendersReady > 0) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      if (sendersReady === 0) {
        sendersReady = await ensureSendersAttached(true);
      }
    }
    for (const t of bus.issuedTracks) {
      if (t && t.readyState === 'live') t.enabled = true;
    }

    const nowCtx = bus.ctx.currentTime;
    const warmupSec = (opts && typeof opts.warmupSec === 'number') ? opts.warmupSec : 0.08;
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

    return {
      ok: true,
      durationSec: Math.round(audioBuf.duration * 100) / 100,
      scheduledSec: Math.round(totalWaitSec * 100) / 100,
      sampleRate: audioBuf.sampleRate,
      ctxSampleRate: bus.ctx.sampleRate,
      ctxState: bus.ctx.state,
      sendersReady,
      replacedSenders,
    };
  };
  window.__hermesMeetPlayWavBase64 = window.__hermesMeetPlayWav;

  window.__hermesMeetIsSpeaking = () => {
    const bus = state.micBus;
    if (!bus || !bus.ctx) return false;
    if (bus.activeSources && bus.activeSources.length > 0) return true;
    if (bus.playUntilTime && bus.ctx.currentTime < bus.playUntilTime + 0.10) return true;
    if (bus.speakingUntilMs && Date.now() < bus.speakingUntilMs) return true;
    return false;
  };

  window.__hermesMeetStopPlayback = () => {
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

  window.__hermesMeetFlushAll = () => {
    state.capturedTracks.forEach((rec) => {
      try { rec.flush(); } catch (_e) {}
    });
    return state.utteranceQueue.length;
  };

  window.__hermesMeetDrainAudio = () => {
    ensureAudioContext();
    scanDomParticipants();
    const utterances = state.utteranceQueue.slice();
    state.utteranceQueue = [];
    const participants = new Set();
    const addPart = (v) => {
      const c = cleanName(v);
      if (c && !isFallbackName(c)) participants.add(c);
    };
    state.peerNames.forEach(addPart);
    state.streamNames.forEach(addPart);
    state.trackNames.forEach(addPart);
    state.domParticipants.forEach(addPart);
    let liveTracks = 0;
    let remoteSpeaking = false;
    let remoteVoicedMs = 0;
    state.capturedTracks.forEach((rec) => {
      if (rec.track && rec.track.readyState === 'live') liveTracks += 1;
      if (rec.active && rec.silenceMs < 320) {
        if (rec.voicedMs > remoteVoicedMs) remoteVoicedMs = Math.round(rec.voicedMs);
        if (rec.voicedMs >= MIN_VOICED_MS) remoteSpeaking = true;
      }
      if (rec.lastSpeaker && (!isFallbackName(rec.lastSpeaker) || participants.size === 0)) {
        const c = cleanName(rec.lastSpeaker);
        if (c) participants.add(c);
      }
    });
    return {
      utterances,
      activeTracks: liveTracks,
      remoteSpeaking,
      remoteVoicedMs,
      participants: Array.from(participants),
    };
  };
})();
"""
