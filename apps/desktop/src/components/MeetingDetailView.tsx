import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  Camera,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Mic,
  MicOff,
  Monitor,
  Pencil,
  Search,
  Send,
  Volume2,
  X,
} from 'lucide-react';
import { CallegaApiError } from '../api/client';
import type {
  BotFarmStatus,
  BotProfile,
  DialogueState,
  MeetingStatus,
  MeetingSummary,
  MeetingVoiceSnapshot,
  ScreenFrame,
  SpeakerLevel,
  Utterance,
  VoiceModeConfig,
  VoicePresetDescriptor,
  VoicePresetId,
} from '../api/types';
import { copyTextUniversal } from '../api/tauriBridge';
import { fnv1a32, type BotAvatarPhase } from '../utils/botAvatar';
import {
  applySpeakerRenamesToSummary,
  applySpeakerRenamesToUtterances,
  computeTalkRatios,
  loadActionChecks,
  loadSpeakerRenames,
  saveSpeakerRenames,
} from '../utils/briefingEnricher';
import { formatClock, sortUtterancesChronologically } from '../utils/exportShare';
import { useFocusTrap } from '../utils/useFocusTrap';
import {
  buildVoiceConfigFromPreset,
  detectVoicePresetId,
  formatConflictError,
  presetLabel,
  suggestWakePhrase,
} from '../utils/voicePresets';
import { AiBriefingView } from './AiBriefingView';
import { BotAvatar } from './BotAvatar';
import { ExportShareMenu } from './ExportShareMenu';
import {
  LivePresenceHeader,
  type DetailWorkspaceLayout,
} from './LivePresenceHeader';
import type { SettingsTabId } from './SettingsDrawer';

export type DetailTab = 'transcript' | 'screens' | 'summary';

function formatStartTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function isRenderableImageSrc(path: string): boolean {
  return /^(data:image\/|https?:\/\/|blob:|\/api\/)/i.test(path.trim());
}

function speakerToneIndex(speaker: string): number {
  const key = speaker.trim().toLowerCase() || 'speaker';
  return fnv1a32(key) % 6;
}

function speakerInitials(speaker: string): string {
  const parts = speaker
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
}

function isActiveStatus(status: MeetingStatus): boolean {
  return status === 'in_call' || status === 'joining' || status === 'lobby' || status === 'leaving';
}

function isMeetingLiveVoice(
  voiceSnap?: MeetingVoiceSnapshot | null,
  dialogue?: DialogueState,
): boolean {
  if (voiceSnap) {
    const cfg = voiceSnap.effective_voice.config;
    return Boolean(cfg.output_enabled && cfg.activation !== 'off' && !voiceSnap.emergency_muted);
  }
  return Boolean(dialogue && dialogue !== 'idle');
}

function meetingToAvatarPhase(
  status: MeetingStatus,
  dialogue: DialogueState,
  voiceSnap: MeetingVoiceSnapshot | null,
): BotAvatarPhase {
  if (status === 'error') return 'error';
  const stage = voiceSnap?.stage;
  if (dialogue === 'speaking' || stage === 'speaking') return 'speaking';
  if (
    dialogue === 'thinking' ||
    stage === 'generating' ||
    stage === 'waiting_floor' ||
    status === 'joining' ||
    status === 'lobby'
  ) {
    return 'thinking';
  }
  if (status === 'in_call') {
    return isMeetingLiveVoice(voiceSnap, dialogue) ? 'listening' : 'recording';
  }
  if (dialogue === 'listening' || stage === 'listening') return 'listening';
  return 'idle';
}

function collectParticipantNames(
  participants: BotFarmStatus['participants'],
  utterances: Utterance[],
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const p of participants ?? []) {
    if (p.is_bot) continue;
    const name = p.display_name?.trim();
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      result.push(name);
    }
  }
  for (const u of utterances) {
    if (u.is_bot) continue;
    const name = u.speaker?.trim();
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      result.push(name);
    }
  }
  return result;
}

