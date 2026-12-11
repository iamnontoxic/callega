"""Browser init-script for per-participant WebRTC audio track interception in Yandex Telemost.

Injected via ``BrowserContext.add_init_script`` BEFORE any page script runs:
  1. Replaces local ``getUserMedia`` with silent audio + blank disabled video so the bot never
     emits Chromium's fake 440Hz test beep or green test pattern.
  2. Passively inspects incoming JSON WebSocket signaling messages to map ``peerId``,
     ``streamId``, ``trackId``, ``mid``, and RTP ``ssrc`` to participant display names.
  3. Hooks ``RTCPeerConnection`` (``track`` events & receivers) and ``HTMLMediaElement.srcObject``
     so every remote audio ``MediaStreamTrack`` is captured on its own isolated 16 kHz WebAudio
     pipeline.
  4. Runs per-track RMS energy VAD (with pre-roll ring buffer, natural pause segmentation, and
     RTP SSRC change splitting for pooled SFU consumer tracks) and queues 16 kHz s16le mono PCM
     utterances attributed to the exact speaking participant.
"""

from __future__ import annotations

import json


def build_webrtc_init_script(bot_guest_name: str = "Hermes Agent") -> str:
    """Return the JS init script configured with *bot_guest_name* so self-labels are ignored."""
    guest_json = json.dumps((bot_guest_name or "Hermes Agent").strip())
    return _WEBRTC_TEMPLATE.replace("__HERMES_BOT_GUEST_NAME__", guest_json)