function highlightQueryMatches(text: string, query: string): React.ReactNode {
  const q = query.trim();
  if (!q) return text;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'));
  if (parts.length <= 1) return text;
  return parts.map((part, idx) =>
    part.toLowerCase() === q.toLowerCase() ? (
      <mark
        key={idx}
        className="rounded-[3px] px-0.5"
        style={{
          backgroundColor: 'var(--status-warn-bg)',
          color: 'var(--text-primary)',
          boxShadow: '0 0 0 1px var(--status-warn-border)',
        }}
      >
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

type StreamEntry =
  | {
      kind: 'group';
      key: string;
      speaker: string;
      originalSpeaker: string;
      isBot: boolean;
      utterances: Utterance[];
      startMs: number;
    }
  | {
      kind: 'screen';
      key: string;
      frame: ScreenFrame;
      offsetMs: number;
    };

export interface MeetingDetailViewProps {
  meeting: BotFarmStatus;
  meetingTitle: string;
  profile: BotProfile | null;
  utterances: Utterance[];
  screens: ScreenFrame[];
  summary: MeetingSummary | null;
  dialogue: DialogueState;
  voiceSnapshot: MeetingVoiceSnapshot | null;
  voicePresets: VoicePresetDescriptor[];
  detailTab: DetailTab;
  onSelectDetailTab: (tab: DetailTab) => void;
  generatingSummary: boolean;
  summaryError: string | null;
  copiedTranscript: boolean;
  toast: { kind: 'ok' | 'err'; text: string } | null;
  onBackHome: () => void;
  onOpenBotSettings: (botId: string) => void;
  onOpenSettings: (tab?: SettingsTabId) => void;
  onEnsureSummary: () => void;
  onGenerateSummary: () => void;
  onCopyTranscript: () => void;
  onLeaveMeeting: () => Promise<void>;
  onSay: (text: string) => Promise<void>;
  onUpdateMeetingVoice: (config: VoiceModeConfig, suspended?: boolean) => Promise<void>;
  onVoiceStop: () => Promise<void>;
  onVoiceResumeOutput: () => Promise<void>;
  onCaptureScreen: () => Promise<void>;
  onShowToast: (kind: 'ok' | 'err', text: string) => void;
  speakerLevels?: SpeakerLevel[];
  loadingTranscript?: boolean;
  onOpenCommandPalette?: () => void;
  workspaceLayout?: DetailWorkspaceLayout;
  onChangeWorkspaceLayout?: (layout: DetailWorkspaceLayout) => void;
  jumpTarget?: { utteranceId: number; nonce: number } | null;
}

const TALK_BAR_OPACITIES = [0.92, 0.68, 0.48, 0.34, 0.24, 0.16];

export function MeetingDetailView({
  meeting,
  meetingTitle,
  profile,
  utterances,
  screens,
  summary,
  dialogue,
  voiceSnapshot,
  voicePresets,
  detailTab,
  onSelectDetailTab,
  generatingSummary,
  summaryError,
  copiedTranscript: _copiedTranscript,
  toast: _toast,
  onBackHome,
  onOpenBotSettings,
  onOpenSettings,
  onEnsureSummary: _onEnsureSummary,
  onGenerateSummary,
  onCopyTranscript: _onCopyTranscript,
  onLeaveMeeting,
  onSay,
  onUpdateMeetingVoice,
  onVoiceStop,
  onVoiceResumeOutput,
  onCaptureScreen,
  onShowToast,
  speakerLevels = [],
  loadingTranscript = false,
  onOpenCommandPalette,
  workspaceLayout: controlledLayout,
  onChangeWorkspaceLayout,
  jumpTarget,
}: MeetingDetailViewProps) {
  void _copiedTranscript;
  void _toast;
  void _onEnsureSummary;
  void _onCopyTranscript;

  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true,
  );
  const [internalLayout, setInternalLayout] = useState<DetailWorkspaceLayout>(() => {
    if (detailTab === 'screens') return 'screens';
    if (typeof window !== 'undefined' && window.innerWidth >= 1024) return 'split';
    return detailTab === 'summary' ? 'notes' : 'transcript';
  });
  const [searchOpen, setSearchOpen] = useState(false);
  const [transcriptQuery, setTranscriptQuery] = useState('');
  const [speakerFilter, setSpeakerFilter] = useState<string | null>(null);
  const [speakerRenames, setSpeakerRenames] = useState<Record<string, string>>(() =>
    loadSpeakerRenames(meeting.id),
  );
  const [renamingSpeaker, setRenamingSpeaker] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const [sayText, setSayText] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [selectedFrame, setSelectedFrame] = useState<ScreenFrame | null>(null);
  const [brokenFrames, setBrokenFrames] = useState<Record<string, boolean>>({});
  const [userScrolledUp, setUserScrolledUp] = useState(false);
  const [highlightedUtteranceId, setHighlightedUtteranceId] = useState<number | null>(null);
  const [copiedUtteranceId, setCopiedUtteranceId] = useState<number | null>(null);

  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const transcriptBoxRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const lightboxRef = useRef<HTMLDivElement | null>(null);
  const lightboxTriggerRef = useRef<HTMLElement | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const pendingJumpRef = useRef<number | null>(null);
  const lightboxTitleId = useId();

  const workspaceLayout: DetailWorkspaceLayout = useMemo(() => {
    const candidate = controlledLayout ?? internalLayout;
    if (!isDesktop && candidate === 'split') return 'transcript';
    return candidate;
  }, [controlledLayout, internalLayout, isDesktop]);

  const setWorkspaceLayout = useCallback(
    (next: DetailWorkspaceLayout) => {
      setInternalLayout(next);
      onChangeWorkspaceLayout?.(next);
      if (next === 'screens') onSelectDetailTab('screens');
      else if (next === 'notes') onSelectDetailTab('summary');
      else onSelectDetailTab('transcript');
    },
    [onChangeWorkspaceLayout, onSelectDetailTab],
  );

  // Track desktop breakpoint >= 1024px
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mql = window.matchMedia('(min-width: 1024px)');
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    setIsDesktop(mql.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  // Reset per-meeting ephemeral UI state on meeting switch (FE-032)
  useEffect(() => {
    setUserScrolledUp(false);
    setSearchOpen(false);
    setTranscriptQuery('');
    setSpeakerFilter(null);
    setSelectedFrame(null);
    setBrokenFrames({});
    setRenamingSpeaker(null);
    setRenameDraft('');
    setHighlightedUtteranceId(null);
    setSpeakerRenames(loadSpeakerRenames(meeting.id));
  }, [meeting.id]);

  // Sync initial layout when detailTab is set externally (e.g. clicking AI-сводка from Home)
  useEffect(() => {
    if (controlledLayout !== undefined) return;
    if (detailTab === 'screens') {
      setInternalLayout('screens');
    } else if (detailTab === 'summary') {
      setInternalLayout(isDesktop ? 'split' : 'notes');
    } else {
      setInternalLayout(isDesktop ? 'split' : 'transcript');
    }
    // Only respond to explicit detailTab/meeting.id changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meeting.id, detailTab]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    };
  }, []);

  // Focus trap + body scroll lock for accessible Screen Frame Lightbox (P0-06, FE-036)
  useFocusTrap(lightboxRef, Boolean(selectedFrame), {
    onClose: () => setSelectedFrame(null),
    returnFocusTo: lightboxTriggerRef,
  });

  useEffect(() => {
    if (!selectedFrame) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (screens.length <= 1) return;
      const idx = screens.findIndex((s) => s.frame_id === selectedFrame.frame_id);
      if (idx < 0) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setSelectedFrame(screens[(idx + 1) % screens.length]);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setSelectedFrame(screens[(idx - 1 + screens.length) % screens.length]);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', onKey);
    };
  }, [selectedFrame, screens]);

  const isActive = isActiveStatus(meeting.status);
  const isInCall = meeting.status === 'in_call';
  const isLobbyOrJoining = meeting.status === 'lobby' || meeting.status === 'joining';
  const botName = profile?.display_name || profile?.name || meeting.bot_profile_id;
  const avatarPhase = meetingToAvatarPhase(meeting.status, dialogue, voiceSnapshot);

  // Apply local speaker renames across utterances, summary, and exports
  const sortedRawUtterances = useMemo(
    () => sortUtterancesChronologically(utterances),
    [utterances],
  );
  const displayUtterances = useMemo(
    () => applySpeakerRenamesToUtterances(sortedRawUtterances, speakerRenames),
    [sortedRawUtterances, speakerRenames],
  );
  const displaySummary = useMemo(
    () => applySpeakerRenamesToSummary(summary, speakerRenames),
    [summary, speakerRenames],
  );

  // Reverse map display name -> original speaker name for rename persistence
  const originalSpeakerByDisplay = useMemo(() => {
    const map = new Map<string, string>();
    for (const u of sortedRawUtterances) {
      const disp = speakerRenames[u.speaker] ?? u.speaker;
      if (!map.has(disp)) map.set(disp, u.speaker);
    }
    return map;
  }, [sortedRawUtterances, speakerRenames]);

  const participants = useMemo(
    () => collectParticipantNames(meeting.participants, displayUtterances),
    [meeting.participants, displayUtterances],
  );
  const talkRatios = useMemo(() => computeTalkRatios(displayUtterances), [displayUtterances]);
  const [checkedTasks, setCheckedTasks] = useState<Set<number>>(() => loadActionChecks(meeting.id));
  useEffect(() => {
    setCheckedTasks(loadActionChecks(meeting.id));
  }, [meeting.id]);

  const effectiveVoiceConfig: VoiceModeConfig | null =
    voiceSnapshot?.effective_voice.config ?? profile?.voice_config ?? null;
  const activePresetId: VoicePresetId = effectiveVoiceConfig
    ? detectVoicePresetId(effectiveVoiceConfig)
    : 'quiet_secretary';
  const emergencyMuted = voiceSnapshot?.emergency_muted ?? false;
  const effectiveOutputEnabled = effectiveVoiceConfig?.output_enabled ?? false;
  const isSilentMode = activePresetId === 'quiet_secretary' || !effectiveOutputEnabled;
  const voiceAllowedNow = isInCall && !isSilentMode && !emergencyMuted;

  const showingTranscriptPane =
    workspaceLayout === 'transcript' || (isDesktop && workspaceLayout === 'split');
  const showingNotesPane =
    workspaceLayout === 'notes' || (isDesktop && workspaceLayout === 'split');

  // Ctrl+F / Cmd+F opens transcript search when transcript pane is visible (FE-035)
  useEffect(() => {
    if (!showingTranscriptPane) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        if (selectedFrame) return;
        e.preventDefault();
        setSearchOpen(true);
        window.requestAnimationFrame(() => searchInputRef.current?.focus());
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [showingTranscriptPane, selectedFrame]);

  const filteredUtterances = useMemo(() => {
    let list = displayUtterances;
    if (speakerFilter) {
      list = list.filter((u) => u.speaker === speakerFilter);
    }
    const q = transcriptQuery.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (u) => u.text.toLowerCase().includes(q) || u.speaker.toLowerCase().includes(q),
      );
    }
    return list;
  }, [displayUtterances, speakerFilter, transcriptQuery]);

  // Build grouped consecutive utterances + interleaved unique ScreenFrames
  const streamEntries = useMemo<StreamEntry[]>(() => {
    const entries: StreamEntry[] = [];
    const meetingStartMs = Date.parse(meeting.started_at);
    const uniqueSlides =
      !speakerFilter && !transcriptQuery.trim()
        ? screens
            .filter((s) => !s.is_revisit)
            .map((frame) => {
              const capMs = Date.parse(frame.captured_at);
              const offsetMs =
                !Number.isNaN(meetingStartMs) && !Number.isNaN(capMs)
                  ? Math.max(0, capMs - meetingStartMs)
                  : Number.MAX_SAFE_INTEGER;
              return { frame, offsetMs };
            })
            .sort((a, b) => a.offsetMs - b.offsetMs)
        : [];

    let slideIdx = 0;
    for (const u of filteredUtterances) {
      while (slideIdx < uniqueSlides.length && uniqueSlides[slideIdx].offsetMs <= u.start_ms) {
        const s = uniqueSlides[slideIdx++];
        entries.push({
          kind: 'screen',
          key: `screen:${s.frame.frame_id}`,
          frame: s.frame,
          offsetMs: s.offsetMs,
        });
      }
      const prev = entries[entries.length - 1];
      const prevUtt =
        prev && prev.kind === 'group' ? prev.utterances[prev.utterances.length - 1] : null;
      if (
        prev &&
        prev.kind === 'group' &&
        prevUtt &&
        prev.speaker === u.speaker &&
        prev.isBot === u.is_bot &&
        u.start_ms - prevUtt.start_ms <= 60_000
      ) {
        prev.utterances.push(u);
      } else {
        entries.push({
          kind: 'group',
          key: `grp:${u.id}_${u.seq}`,
          speaker: u.speaker,
          originalSpeaker: originalSpeakerByDisplay.get(u.speaker) ?? u.speaker,
          isBot: u.is_bot,
          utterances: [u],
          startMs: u.start_ms,
        });
      }
    }
    // Append remaining slides at the end only when there are utterances
    if (filteredUtterances.length > 0) {
      while (slideIdx < uniqueSlides.length) {
        const s = uniqueSlides[slideIdx++];
        entries.push({
          kind: 'screen',
          key: `screen:${s.frame.frame_id}`,
          frame: s.frame,
          offsetMs: s.offsetMs,
        });
      }
    }
    return entries;
  }, [filteredUtterances, screens, meeting.started_at, speakerFilter, transcriptQuery, originalSpeakerByDisplay]);

  const scrollToAndFlashUtterance = useCallback((utteranceId: number) => {
    const container = transcriptBoxRef.current;
    const target =
      container?.querySelector<HTMLElement>(`[data-utterance-id="${utteranceId}"]`) ??
      document.querySelector<HTMLElement>(`[data-utterance-id="${utteranceId}"]`);
    if (!target) return false;
    setUserScrolledUp(true);
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightedUtteranceId(utteranceId);
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => {
      setHighlightedUtteranceId((prev) => (prev === utteranceId ? null : prev));
    }, 1850);
    return true;
  }, []);

  const handleJumpToUtterance = useCallback(
    (utteranceId: number) => {
      if (speakerFilter) setSpeakerFilter(null);
      if (transcriptQuery) setTranscriptQuery('');
      if (!showingTranscriptPane) {
        pendingJumpRef.current = utteranceId;
        setWorkspaceLayout(isDesktop ? 'split' : 'transcript');
        return;
      }
      if (!scrollToAndFlashUtterance(utteranceId)) {
        pendingJumpRef.current = utteranceId;
      }
    },
    [speakerFilter, transcriptQuery, showingTranscriptPane, isDesktop, setWorkspaceLayout, scrollToAndFlashUtterance],
  );

  // Execute deferred jump once transcript pane mounts or filters clear
  useEffect(() => {
    if (pendingJumpRef.current == null || !showingTranscriptPane) return;
    const targetId = pendingJumpRef.current;
    const rafId = window.requestAnimationFrame(() => {
      if (scrollToAndFlashUtterance(targetId)) {
        pendingJumpRef.current = null;
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [showingTranscriptPane, filteredUtterances.length, scrollToAndFlashUtterance]);

  // Respond to external jumpTarget (from Command Palette or History FTS5 search)
  useEffect(() => {
    if (!jumpTarget) return;
    handleJumpToUtterance(jumpTarget.utteranceId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpTarget?.nonce]);

  // Auto-scroll to bottom on new utterances when user hasn't scrolled up
  useEffect(() => {
    if (showingTranscriptPane && !userScrolledUp && pendingJumpRef.current == null) {
      transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [displayUtterances.length, userScrolledUp, showingTranscriptPane]);

  const handleTranscriptScroll = () => {
    const el = transcriptBoxRef.current;
    if (!el) return;
    setUserScrolledUp(el.scrollHeight - el.scrollTop - el.clientHeight > 48);
  };

  const handleOpenLightbox = (frame: ScreenFrame, triggerEl?: HTMLElement | null) => {
    lightboxTriggerRef.current = triggerEl ?? (document.activeElement as HTMLElement | null);
    setSelectedFrame(frame);
  };

  const handleCommitSpeakerRename = (originalSpeaker: string) => {
    const nextName = renameDraft.trim();
    setRenamingSpeaker(null);
    setRenameDraft('');
    if (!nextName || nextName === originalSpeaker) {
      const next = { ...speakerRenames };
      delete next[originalSpeaker];
      setSpeakerRenames(next);
      saveSpeakerRenames(meeting.id, next);
      return;
    }
    const next = { ...speakerRenames, [originalSpeaker]: nextName };
    setSpeakerRenames(next);
    saveSpeakerRenames(meeting.id, next);
    if (speakerFilter === (speakerRenames[originalSpeaker] ?? originalSpeaker)) {
      setSpeakerFilter(nextName);
    }
    onShowToast('ok', `Спикер переименован: ${nextName}`);
  };

  const handleCopySingleUtterance = async (u: Utterance) => {
    const ok = await copyTextUniversal(`[${formatClock(u.start_ms)}] ${u.speaker}: ${u.text}`);
    if (ok) {
      setCopiedUtteranceId(u.id);
      onShowToast('ok', 'Реплика скопирована');
      window.setTimeout(() => {
        setCopiedUtteranceId((prev) => (prev === u.id ? null : prev));
      }, 1500);
    } else {
      onShowToast('err', 'Не удалось скопировать реплику');
    }
  };

  const handleSaySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = sayText.trim();
    if (!text) return;
    if (!voiceAllowedNow) {
      onShowToast(
        'err',
        emergencyMuted ? 'Голос остановлен — включите озвучку.' : 'Озвучка сейчас недоступна.',
      );
      return;
    }
    setActionBusy(true);
    try {
      await onSay(text);
      setSayText('');
    } catch (err) {
      onShowToast(
        'err',
        err instanceof CallegaApiError
          ? formatConflictError(err.code, err.message)
          : err instanceof Error
            ? err.message
            : 'Ошибка озвучки',
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleSwitchLivePreset = async (presetId: Exclude<VoicePresetId, 'custom'>) => {
    if (!isActive) return;
    setActionBusy(true);
    try {
      const existingPhrases = effectiveVoiceConfig?.wake_phrases.length
        ? effectiveVoiceConfig.wake_phrases
        : (profile?.voice_config.wake_phrases ?? []);
      const displayName = profile?.display_name ?? '';
      const nextCfg = buildVoiceConfigFromPreset(
        presetId,
        existingPhrases,
        displayName,
        voicePresets,
      );
      if (presetId === 'on_call' && nextCfg.wake_phrases.length === 0) {
        nextCfg.wake_phrases = [suggestWakePhrase(displayName) ?? 'Протоколист'];
      }
      await onUpdateMeetingVoice(nextCfg, false);
      onShowToast('ok', `Режим: ${presetLabel(presetId)}`);
    } catch (err) {
      onShowToast(
        'err',
        err instanceof CallegaApiError
          ? formatConflictError(err.code, err.message)
          : err instanceof Error
            ? err.message
            : 'Не удалось сменить режим',
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleToggleMute = async () => {
    if (!isActive) return;
    setActionBusy(true);
    try {
      if (emergencyMuted) {
        await onVoiceResumeOutput();
        onShowToast('ok', 'Голос включён');
      } else {
        await onVoiceStop();
        onShowToast('ok', 'Голос остановлен');
      }
    } catch (err) {
      onShowToast('err', err instanceof Error ? err.message : 'Ошибка управления голосом');
    } finally {
      setActionBusy(false);
    }
  };

  const handleCapture = async () => {
    if (!isActive) return;
    setActionBusy(true);
    try {
      await onCaptureScreen();
      onShowToast('ok', 'Снимок экрана запрошен');
    } catch (err) {
      onShowToast('err', err instanceof Error ? err.message : 'Ошибка захвата экрана');
    } finally {
      setActionBusy(false);
    }
  };

  const handleLeave = async () => {
    setActionBusy(true);
    try {
      await onLeaveMeeting();
      onShowToast('ok', 'Бот выведен из встречи');
    } catch (err) {
      onShowToast('err', err instanceof Error ? err.message : 'Ошибка выхода из встречи');
    } finally {
      setActionBusy(false);
    }
  };

  const selectOptionStyle: React.CSSProperties = {
    backgroundColor: 'var(--bg-surface-solid)',
    color: 'var(--text-primary)',
  };

  const selectedFrameIdx = selectedFrame
    ? screens.findIndex((s) => s.frame_id === selectedFrame.frame_id)
    : -1;

  const transcriptPane = (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Transcript Toolbar: Speaker Talk-Ratio + Filter + Inline Search */}
      <div
        className="flex shrink-0 flex-col gap-2 px-4 py-2.5 sm:px-5"
        style={{
          backgroundColor: 'var(--bg-panel)',
          boxShadow: '0 1px 0 var(--border-subtle)',
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="text-[11px] font-semibold uppercase tracking-[0.07em]"
              style={{ color: 'var(--text-muted)' }}
            >
              Расшифровка
            </span>
            <span
              className="font-mono-tabular text-[11px]"
              style={{ color: 'var(--text-muted)' }}
            >
              {transcriptQuery || speakerFilter
                ? `${filteredUtterances.length} / ${displayUtterances.length}`
                : displayUtterances.length}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            {speakerFilter && (
              <button
                type="button"
                onClick={() => setSpeakerFilter(null)}
                className="btn-ghost inline-flex h-7 items-center gap-1 px-2 text-[11px]"
              >
                <X className="h-3 w-3" />
                Сбросить фильтр
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setSearchOpen((v) => {
                  const next = !v;
                  if (next) window.requestAnimationFrame(() => searchInputRef.current?.focus());
                  return next;
                });
              }}
              className="icon-btn h-8 w-8"
              title="Поиск по расшифровке (Ctrl+F)"
              aria-label="Поиск по расшифровке"
              aria-pressed={searchOpen}
            >
              <Search className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {searchOpen && (
          <div
            className="flex items-center gap-2 rounded-[9px] px-2.5 py-1.5"
            style={{
              backgroundColor: 'var(--bg-input)',
              boxShadow: 'var(--ring-std)',
            }}
          >
            <Search className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
            <input
              ref={searchInputRef}
              type="search"
              value={transcriptQuery}
              onChange={(e) => setTranscriptQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setTranscriptQuery('');
                  setSearchOpen(false);
                }
              }}
              placeholder="Поиск по репликам и спикерам…"
              aria-label="Поиск по репликам и спикерам"
              className="min-w-0 flex-1 border-0 bg-transparent text-[12.5px] outline-none placeholder:text-[var(--text-muted)]"
              style={{ color: 'var(--text-primary)' }}
            />
            {transcriptQuery && (
              <span
                className="font-mono-tabular shrink-0 text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                {filteredUtterances.length} / {displayUtterances.length}
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                setTranscriptQuery('');
                setSearchOpen(false);
              }}
              className="icon-btn h-6 w-6"
              aria-label="Закрыть поиск"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        {/* Speaker Talk-Ratio Bar + Filter Pills + Inline Rename */}
        {talkRatios.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <div
              className="flex h-1.5 w-full overflow-hidden rounded-full"
              style={{ backgroundColor: 'var(--bg-surface)' }}
              aria-label="Доля речи участников"
            >
              {talkRatios.map((item, idx) => (
                <div
                  key={`${item.speaker}-${idx}`}
                  style={{
                    width: `${item.sharePct}%`,
                    backgroundColor: 'var(--text-primary)',
                    opacity: TALK_BAR_OPACITIES[idx % TALK_BAR_OPACITIES.length],
                  }}
                  title={`${item.speaker}: ${item.sharePct}% (${item.utteranceCount} репл.)`}
                />
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {talkRatios.map((item, idx) => {
                const orig = originalSpeakerByDisplay.get(item.speaker) ?? item.speaker;
                const isSelected = speakerFilter === item.speaker;
                const isEditing = renamingSpeaker === orig;

                if (isEditing) {
                  return (
                    <form
                      key={orig}
                      onSubmit={(e) => {
                        e.preventDefault();
                        handleCommitSpeakerRename(orig);
                      }}
                      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5"
                      style={{
                        backgroundColor: 'var(--bg-input)',
                        boxShadow: 'var(--ring-strong)',
                      }}
                    >
                      <input
                        type="text"
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            setRenamingSpeaker(null);
                          }
                        }}
                        autoFocus
                        aria-label={`Новое имя для ${item.speaker}`}
                        className="w-28 border-0 bg-transparent text-[11.5px] outline-none"
                        style={{ color: 'var(--text-primary)' }}
                      />
                      <button
                        type="submit"
                        className="inline-grid h-5 w-5 cursor-pointer place-items-center rounded-full border-0 bg-transparent"
                        style={{ color: 'var(--status-live-text)' }}
                        aria-label="Сохранить имя"
                      >
                        <Check className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setRenamingSpeaker(null)}
                        className="inline-grid h-5 w-5 cursor-pointer place-items-center rounded-full border-0 bg-transparent"
                        style={{ color: 'var(--text-muted)' }}
                        aria-label="Отмена"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </form>
                  );
                }

                return (
                  <div
                    key={`${orig}-${idx}`}
                    className="inline-flex items-center gap-0.5 rounded-full pr-1 text-[11px] transition-colors"
                    style={{
                      backgroundColor: isSelected ? 'var(--accent)' : 'var(--bg-surface)',
                      color: isSelected ? 'var(--accent-fg)' : 'var(--text-secondary)',
                      border: `1px solid ${isSelected ? 'transparent' : 'var(--border-subtle)'}`,
                    }}
                  >
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() =>
                        setSpeakerFilter((prev) => (prev === item.speaker ? null : item.speaker))
                      }
                      className="inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent py-0.5 pl-2 pr-1 text-inherit"
                      title={`Фильтровать реплики: ${item.speaker}`}
                    >
                      <span
                        className="h-2 w-2 rounded-full"
                        style={{
                          backgroundColor: isSelected ? 'var(--accent-fg)' : 'var(--text-primary)',
                          opacity: isSelected
                            ? 0.9
                            : TALK_BAR_OPACITIES[idx % TALK_BAR_OPACITIES.length],
                        }}
                        aria-hidden="true"
                      />
                      <span className="max-w-[110px] truncate font-medium">{item.speaker}</span>
                      <span className="font-mono-tabular opacity-75">{item.sharePct}%</span>
                    </button>
                    {!item.isBot && (
                      <button
                        type="button"
                        onClick={() => {
                          setRenamingSpeaker(orig);
                          setRenameDraft(item.speaker);
                        }}
                        className="inline-grid h-5 w-5 cursor-pointer place-items-center rounded-full border-0 bg-transparent opacity-65 transition-opacity hover:opacity-100"
                        style={{ color: 'inherit' }}
                        title={`Переименовать «${item.speaker}»`}
                        aria-label={`Переименовать спикера ${item.speaker}`}
                      >
                        <Pencil className="h-2.5 w-2.5" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Scrollable Transcript Stream */}
      <div
        ref={transcriptBoxRef}
        onScroll={handleTranscriptScroll}
        className="relative min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5"
      >
        {loadingTranscript && displayUtterances.length === 0 ? (
          <div className="mx-auto flex max-w-[760px] flex-col gap-3" aria-busy="true">
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="flex animate-pulse items-start gap-2.5 rounded-[12px] p-3"
                style={{
                  backgroundColor: 'var(--bg-panel)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div
                  className="h-7 w-7 shrink-0 rounded-full"
                  style={{ backgroundColor: 'var(--bg-surface)' }}
                />
                <div className="flex flex-1 flex-col gap-2">
                  <div
                    className="h-3 w-28 rounded"
                    style={{ backgroundColor: 'var(--bg-surface)' }}
                  />
                  <div
                    className="h-3.5 w-full rounded"
                    style={{ backgroundColor: 'var(--bg-surface)' }}
                  />
                </div>
              </div>
            ))}
          </div>
        ) : streamEntries.length === 0 ? (
          <div
            className="flex h-full min-h-[180px] flex-col items-center justify-center gap-2 text-center text-[13px]"
            style={{ color: 'var(--text-muted)' }}
          >
            <span>
              {transcriptQuery || speakerFilter
                ? 'Совпадений не найдено.'
                : meeting.status === 'error'
                  ? 'Встреча завершилась с ошибкой — реплик не записано.'
                  : !isActive
                    ? 'В этой записи нет реплик.'
                    : 'Ожидаем первые реплики встречи…'}
            </span>
          </div>
        ) : (
          <div className="mx-auto flex max-w-[760px] flex-col gap-3.5">
            {streamEntries.map((entry, entryIdx) => {
              if (entry.kind === 'screen') {
                const f = entry.frame;
                const showImg = isRenderableImageSrc(f.file_path) && !brokenFrames[f.frame_id];
                return (
                  <div key={entry.key} className="flex justify-center py-0.5">
                    <button
                      type="button"
                      onClick={(e) => handleOpenLightbox(f, e.currentTarget)}
                      className="flex w-full max-w-[460px] cursor-pointer items-center gap-3 rounded-[11px] p-2 text-left transition-colors hover:border-[var(--border-strong)]"
                      style={{
                        backgroundColor: 'var(--bg-panel)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      <div
                        className="flex h-[54px] w-[90px] shrink-0 items-center justify-center overflow-hidden rounded-[7px]"
                        style={{ backgroundColor: 'var(--bg-surface)' }}
                      >
                        {showImg ? (
                          <img
                            src={f.file_path}
                            alt={f.digest_text || `Слайд — ${f.presenter}`}
                            loading="lazy"
                            onError={() =>
                              setBrokenFrames((prev) => ({ ...prev, [f.frame_id]: true }))
                            }
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <Monitor className="h-4 w-4" style={{ color: 'var(--text-muted)' }} />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 text-[11.5px] font-medium" style={{ color: 'var(--text-primary)' }}>
                          <Monitor className="h-3 w-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
                          <span className="truncate">Слайд · {f.presenter || 'Экран'}</span>
                          <span className="font-mono-tabular shrink-0 text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                            {formatStartTime(f.captured_at)}
                          </span>
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
                          {f.digest_text || `${f.width}×${f.height}`}
                        </p>
                      </div>
                    </button>
                  </div>
                );
              }

              // Grouped consecutive utterances
              const isBotGroup = entry.isBot;
              const toneIdx = speakerToneIndex(entry.speaker);
              const isLastEntry = entryIdx === streamEntries.length - 1;

              if (isBotGroup) {
                const displayBotName = entry.speaker || botName;
                return (
                  <div key={entry.key} className="flex flex-col items-end gap-1.5">
                    {entry.utterances.map((u, uIdx) => {
                      const isFlashing = highlightedUtteranceId === u.id;
                      return (
                        <article
                          key={`${u.id}_${u.seq}`}
                          data-utterance-id={u.id}
                          className={`group chat-bubble-bot relative flex flex-col gap-1 ${
                            isFlashing ? 'utterance-flash-ring' : ''
                          }`}
                        >
                          {uIdx === 0 && (
                            <div className="flex items-center justify-between gap-3">
                              <span
                                className="inline-flex min-w-0 items-center gap-1.5 text-[12px] font-semibold"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                <BotAvatar
                                  botId={meeting.bot_profile_id}
                                  name={displayBotName}
                                  size={18}
                                  phase="idle"
                                />
                                <span className="truncate">{displayBotName}</span>
                              </span>
                              <span
                                className="font-mono-tabular shrink-0 text-[11px]"
                                style={{ color: 'var(--text-muted)' }}
                              >
                                {formatClock(u.start_ms)}
                              </span>
                            </div>
                          )}
                          <div className="flex items-start justify-between gap-2">
                            <p
                              className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[13.5px] leading-[1.55]"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {highlightQueryMatches(u.text, transcriptQuery)}
                            </p>
                            <button
                              type="button"
                              onClick={() => void handleCopySingleUtterance(u)}
                              className="icon-btn h-6 w-6 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                              title="Копировать реплику"
                              aria-label="Копировать реплику"
                            >
                              {copiedUtteranceId === u.id ? (
                                <Check className="h-3 w-3" style={{ color: 'var(--status-live-dot)' }} />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                            </button>
                          </div>
                          {uIdx > 0 && (
                            <span
                              className="font-mono-tabular self-end text-[10.5px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {formatClock(u.start_ms)}
                            </span>
                          )}
                        </article>
                      );
                    })}
                  </div>
                );
              }

              return (
                <div key={entry.key} className="flex items-start justify-start gap-2.5">
                  <span
                    className={`chat-speaker-badge chat-speaker-tone-${toneIdx} mt-0.5`}
                    title={entry.speaker}
                    aria-hidden="true"
                  >
                    {speakerInitials(entry.speaker)}
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    {entry.utterances.map((u, uIdx) => {
                      const isFlashing = highlightedUtteranceId === u.id;
                      const isDraft =
                        isActive &&
                        ((u.confidence != null && u.confidence < 0.55) ||
                          (isLastEntry && uIdx === entry.utterances.length - 1 && u.end_ms === u.start_ms));
                      return (
                        <article
                          key={`${u.id}_${u.seq}`}
                          data-utterance-id={u.id}
                          className={`group chat-bubble-human chat-speaker-tone-${toneIdx} flex flex-col gap-1 ${
                            isFlashing ? 'utterance-flash-ring' : ''
                          } ${isDraft ? 'opacity-80' : ''}`}
                          style={
                            isDraft ? { borderStyle: 'dashed' } : undefined
                          }
                        >
                          {uIdx === 0 && (
                            <div className="flex items-baseline justify-between gap-3">
                              <span
                                className="truncate text-[12px] font-semibold"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                {entry.speaker}
                              </span>
                              <span
                                className="font-mono-tabular shrink-0 text-[11px]"
                                style={{ color: 'var(--text-muted)' }}
                              >
                                {formatClock(u.start_ms)}
                              </span>
                            </div>
                          )}
                          <div className="flex items-start justify-between gap-2">
                            <p
                              className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[13.5px] leading-[1.55]"
                              style={{ color: 'var(--text-body)' }}
                            >
                              {highlightQueryMatches(u.text, transcriptQuery)}
                              {isDraft && (
                                <span
                                  className="ml-1.5 text-[11px] italic"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  (уточняется…)
                                </span>
                              )}
                            </p>
                            <button
                              type="button"
                              onClick={() => void handleCopySingleUtterance(u)}
                              className="icon-btn h-6 w-6 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                              title="Копировать реплику"
                              aria-label="Копировать реплику"
                            >
                              {copiedUtteranceId === u.id ? (
                                <Check className="h-3 w-3" style={{ color: 'var(--status-live-dot)' }} />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                            </button>
                          </div>
                          {uIdx > 0 && (
                            <span
                              className="font-mono-tabular text-[10.5px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {formatClock(u.start_ms)}
                            </span>
                          )}
                        </article>
                      );
                    })}
                  </div>
                </div>
              );
            })}
            <div ref={transcriptEndRef} />
          </div>
        )}

        {userScrolledUp && displayUtterances.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setUserScrolledUp(false);
              transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
            }}
            className="btn-secondary sticky bottom-3 mx-auto block w-fit items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs"
            style={{ boxShadow: 'var(--ring-std), var(--shadow-card)' }}
          >
            <span className="inline-flex items-center gap-1.5">
              <ArrowDown className="h-3.5 w-3.5" />
              К новым репликам
            </span>
          </button>
        )}
      </div>

      {/* Lobby / Joining passive voice notice (P1-02) */}
      {isLobbyOrJoining && (
        <div
          className="flex shrink-0 items-center justify-between gap-2 px-4 py-2.5 text-[12px] sm:px-5"
          style={{
            backgroundColor: 'var(--bg-panel)',
            color: 'var(--text-secondary)',
            boxShadow: '0 -1px 0 var(--border-subtle)',
          }}
        >
          <span>Голосовой ввод станет доступен после допуска бота в звонок.</span>
        </div>
      )}

      {/* Silent mode calm bar when in_call without voice output (FE-008) */}
      {isInCall && isSilentMode && (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 py-2.5 sm:px-5"
          style={{
            backgroundColor: 'var(--bg-panel)',
            boxShadow: '0 -1px 0 var(--border-subtle)',
          }}
        >
          <span className="text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
            Тихий режим — бот только записывает и не говорит в звонок
          </span>
          <button
            type="button"
            disabled={actionBusy}
            onClick={() => void handleSwitchLivePreset('on_call')}
            className="btn-secondary inline-flex h-9 items-center gap-1.5 px-3 text-[12px]"
          >
            <Mic className="h-3.5 w-3.5" />
            Включить голос
          </button>
        </div>
      )}

      {/* Speak Bar: ONLY when in_call AND voice output enabled (FE-008, P1-02, P1-06) */}
      {isInCall && !isSilentMode && (
        <form
          onSubmit={handleSaySubmit}
          className="flex shrink-0 flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:px-5"
          style={{
            backgroundColor: 'var(--bg-panel)',
            boxShadow: '0 -1px 0 var(--border-subtle)',
          }}
        >
          <div
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[8px] px-2.5"
            style={{
              backgroundColor: 'var(--bg-surface-solid)',
              boxShadow: 'var(--ring-std)',
            }}
          >
            <span
              className="v2-dot shrink-0"
              style={{
                backgroundColor: emergencyMuted
                  ? 'var(--status-danger-dot)'
                  : 'var(--status-live-dot)',
              }}
              aria-hidden="true"
            />
            <select
              aria-label="Режим голоса"
              disabled={actionBusy}
              value={activePresetId}
              onChange={(e) => {
                const val = e.target.value;
                if (val === 'custom') return;
                void handleSwitchLivePreset(val as Exclude<VoicePresetId, 'custom'>);
              }}
              className="w-full cursor-pointer border-0 text-[12.5px] outline-none sm:w-auto"
              style={{
                colorScheme: 'inherit',
                backgroundColor: 'var(--bg-surface-solid)',
                color: 'var(--text-primary)',
              }}
            >
              {activePresetId === 'custom' && (
                <option value="custom" disabled style={selectOptionStyle}>
                  Свой режим
                </option>
              )}
              <option value="quiet_secretary" style={selectOptionStyle}>
                Только запись
              </option>
              <option value="on_call" style={selectOptionStyle}>
                Отклик по имени
              </option>
              <option value="open_dialogue" style={selectOptionStyle}>
                Свободный диалог
              </option>
            </select>
          </div>

          <div className="flex min-w-0 flex-1 items-center gap-2">
            <input
              type="text"
              value={sayText}
              onChange={(e) => setSayText(e.target.value)}
              disabled={!voiceAllowedNow || actionBusy}
              placeholder={emergencyMuted ? 'Голос остановлен…' : 'Сказать в звонок…'}
              aria-label="Сказать в звонок"
              className="h-10 min-w-0 flex-1 rounded-[8px] border-0 px-3 text-[13px] outline-none placeholder:text-[var(--text-muted)] disabled:opacity-50 sm:h-9"
              style={{
                backgroundColor: 'var(--bg-input)',
                boxShadow: 'var(--ring-subtle)',
                color: 'var(--text-primary)',
              }}
            />
            <button
              type="submit"
              disabled={!voiceAllowedNow || actionBusy || !sayText.trim()}
              className="btn-primary inline-grid h-10 w-10 shrink-0 place-items-center rounded-[8px] sm:h-9 sm:w-9"
              title="Отправить реплику в звонок"
              aria-label="Отправить реплику в звонок"
            >
              <Send className="h-[15px] w-[15px]" />
            </button>
            <button
              type="button"
              onClick={() => void handleToggleMute()}
              disabled={actionBusy}
              className={
                emergencyMuted
                  ? 'icon-btn h-10 w-10 sm:h-9 sm:w-9'
                  : 'danger-icon h-10 w-10 sm:h-9 sm:w-9'
              }
              title={emergencyMuted ? 'Возобновить голос' : 'Выключить голос'}
              aria-label={emergencyMuted ? 'Возобновить голос' : 'Выключить голос'}
            >
              {emergencyMuted ? (
                <Volume2 className="h-[15px] w-[15px]" />
              ) : (
                <MicOff className="h-[15px] w-[15px]" />
              )}
            </button>
          </div>
        </form>
      )}
    </div>
  );

  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-mica)' }}
    >
      <LivePresenceHeader
        meeting={meeting}
        meetingTitle={meetingTitle}
        botName={botName}
        phase={avatarPhase}
        dialogue={dialogue}
        voiceSnapshot={voiceSnapshot}
        speakerLevels={speakerLevels}
        utterances={displayUtterances}
        screensCount={screens.length}
        hasSummary={Boolean(displaySummary)}
        workspaceLayout={workspaceLayout}
        onChangeWorkspaceLayout={setWorkspaceLayout}
        onBackHome={onBackHome}
        onInterruptSpeech={onVoiceStop}
        onOpenCommandPalette={() => onOpenCommandPalette?.()}
        onOpenBotSettings={profile ? () => onOpenBotSettings(profile.id) : undefined}
        onRequestLeave={handleLeave}
        isDesktop={isDesktop}
        exportSlot={
          <ExportShareMenu
            title={`${meetingTitle} (${formatStartTime(meeting.started_at)})`}
            filename={`callega-${meeting.id}`}
            utterances={displayUtterances}
            summary={displaySummary}
            screens={screens}
            checkedTaskIndices={checkedTasks}
            onFeedback={(msg) => onShowToast('ok', msg)}
          />
        }
      />

      {/* Main Workspace Area: Split (60% Notes / 40% Live Transcript) or Single Pane */}
      {workspaceLayout === 'screens' ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-7">
          <div className="mx-auto flex max-w-[920px] flex-col gap-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px]" style={{ color: 'var(--text-secondary)' }}>
                Захваченные кадры демонстрации экрана · {screens.length}
              </span>
              {isInCall && (
                <button
                  type="button"
                  onClick={() => void handleCapture()}
                  disabled={actionBusy}
                  className="btn-secondary inline-flex h-9 items-center gap-1.5 px-3 text-[12.5px]"
                >
                  <Camera className="h-3.5 w-3.5" />
                  Снять кадр
                </button>
              )}
            </div>
            {screens.length === 0 ? (
              <div
                className="flex min-h-[200px] flex-col items-center justify-center gap-2 rounded-[14px] p-6 text-center text-[13px]"
                style={{
                  backgroundColor: 'var(--bg-panel)',
                  border: '1px dashed var(--border-subtle)',
                  color: 'var(--text-muted)',
                }}
              >
                <Monitor className="h-5 w-5" />
                <span>Кадров демонстрации экрана пока нет.</span>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
                {screens.map((frame) => {
                  const showImg =
                    isRenderableImageSrc(frame.file_path) && !brokenFrames[frame.frame_id];
                  return (
                    <button
                      key={frame.frame_id}
                      type="button"
                      onClick={(e) => handleOpenLightbox(frame, e.currentTarget)}
                      className="v2-card flex cursor-pointer flex-col overflow-hidden p-0 text-left transition-colors hover:border-[var(--border-strong)]"
                    >
                      <div
                        className="flex aspect-video w-full items-center justify-center overflow-hidden"
                        style={{ backgroundColor: 'var(--bg-surface)' }}
                      >
                        {showImg ? (
                          <img
                            src={frame.file_path}
                            alt={frame.digest_text || `Слайд — ${frame.presenter}`}
                            loading="lazy"
                            onError={() =>
                              setBrokenFrames((prev) => ({ ...prev, [frame.frame_id]: true }))
                            }
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <div
                            className="flex flex-col items-center gap-1.5 text-[12px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            <Monitor className="h-5 w-5" />
                            <span>Превью недоступно</span>
                          </div>
                        )}
                      </div>
                      <div className="flex flex-col gap-1 p-3">
                        <div className="flex items-center justify-between gap-2 text-[12.5px] font-medium">
                          <span className="truncate" style={{ color: 'var(--text-primary)' }}>
                            {frame.presenter || 'Экран'}
                          </span>
                          <span
                            className="font-mono-tabular shrink-0 text-[11px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {formatStartTime(frame.captured_at)}
                          </span>
                        </div>
                        <p
                          className="line-clamp-3 text-[12px] leading-snug"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {frame.digest_text || `${frame.width}×${frame.height}`}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {showingNotesPane && (
            <div
              className={`flex min-h-0 min-w-0 flex-col overflow-hidden ${
                isDesktop && workspaceLayout === 'split' ? 'flex-[3]' : 'flex-1'
              }`}
            >
              <AiBriefingView
                meetingId={meeting.id}
                meetingTitle={meetingTitle}
                meetingStartedAt={meeting.started_at}
                participants={participants}
                isActiveMeeting={isActive}
                summary={displaySummary}
                utterances={displayUtterances}
                screens={screens}
                generating={generatingSummary}
                error={summaryError}
                onGenerate={onGenerateSummary}
                onJumpToUtterance={handleJumpToUtterance}
                onSelectScreenFrame={(frame) => handleOpenLightbox(frame)}
                onOpenAiKeySettings={() => onOpenSettings('system')}
                onCheckedTasksChange={setCheckedTasks}
                onFeedback={(msg) => onShowToast('ok', msg)}
              />
            </div>
          )}

          {showingTranscriptPane && (
            <div
              className={`flex min-h-0 min-w-0 flex-col overflow-hidden ${
                isDesktop && workspaceLayout === 'split'
                  ? 'flex-[2] min-w-[340px] border-l'
                  : 'flex-1'
              }`}
              style={
                isDesktop && workspaceLayout === 'split'
                  ? { borderColor: 'var(--border-subtle)' }
                  : undefined
              }
            >
              {transcriptPane}
            </div>
          )}
        </div>
      )}

      {/* Accessible Screen Frame Lightbox (P0-06, P0-05) */}
      {selectedFrame && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: 'var(--backdrop-color)' }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setSelectedFrame(null);
          }}
        >
          <div
            ref={lightboxRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={lightboxTitleId}
            className="v2-card flex max-h-[90dvh] w-full max-w-2xl flex-col gap-3 overflow-y-auto p-5"
            style={{ boxShadow: 'var(--ring-strong), var(--shadow-drawer)' }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h2
                  id={lightboxTitleId}
                  className="truncate text-[14.5px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {selectedFrame.presenter || 'Снимок экрана'}
                </h2>
                <span
                  className="font-mono-tabular text-[11.5px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {formatStartTime(selectedFrame.captured_at)}
                  {screens.length > 1 && selectedFrameIdx >= 0
                    ? ` · Слайд ${selectedFrameIdx + 1} из ${screens.length}`
                    : ''}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {screens.length > 1 && selectedFrameIdx >= 0 && (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedFrame(
                          screens[(selectedFrameIdx - 1 + screens.length) % screens.length],
                        )
                      }
                      className="icon-btn h-8 w-8"
                      aria-label="Предыдущий слайд"
                    >
                      <ChevronLeft className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedFrame(screens[(selectedFrameIdx + 1) % screens.length])
                      }
                      className="icon-btn h-8 w-8"
                      aria-label="Следующий слайд"
                    >
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setSelectedFrame(null)}
                  className="icon-btn h-8 w-8"
                  aria-label="Закрыть просмотр слайда"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div
              className="flex aspect-video w-full items-center justify-center overflow-hidden rounded-[10px]"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              {isRenderableImageSrc(selectedFrame.file_path) &&
              !brokenFrames[selectedFrame.frame_id] ? (
                <img
                  src={selectedFrame.file_path}
                  alt={selectedFrame.digest_text || 'Слайд встречи'}
                  onError={() =>
                    setBrokenFrames((prev) => ({ ...prev, [selectedFrame.frame_id]: true }))
                  }
                  className="h-full w-full object-contain"
                />
              ) : (
                <div
                  className="flex flex-col items-center gap-2 text-[13px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <Monitor className="h-7 w-7" />
                  <span>Превью изображения недоступно</span>
                </div>
              )}
            </div>

            <p className="text-[13px] leading-relaxed" style={{ color: 'var(--text-body)' }}>
              {selectedFrame.digest_text || 'Нет текстового описания кадра.'}
            </p>
            <div
              className="font-mono-tabular text-[11px]"
              style={{ color: 'var(--text-muted)' }}
            >
              {selectedFrame.width}×{selectedFrame.height}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