_WEBRTC_TEMPLATE = r"""
(() => {
  if (window.__hermesTelemostInstalled) return;
  window.__hermesTelemostInstalled = true;

  try {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  } catch (_e) {}

  const BOT_NAME = (__HERMES_BOT_GUEST_NAME__ || 'Hermes Agent').trim().toLowerCase();
  const SAMPLE_RATE = 16000;
  const FRAME_SIZE = 2048; // ~128ms at 16kHz for low-latency real-time capture
  const FRAME_MS = (FRAME_SIZE / SAMPLE_RATE) * 1000;
  const SPEECH_START_RMS = 0.008;
  const SPEECH_CONT_RMS = 0.0045;
  const SILENCE_SPLIT_MS = 480;
  const MAX_UTTERANCE_MS = 9000;
  const MIN_VOICED_MS = 220;
  const PREROLL_FRAMES = 3;

  const state = {
    seq: 0,
    pcs: [],
    selfParticipantId: '',
    goloomPeers: new Map(),    // participantId -> {id, name, sendAudio, sendVideo}
    goloomVadUntil: new Map(), // participantId -> expiryMs
    csrcNames: new Map(),      // String(csrc) -> name (sticky per-participant RTP CSRC)
    nameToCsrc: new Map(),     // name -> String(csrc)
    lastUnboundCsrc: { csrc: '', ts: 0 },
    domUnmutedPeers: new Set(),
    localTrackIds: new Set(),
    capturedTracks: new Map(), // track.id -> TrackRecorder
    utteranceQueue: [],
    peerNames: new Map(),      // peerId -> name
    streamNames: new Map(),    // streamId -> name
    trackNames: new Map(),     // trackId -> name
    midNames: new Map(),       // mid -> name
    ssrcNames: new Map(),      // String(ssrc) -> name
    domParticipants: new Set(),
    fallbackOrder: new Map(),  // stable key -> 'Участник N'
    fallbackCounter: 0,
    activeDomSpeakers: [],     // [{name, ts}]
    audioCtx: null,
    micBus: null,
    sinkContainer: null,
  };

  function cleanName(raw) {
    if (typeof raw !== 'string') return '';
    const s = raw.replace(/\s+/g, ' ').trim();
    if (!s || s.length > 80) return '';
    const low = s.toLowerCase();
    if (low === BOT_NAME || low === 'вы' || low === 'you' || low.includes('(вы)') || low.includes('(you)')) {
      return '';
    }
    // Ignore generic Telemost / Yandex 360 UI button/status words and pre-join labels
    if (/^(подключиться|подключение\.{0,3}|подключение…|ваше имя на встрече|групповой звонок|микрофон|камера|чат|демонстрация|участники(?:\s*\d+)?|ещё|еще|настройки|выйти|выйти из встречи|завершить|завершить звонок|оцените качество связи|отправить|войти|войдите в аккаунт|пригласить на встречу|поднять руку|загружаем видео|загрузка видео|выключить микрофон|включить микрофон|выключить камеру|включить камеру|развернуть|свернуть|закрепить|открепить)$/i.test(s)) {
      return '';
    }
    return s;
  }

  function isFallbackName(name) {
    return /^Участник \d+$/.test(String(name || ''));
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

  // 1. Persistent silent WebAudio virtual microphone bus (supports live TTS injection via telemost_say)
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

    // Silent monitor to ctx.destination keeps Chromium's WebAudio render clock ticking smoothly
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

  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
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
            const audioLabel = (matched && matched.label) || '';
            const audioDeviceId = (matched && matched.deviceId) || 'default';
            const cloned = bus.masterTrack.clone();
            cloned.enabled = true;
            if (audioLabel) {
              try { Object.defineProperty(cloned, 'label', { get: () => audioLabel, configurable: true }); } catch (_e) {}
            }
            if (typeof cloned.getSettings === 'function') {
              const origSettings = cloned.getSettings.bind(cloned);
              cloned.getSettings = () => ({ ...origSettings(), deviceId: audioDeviceId });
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

  // 2. Passive WebSocket / SDP / DataChannel signaling sniffer for Yandex Telemost (Goloom)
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
    if (!obj || typeof obj !== 'object' || depth > 9) return;
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length && i < 200; i++) {
        indexSignalingObject(obj[i], inheritedName, depth + 1);
      }
      return;
    }
    if (typeof obj.sdp === 'string') {
      indexSdpMetadata(obj.sdp);
    }
    const peerId = obj.peerId || obj.peer_id || obj.participantId || obj.participant_id || obj.endpointId || obj.sourceId || obj.userId || obj.id;
    const candidateRaw =
      obj.displayName || obj.display_name || obj.fullName || obj.full_name ||
      obj.userName || obj.user_name || obj.participantName || obj.speakerName ||
      (obj.meta && (obj.meta.displayName || obj.meta.name || obj.meta.fullName)) ||
      (typeof obj.name === 'string' && (obj.role || obj.peerId || obj.participantId || obj.userId || obj.uid || obj.ssrc || obj.streams || obj.tracks || obj.userInfo) ? obj.name : '') ||
      (obj.userInfo && (obj.userInfo.displayName || obj.userInfo.name || obj.userInfo.fullName)) ||
      (obj.user && (obj.user.displayName || obj.user.name));
    const directName = cleanName(candidateRaw);
    const knownPeerName = (!directName && peerId && (typeof peerId === 'string' || typeof peerId === 'number'))
      ? (state.peerNames.get(String(peerId)) || '')
      : '';
    const name = directName || knownPeerName || inheritedName || '';

    if (name) {
      if (peerId && (typeof peerId === 'string' || typeof peerId === 'number')) {
        state.peerNames.set(String(peerId), name);
      }
      const streamId = obj.streamId || obj.stream_id || obj.mediaStreamId || obj.msid;
      if (streamId && typeof streamId === 'string') {
        state.streamNames.set(streamId.split(' ')[0], name);
      }
      const trackId = obj.trackId || obj.track_id || obj.audioTrackId;
      if (trackId && typeof trackId === 'string') {
        state.trackNames.set(trackId, name);
      }
      const mid = obj.mid !== undefined ? obj.mid : (obj.audioMid !== undefined ? obj.audioMid : (obj.audioSlot || obj.slot));
      if (mid !== undefined && mid !== null && String(mid) !== '') {
        const midStr = String(mid);
        state.midNames.set(midStr, name);
        if (!midStr.startsWith('audio_')) state.midNames.set('audio_' + midStr, name);
      }
      const ssrcs = [];
      if (obj.ssrc !== undefined && obj.ssrc !== null) ssrcs.push(obj.ssrc);
      if (obj.audioSsrc !== undefined && obj.audioSsrc !== null) ssrcs.push(obj.audioSsrc);
      if (Array.isArray(obj.ssrcs)) ssrcs.push(...obj.ssrcs);
      for (const s of ssrcs) {
        if (typeof s === 'number' || (typeof s === 'string' && /^\d+$/.test(s))) {
          state.ssrcNames.set(String(s), name);
        }
      }
    }

    for (const k of Object.keys(obj)) {
      const val = obj[k];
      if (val && typeof val === 'object') {
        // Map dictionary keyed by peerId when entries carry display names or ssrcs
        indexSignalingObject(val, name, depth + 1);
      }
    }
  }

  function upsertGoloomPeer(p) {
    if (!p || typeof p !== 'object') return;
    const id = String(p.id || p.participantId || p.userId || '');
    if (!id || (state.selfParticipantId && id === state.selfParticipantId)) return;
    const rawName = (p.meta && (p.meta.name || p.meta.displayName || p.meta.fullName)) || p.displayName || p.name || '';
    const nm = cleanName(rawName);
    if (!nm) return;
    const prev = state.goloomPeers.get(id);
    const hasExplicitAudio = typeof p.sendAudio === 'boolean' || (p.meta && typeof p.meta.sendAudio === 'boolean');
    const sendAudio = hasExplicitAudio
      ? Boolean(p.sendAudio || (p.meta && p.meta.sendAudio))
      : Boolean(prev && prev.sendAudio);
    const sendVideo = Boolean(p.sendVideo || (p.meta && p.meta.sendVideo));
    state.goloomPeers.set(id, { id, name: nm, sendAudio, sendVideo });
    state.peerNames.set(id, nm);
  }

  function handleGoloomSignaling(msg, isOutgoing) {
    if (!msg || typeof msg !== 'object') return;
    if (isOutgoing) {
      if (msg.hello && msg.hello.participantId) {
        const sid = String(msg.hello.participantId);
        state.selfParticipantId = sid;
        state.goloomPeers.delete(sid);
        state.peerNames.delete(sid);
        state.goloomVadUntil.delete(sid);
      }
      return;
    }
    const now = Date.now();
    if (msg.updateDescription && Array.isArray(msg.updateDescription.description)) {
      const prevIds = Array.from(state.goloomPeers.keys());
      state.goloomPeers.clear();
      for (const pid of prevIds) {
        state.peerNames.delete(pid);
        state.goloomVadUntil.delete(pid);
      }
      for (const p of msg.updateDescription.description) {
        upsertGoloomPeer(p);
      }
    }
    if (msg.upsertDescription) {
      const list = Array.isArray(msg.upsertDescription.description)
        ? msg.upsertDescription.description
        : (msg.upsertDescription.description ? [msg.upsertDescription.description] : []);
      for (const p of list) upsertGoloomPeer(p);
    }
    if (msg.removeDescription) {
      const rawIds = msg.removeDescription.descriptionId !== undefined
        ? msg.removeDescription.descriptionId
        : msg.removeDescription.id;
      const ids = Array.isArray(rawIds) ? rawIds : (rawIds ? [rawIds] : []);
      for (const rid of ids) {
        const sid = String(rid);
        state.goloomPeers.delete(sid);
        state.peerNames.delete(sid);
        state.goloomVadUntil.delete(sid);
      }
    }
    if (msg.slotsConfig && typeof msg.slotsConfig === 'object') {
      const sc = msg.slotsConfig;
      const arrays = [sc.slots, sc.prevSlots, sc.nextSlots, sc.audioSlots, sc.videoSlots];
      const vadNowNames = new Set();
      for (const arr of arrays) {
        if (!Array.isArray(arr)) continue;
        for (const s of arr) {
          if (!s || typeof s !== 'object' || s.selfView) continue;
          const ref = s.participant || s.participantVideoByMid || s.participantScreenSharingByMid || s.participantScreenSharingByDataChannel;
          const pid = ref && ref.participantId ? String(ref.participantId) : (typeof s.participantId === 'string' ? s.participantId : '');
          if (!pid || (state.selfParticipantId && pid === state.selfParticipantId)) continue;
          const peer = state.goloomPeers.get(pid);
          const nm = (peer && peer.name) || cleanName(state.peerNames.get(pid) || '');
          if (s.vad) {
            state.goloomVadUntil.set(pid, now + 2200);
            if (nm) {
              state.activeDomSpeakers.push({ name: nm, ts: now });
              vadNowNames.add(nm);
            }
          } else if (state.goloomVadUntil.has(pid)) {
            state.goloomVadUntil.set(pid, Math.min(state.goloomVadUntil.get(pid), now + 450));
          }
          if (s.participantVideoByMid && s.participantVideoByMid.mid && nm) {
            state.midNames.set(String(s.participantVideoByMid.mid), nm);
          }
        }
      }
      if (vadNowNames.size === 1 && state.lastUnboundCsrc.csrc && (now - state.lastUnboundCsrc.ts) < 1500 && !state.csrcNames.has(state.lastUnboundCsrc.csrc)) {
        const onlyVad = Array.from(vadNowNames)[0];
        const existingCsrc = state.nameToCsrc.get(onlyVad);
        if (!existingCsrc || existingCsrc === state.lastUnboundCsrc.csrc) {
          bindCsrc(state.lastUnboundCsrc.csrc, onlyVad);
        }
      }
    }
  }

  const OrigWebSocket = window.WebSocket;
  if (OrigWebSocket) {
    function WrappedWebSocket(url, protocols) {
      const ws = protocols !== undefined ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
      const origSend = ws.send.bind(ws);
      ws.send = function(data) {
        try {
          if (typeof data === 'string' && data.length > 2 && data.length < 500000 && data.charCodeAt(0) === 123) {
            handleGoloomSignaling(JSON.parse(data), true);
          }
        } catch (_e) {}
        return origSend(data);
      };
      ws.addEventListener('message', (ev) => {
        try {
          if (typeof ev.data === 'string' && ev.data.length > 2 && ev.data.length < 2000000) {
            const first = ev.data.charCodeAt(0);
            if (first === 123 || first === 91) { // '{' or '['
              const parsed = JSON.parse(ev.data);
              handleGoloomSignaling(parsed, false);
              indexSignalingObject(parsed, '', 0);
            }
          }
        } catch (_e) {}
      });
      return ws;
    }
    WrappedWebSocket.prototype = OrigWebSocket.prototype;
    Object.assign(WrappedWebSocket, OrigWebSocket);
    window.WebSocket = WrappedWebSocket;
  }

  // 3. DOM tile & active-speaker scanner
  function extractTileName(el) {
    let cur = el;
    for (let d = 0; cur && d < 7; d++, cur = cur.parentElement) {
      if (cur === document.body || cur === document.documentElement) break;
      const cls = String(cur.className || '');
      const tid = (cur.getAttribute && (cur.getAttribute('data-testid') || cur.getAttribute('data-test-id'))) || '';
      if (/selfView/i.test(cls)) return '';
      if (/GoloomParticipantsRenderer/i.test(cls) || tid === 'call-content' || tid === 'join-call-screen') break;
      if (cur.querySelectorAll && cur.querySelectorAll('video').length > 1) break;
      const primaryNameNode = cur.querySelector && cur.querySelector(
        '[class*="TextName" i], [class*="ParticipantName" i], [class*="NameWrapper" i], [data-testid*="name" i], [data-test-id*="name" i]'
      );
      if (primaryNameNode) {
        const pAttr = cleanName(primaryNameNode.getAttribute && (primaryNameNode.getAttribute('title') || ''));
        if (pAttr) return pAttr;
        if (primaryNameNode.innerText) {
          const pLine = cleanName(primaryNameNode.innerText.split(/\r?\n/)[0]);
          if (pLine) return pLine;
        }
      }
      const aria = cleanName(cur.getAttribute && (cur.getAttribute('aria-label') || cur.getAttribute('data-participant-name') || cur.getAttribute('title') || ''));
      if (aria && aria.length <= 50) return aria;
      const nameNode = cur.querySelector && cur.querySelector(
        '[class*="peerName" i], [class*="userName" i], [class*="displayName" i], [class*="Title" i], [class*="name" i]'
      );
      if (nameNode && nameNode.innerText) {
        const line = cleanName(nameNode.innerText.split(/\r?\n/)[0]);
        if (line) return line;
      }
    }
    return '';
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
          const tileName = extractTileName(el);
          if (tileName) {
            if (so.id) state.streamNames.set(so.id, tileName);
            so.getAudioTracks().forEach((t) => state.trackNames.set(t.id, tileName));
          }
        }
      });
      const now = Date.now();
      const gridTiles = document.querySelectorAll('.GoloomParticipantsRenderer > *');
      if (gridTiles.length > 0) {
        state.domParticipants.clear();
        state.domUnmutedPeers.clear();
      }
      gridTiles.forEach((tile) => {
        const cls = String(tile.className || '');
        if (/selfView/i.test(cls)) return;
        const nm = extractTileName(tile) || cleanName((tile.innerText || '').split(/\r?\n/)[0]);
        if (nm) {
          state.domParticipants.add(nm);
          const isMuted = !!(tile.querySelector && tile.querySelector('[data-testid="micro-off-icon"], [data-test-id="micro-off-icon"], [class*="MicroOffIcon" i]'));
          if (!isMuted) state.domUnmutedPeers.add(nm);
          if (/(?:^|[_-])vad\b|speaking|activeSpeaker|talking|voice/i.test(cls) || (tile.querySelector && tile.querySelector('[class*="_VAD"], [class*="speaking" i], [class*="talking" i], [class*="voice" i]'))) {
            state.activeDomSpeakers.push({ name: nm, ts: now });
          }
        }
      });
      const speakingEls = document.querySelectorAll(
        '[class*="_VAD"], [class*="speaking" i], [class*="activeSpeaker" i], [class*="talking" i], [data-speaking="true"]'
      );
      speakingEls.forEach((el) => {
        const nm = extractTileName(el) || cleanName((el.innerText || '').split(/\r?\n/)[0]);
        if (nm) state.activeDomSpeakers.push({ name: nm, ts: now });
      });
      if (state.activeDomSpeakers.length > 40) {
        state.activeDomSpeakers = state.activeDomSpeakers.filter((x) => now - x.ts < 5000);
      }
    } catch (_e) {}
  }
  setInterval(scanDomParticipants, 500);

  // 4. WebAudio pipeline helpers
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
      div.setAttribute('data-hermes-telemost-sinks', '1');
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
    // 1. Explicit label set on track or stream (e.g. E2E test or Telemost metadata)
    const direct = cleanName(rec.track._hermesSpeaker || (rec.stream && rec.stream._hermesSpeaker) || '');
    if (direct) return { name: direct, ssrc: rec.lastSsrc, csrc: rec.lastCsrc || null };

    const now = Date.now();
    // 2. Active RTP contributing/synchronization source (Goloom stamps per-speaker CSRC on pooled audio_AA/AB)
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

    // 3. Track ID / Mid / Stream ID mappings from signaling or DOM tile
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

    // 4. Goloom server VAD (slotsConfig.vad) + DOM _VAD active speaker
    const vadCandidates = new Set();
    state.goloomVadUntil.forEach((exp, pid) => {
      if (exp > now) {
        const peer = state.goloomPeers.get(pid);
        const nm = (peer && peer.name) || state.peerNames.get(pid) || '';
        if (canAssignToCsrc(nm)) vadCandidates.add(cleanName(nm));
      }
    });
    for (const x of state.activeDomSpeakers) {
      if ((now - x.ts) < 1800 && canAssignToCsrc(x.name)) {
        vadCandidates.add(cleanName(x.name));
      }
    }
    if (vadCandidates.size === 1) {
      const chosen = Array.from(vadCandidates)[0];
      if (isVoiced && activeCsrc && csrcFresh) bindCsrc(activeCsrc, chosen);
      return { name: chosen, ssrc: effectiveSrc, csrc: activeCsrc };
    }

    // 4a. Unambiguous single UNMUTED remote participant (Goloom sendAudio===true or DOM tile without micro-off-icon)
    const unmutedCandidates = new Set();
    if (state.goloomPeers.size > 0) {
      state.goloomPeers.forEach((p) => {
        if (p.sendAudio && canAssignToCsrc(p.name)) unmutedCandidates.add(p.name);
      });
    } else {
      state.domUnmutedPeers.forEach((nm) => {
        if (canAssignToCsrc(nm)) unmutedCandidates.add(nm);
      });
    }
    if (unmutedCandidates.size === 1) {
      const chosen = Array.from(unmutedCandidates)[0];
      if (isVoiced && activeCsrc && csrcFresh) bindCsrc(activeCsrc, chosen);
      return { name: chosen, ssrc: effectiveSrc, csrc: activeCsrc };
    }

    // 4b. Unambiguous single remote participant in room (1-on-1 call with bot) + CSRC set-elimination
    const remotePeers = new Set();
    if (state.goloomPeers.size > 0) {
      state.goloomPeers.forEach((p) => { if (cleanName(p.name)) remotePeers.add(p.name); });
    } else {
      state.peerNames.forEach((v) => { if (cleanName(v)) remotePeers.add(v); });
      state.domParticipants.forEach((v) => { if (cleanName(v)) remotePeers.add(v); });
    }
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

    // 5. Stable deterministic participant label per CSRC / SSRC / stream / track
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

    const rec = {
      track,
      stream: stream || null,
      streamId: stream ? stream.id : '',
      receiver: receiver || null,
      mid: transceiver && transceiver.mid !== undefined ? transceiver.mid : null,
      lastSsrc: null,
      lastCsrc: null,
      preroll: [],
      active: false,
      chunks: [],
      voicedMs: 0,
      silenceMs: 0,
      totalMs: 0,
      startMs: 0,
      activeSsrcInUtterance: null,
      activeCsrcInUtterance: null,
      speakerVotes: new Map(), // name -> energy weight
      utterancesCount: 0,
      lastSpeaker: '',
      teardown: null,
    };
    // Register before setting sinkAudio.srcObject to prevent re-entrant recursion
    state.capturedTracks.set(track.id, rec);

    const ctx = ensureAudioContext();
    const dedicatedStream = new MediaStream([track]);

    // Attach hidden <audio> element so Chromium's WebRTC NetEq decodes incoming RTP packets
    const container = ensureSinkContainer();
    let sinkAudio = null;
    if (container) {
      sinkAudio = document.createElement('audio');
      sinkAudio._hermesInternalSink = true;
      sinkAudio.setAttribute('data-hermes-sink', '1');
      sinkAudio.autoplay = true;
      sinkAudio.playsInline = true;
      sinkAudio.muted = true;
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
      const chunks = rec.chunks;
      const voicedMs = rec.voicedMs;
      const startMs = rec.startMs;
      const votes = rec.speakerVotes;
      const csrcInUtt = rec.activeCsrcInUtterance;
      rec.active = false;
      rec.chunks = [];
      rec.voicedMs = 0;
      rec.silenceMs = 0;
      rec.totalMs = 0;
      rec.activeSsrcInUtterance = null;
      rec.activeCsrcInUtterance = null;
      rec.speakerVotes = new Map();

      if (voicedMs < MIN_VOICED_MS || chunks.length === 0) return;

      let bestSpeaker = '';
      if (csrcInUtt && state.csrcNames.has(csrcInUtt)) {
        bestSpeaker = state.csrcNames.get(csrcInUtt);
      } else {
        let bestScore = -1;
        votes.forEach((score, spk) => {
          // Prefer named speakers over generic 'Участник N' if any real name vote arrived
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
        endMs: Math.round(endMs),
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
          rec.active = true;
          rec.startMs = now - (rec.preroll.length * FRAME_MS);
          rec.chunks = [...rec.preroll, pcm];
          rec.preroll = [];
          rec.voicedMs = FRAME_MS;
          rec.silenceMs = 0;
          rec.totalMs = rec.chunks.length * FRAME_MS;
          rec.activeSsrcInUtterance = resolved.ssrc;
          rec.activeCsrcInUtterance = resolved.csrc || null;
          rec.speakerVotes.set(resolved.name, rms);
        } else {
          rec.preroll.push(pcm);
          if (rec.preroll.length > PREROLL_FRAMES) rec.preroll.shift();
        }
      } else {
        // Split immediately if CSRC or SSRC switched on a pooled SFU track
        const csrcSwitched = !!(resolved.csrc && rec.activeCsrcInUtterance && resolved.csrc !== rec.activeCsrcInUtterance);
        const ssrcSwitched = !!(!resolved.csrc && !rec.activeCsrcInUtterance && resolved.ssrc && rec.activeSsrcInUtterance && resolved.ssrc !== rec.activeSsrcInUtterance);
        if ((csrcSwitched || ssrcSwitched) && rms >= SPEECH_CONT_RMS) {
          emitUtterance(now - FRAME_MS);
          rec.active = true;
          rec.startMs = now - FRAME_MS;
          rec.chunks = [pcm];
          rec.voicedMs = FRAME_MS;
          rec.silenceMs = 0;
          rec.totalMs = FRAME_MS;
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
          rec.speakerVotes.set(resolved.name, (rec.speakerVotes.get(resolved.name) || 0) + rms);
        } else {
          rec.silenceMs += FRAME_MS;
        }
        if (rec.silenceMs >= SILENCE_SPLIT_MS || rec.totalMs >= MAX_UTTERANCE_MS) {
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
              if (!raw && mev.data instanceof ArrayBuffer && mev.data.byteLength < 500000) {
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

  // 6. Hook HTMLMediaElement.prototype.srcObject setter as backup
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

  // 7. Public bridge consumed by Playwright drain loop & tests
  window.__hermesTelemostRegisterSpeaker = (key, name) => {
    const clean = cleanName(name);
    if (!clean || !key) return false;
    state.trackNames.set(String(key), clean);
    state.streamNames.set(String(key), clean);
    state.ssrcNames.set(String(key), clean);
    bindCsrc(String(key), clean);
    return true;
  };

  window.__hermesTelemostFeedSignaling = (msg, isOutgoing) => {
    handleGoloomSignaling(msg, !!isOutgoing);
    if (!isOutgoing) indexSignalingObject(msg, '', 0);
    return state.goloomPeers.size;
  };

  window.__hermesTelemostPlayWavBase64 = async (b64Audio, opts) => {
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

    const hasOutboundAudioTransceiver = () => {
      for (const pc of state.pcs) {
        if (!pc || pc.connectionState === 'closed' || pc.signalingState === 'closed') continue;
        const trs = pc.getTransceivers ? pc.getTransceivers() : [];
        for (const tr of trs) {
          if (!tr || tr.stopped) continue;
          const dir = tr.direction || tr.currentDirection || '';
          if (dir !== 'sendonly' && dir !== 'sendrecv') continue;
          const st = tr.sender && tr.sender.track;
          const rt = tr.receiver && tr.receiver.track;
          if ((st && st.kind === 'audio') || (rt && rt.kind === 'audio')) return true;
        }
      }
      return false;
    };

    const ensureSendersAttached = async (allowForceAttach) => {
      let ready = 0;
      for (const pc of state.pcs) {
        if (!pc || pc.connectionState === 'closed' || pc.signalingState === 'closed') continue;
        const transceivers = pc.getTransceivers ? pc.getTransceivers() : [];
        for (const tr of transceivers) {
          if (!tr || tr.stopped) continue;
          const dir = tr.direction || tr.currentDirection || '';
          if (dir !== 'sendonly' && dir !== 'sendrecv') continue;
          const sender = tr.sender;
          if (!sender) continue;
          const recTrack = tr.receiver && tr.receiver.track;
          const isAudio = (sender.track && sender.track.kind === 'audio')
            || (!sender.track && recTrack && recTrack.kind === 'audio');
          if (!isAudio) continue;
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
      }
      return ready;
    };

    if (hasOutboundAudioTransceiver()) {
      while (Date.now() < deadline) {
        sendersReady = await ensureSendersAttached(false);
        if (sendersReady > 0) break;
        await new Promise((r) => setTimeout(r, 45));
      }
      if (sendersReady === 0) {
        sendersReady = await ensureSendersAttached(true);
      }
    }
    for (const t of bus.issuedTracks) {
      if (t && t.readyState === 'live') t.enabled = true;
    }

    const nowCtx = bus.ctx.currentTime;
    const warmupSec = (opts && typeof opts.warmupSec === 'number') ? opts.warmupSec : 0.14;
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
    bus.playUntilTime = startAt + audioBuf.duration + 0.08;
    const totalWaitSec = (bus.playUntilTime - nowCtx) + 0.18;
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

  window.__hermesTelemostIsSpeaking = () => {
    const bus = state.micBus;
    if (!bus || !bus.ctx) return false;
    if (bus.activeSources && bus.activeSources.length > 0) return true;
    if (bus.playUntilTime && bus.ctx.currentTime < bus.playUntilTime + 0.12) return true;
    if (bus.speakingUntilMs && Date.now() < bus.speakingUntilMs) return true;
    return false;
  };

  window.__hermesTelemostFlushAll = () => {
    state.capturedTracks.forEach((rec) => {
      try { rec.flush(); } catch (_e) {}
    });
    return state.utteranceQueue.length;
  };

  window.__hermesTelemostDrain = () => {
    ensureAudioContext();
    scanDomParticipants();
    const utterances = state.utteranceQueue.slice();
    state.utteranceQueue = [];
    const participants = new Set();
    const addPart = (v) => {
      const c = cleanName(v);
      if (c && !isFallbackName(c)) participants.add(c);
    };
    if (state.goloomPeers.size > 0) {
      state.goloomPeers.forEach((p) => addPart(p.name));
    } else {
      state.peerNames.forEach(addPart);
    }
    state.streamNames.forEach(addPart);
    state.trackNames.forEach(addPart);
    state.domParticipants.forEach(addPart);
    let liveTracks = 0;
    state.capturedTracks.forEach((rec) => {
      if (rec.track && rec.track.readyState === 'live') liveTracks += 1;
      if (rec.lastSpeaker && (!isFallbackName(rec.lastSpeaker) || participants.size === 0)) {
        const c = cleanName(rec.lastSpeaker);
        if (c) participants.add(c);
      }
    });
    return {
      utterances,
      activeTracks: liveTracks,
      participants: Array.from(participants),
    };
  };
})();
"""
