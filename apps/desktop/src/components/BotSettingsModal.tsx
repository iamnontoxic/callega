import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Link2,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Shuffle,
  Trash2,
  Unlink,
  Video,
  X,
} from 'lucide-react';
import { CallegaApiError } from '../api/client';
import type {
  BotMode,
  BotProfile,
  CreateHermesBindingRequest,
  HermesBinding,
  HermesScope,
  HermesStatusResponse,
  VoicePresetDescriptor,
} from '../api/types';
import {
  BOT_AVATAR_SHAPES,
  generateRandomAvatarSeed,
  getBotAvatarOverride,
  resolveBotAvatarSpec,
  setBotAvatarOverride,
  type BotAvatarShape,
} from '../utils/botAvatar';
import { useFocusTrap } from '../utils/useFocusTrap';
import {
  HERMES_SCOPE_CATALOG,
  TTS_VOICE_PRESETS,
  formatConflictError,
  hermesBindingStatusVisual,
  hermesDiscoveryLabel,
  validateVoiceConfig,
} from '../utils/voicePresets';
import { BotAvatar } from './BotAvatar';
import { VoiceModeEditor } from './VoiceModeEditor';

type BotProfileDraft = BotProfile & {
  virtual_camera_avatar?: boolean;
};

const DEFAULT_HERMES_SCOPES: HermesScope[] = HERMES_SCOPE_CATALOG.filter(
  (s) => s.defaultChecked,
).map((s) => s.id);

const OPTION_STYLE = {
  backgroundColor: 'var(--bg-panel)',
  color: 'var(--text-primary)',
} as const;

function isKnownPresetVoice(voice?: string | null): boolean {
  const cleaned = (voice ?? '').trim();
  if (!cleaned) return false;
  return TTS_VOICE_PRESETS.some((item) => item.id === cleaned);
}

export interface BotSettingsModalProps {
  profile: BotProfile | null;
  voicePresets: VoicePresetDescriptor[];
  hermesStatus: HermesStatusResponse;
  isOfflineDemo: boolean;
  onClose: () => void;
  onSaveProfile: (
    profile: BotProfile,
    isNew: boolean,
    ifMatch?: number | string | null,
  ) => Promise<void>;
  onDeleteProfile: (botId: string) => Promise<void>;
  onRefreshHermesStatus: () => Promise<void>;
  onCreateHermesBinding: (req: CreateHermesBindingRequest) => Promise<HermesBinding>;
  onRevokeHermesBinding: (bindingId: string) => Promise<void>;
  onSavedToast?: (msg: string) => void;
  returnFocusTo?: RefObject<HTMLElement | null>;
}

export function BotSettingsModal({
  profile,
  voicePresets,
  hermesStatus,
  isOfflineDemo,
  onClose,
  onSaveProfile,
  onDeleteProfile,
  onRefreshHermesStatus,
  onCreateHermesBinding,
  onRevokeHermesBinding,
  onSavedToast,
  returnFocusTo,
}: BotSettingsModalProps) {
  const uid = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const advancedRef = useRef<HTMLDivElement | null>(null);

  const [loadedProfileId, setLoadedProfileId] = useState<string | null>(profile?.id ?? null);
  const [loadedRevision, setLoadedRevision] = useState<number>(profile?.profile_revision ?? 0);
  const [draft, setDraft] = useState<BotProfileDraft | null>(() =>
    profile
      ? {
          ...profile,
          virtual_camera_avatar: (profile as BotProfileDraft).virtual_camera_avatar ?? true,
        }
      : null,
  );
  const [isDirty, setIsDirty] = useState(false);

  const [avatarShape, setAvatarShape] = useState<BotAvatarShape | undefined>(() => {
    if (!profile) return undefined;
    return getBotAvatarOverride(profile.id || profile.name)?.shape;
  });
  const [avatarSeed, setAvatarSeed] = useState<string | undefined>(() => {
    if (!profile) return undefined;
    return getBotAvatarOverride(profile.id || profile.name)?.seed;
  });
  const [savedAvatarSnapshot, setSavedAvatarSnapshot] = useState<{
    shape?: BotAvatarShape;
    seed?: string;
  }>(() => {
    if (!profile) return {};
    const existing = getBotAvatarOverride(profile.id || profile.name);
    return { shape: existing?.shape, seed: existing?.seed };
  });

  const [customTtsMode, setCustomTtsMode] = useState<boolean>(() => {
    if (!profile) return false;
    const voice = (profile.tts_voice ?? '').trim();
    return Boolean(voice && !isKnownPresetVoice(voice));
  });

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmRevokeHermesId, setConfirmRevokeHermesId] = useState<string | null>(null);
  const [nameInvalid, setNameInvalid] = useState(false);
  const [slugInvalid, setSlugInvalid] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [hermesBusy, setHermesBusy] = useState(false);
  const [refreshingHermes, setRefreshingHermes] = useState(false);
  const [hermesNotice, setHermesNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [selectedScopes, setSelectedScopes] = useState<HermesScope[]>(DEFAULT_HERMES_SCOPES);
  const [selectedTargetIdx, setSelectedTargetIdx] = useState(0);

  // Synchronously initialize/reset local draft when opening a profile or switching bots
  // so dialogRef mounts on the first open commit for immediate useFocusTrap focus capture.
  const incomingId = profile?.id ?? null;
  const incomingRevision = profile?.profile_revision ?? 0;
  if (incomingId !== loadedProfileId) {
    setLoadedProfileId(incomingId);
    setLoadedRevision(incomingRevision);
    setIsDirty(false);
    setFeedback(null);
    setHermesNotice(null);
    setConfirmDelete(false);
    setConfirmRevokeHermesId(null);
    setNameInvalid(false);
    setSlugInvalid(false);
    setAdvancedOpen(false);
    setSelectedScopes(DEFAULT_HERMES_SCOPES);
    setSelectedTargetIdx(0);
    if (profile) {
      const nextDraft: BotProfileDraft = {
        ...profile,
        virtual_camera_avatar: (profile as BotProfileDraft).virtual_camera_avatar ?? true,
      };
      setDraft(nextDraft);
      const existing = getBotAvatarOverride(profile.id || profile.name);
      setAvatarShape(existing?.shape);
      setAvatarSeed(existing?.seed);
      setSavedAvatarSnapshot({ shape: existing?.shape, seed: existing?.seed });
      const voice = (profile.tts_voice ?? '').trim();
      setCustomTtsMode(Boolean(voice && !isKnownPresetVoice(voice)));
    } else {
      setDraft(null);
      setAvatarShape(undefined);
      setAvatarSeed(undefined);
      setSavedAvatarSnapshot({});
      setCustomTtsMode(false);
    }
  } else if (profile && incomingRevision !== loadedRevision) {
    setLoadedRevision(incomingRevision);
    if (!isDirty) {
      setDraft({
        ...profile,
        virtual_camera_avatar: (profile as BotProfileDraft).virtual_camera_avatar ?? true,
      });
      const voice = (profile.tts_voice ?? '').trim();
      setCustomTtsMode(Boolean(voice && !isKnownPresetVoice(voice)));
    } else {
      setDraft((prev) =>
        prev ? { ...prev, profile_revision: profile.profile_revision } : prev,
      );
    }
  }

  const resolvedAvatar = useMemo(() => {
    if (!draft) return null;
    // Always pass an explicit object so unsaved resets override localStorage in preview
    // without mutating localStorage until Save.
    return resolveBotAvatarSpec(draft.id, draft.display_name || draft.name, {
      shape: avatarShape,
      seed: avatarSeed,
    });
  }, [draft, avatarShape, avatarSeed]);

  const isModalOpen = Boolean(profile && draft && resolvedAvatar);

  const handleRequestClose = useCallback(() => {
    if (saving) return;
    onClose();
  }, [saving, onClose]);

  useFocusTrap(dialogRef, isModalOpen, {
    onClose: handleRequestClose,
    returnFocusTo,
  });

  useEffect(() => {
    if (!isModalOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isModalOpen]);

  const profileBindings = useMemo(
    () =>
      draft?.id ? hermesStatus.bindings.filter((b) => b.callega_profile_id === draft.id) : [],
    [hermesStatus.bindings, draft?.id],
  );
  const activeBinding = useMemo(
    () => profileBindings.find((b) => b.status !== 'revoked') ?? null,
    [profileBindings],
  );
  const activeBindingVisual = useMemo(
    () => (activeBinding ? hermesBindingStatusVisual(activeBinding.status) : null),
    [activeBinding],
  );
  const discoveryInfo = useMemo(
    () => hermesDiscoveryLabel(hermesStatus.discovery.status),
    [hermesStatus.discovery.status],
  );

  if (!profile || !draft || !resolvedAvatar) return null;

  const avatarStorageKey = draft.id || draft.name;
  const cameraAvatarEnabled = draft.virtual_camera_avatar ?? true;
  const avatarHasUnsavedDiff =
    avatarShape !== savedAvatarSnapshot.shape || avatarSeed !== savedAvatarSnapshot.seed;

  const updateDraft = (updater: (prev: BotProfileDraft) => BotProfileDraft) => {
    setIsDirty(true);
    setDraft((prev) => (prev ? updater(prev) : prev));
  };

  const stageAvatarDraft = (nextShape?: BotAvatarShape, nextSeed?: string) => {
    setIsDirty(true);
    setAvatarShape(nextShape);
    setAvatarSeed(nextSeed);
  };

  const handleRerollAvatar = () => {
    stageAvatarDraft(avatarShape, generateRandomAvatarSeed());
  };

  const handleResetAvatar = () => {
    stageAvatarDraft(undefined, undefined);
  };

  const handleToggleScope = (scopeId: HermesScope) => {
    setSelectedScopes((prev) =>
      prev.includes(scopeId) ? prev.filter((id) => id !== scopeId) : [...prev, scopeId],
    );
  };

  const handleRefreshHermes = async () => {
    if (refreshingHermes) return;
    setRefreshingHermes(true);
    setHermesNotice(null);
    try {
      await onRefreshHermesStatus();
    } catch (err) {
      setHermesNotice({
        kind: 'err',
        text:
          err instanceof Error
            ? err.message
            : 'Не удалось обновить статус подключения Hermes.',
      });
    } finally {
      setRefreshingHermes(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setFeedback(null);

    const trimmedDisplayName = draft.display_name.trim();
    if (!trimmedDisplayName) {
      setNameInvalid(true);
      setFeedback({ kind: 'err', text: 'Укажите имя бота для отображения на встрече.' });
      return;
    }
    setNameInvalid(false);

    const trimmedSlug = draft.name.trim();
    if (!trimmedSlug) {
      setSlugInvalid(true);
      setAdvancedOpen(true);
      setFeedback({
        kind: 'err',
        text: 'Укажите системное имя бота (например, protokolist).',
      });
      return;
    }
    setSlugInvalid(false);

    const voiceErrors = validateVoiceConfig(draft.voice_config);
    if (voiceErrors.length > 0) {
      setFeedback({ kind: 'err', text: voiceErrors[0].message });
      return;
    }

    const normalizedTtsVoice = (draft.tts_voice ?? '').trim() || 'ru_m5';
    const payload: BotProfileDraft = {
      ...draft,
      display_name: trimmedDisplayName,
      name: trimmedSlug,
      tts_voice: normalizedTtsVoice,
      virtual_camera_avatar: draft.virtual_camera_avatar ?? true,
    };

    setSaving(true);
    try {
      await onSaveProfile(payload, false, payload.profile_revision);
      if (avatarStorageKey) {
        setBotAvatarOverride(
          avatarStorageKey,
          avatarShape || avatarSeed ? { shape: avatarShape, seed: avatarSeed } : null,
        );
      }
      setSavedAvatarSnapshot({ shape: avatarShape, seed: avatarSeed });
      setIsDirty(false);
      const okText = isOfflineDemo ? 'Сохранено локально.' : 'Настройки бота сохранены.';
      setFeedback({ kind: 'ok', text: okText });
      onSavedToast?.(okText);
    } catch (err) {
      let errText = 'Не удалось сохранить настройки бота';
      if (err instanceof CallegaApiError) {
        const fieldErr = err.fieldErrors?.[0];
        errText = fieldErr
          ? formatConflictError(fieldErr.code, fieldErr.message)
          : formatConflictError(err.code, err.message);
      } else if (err instanceof Error) {
        errText = err.message;
      }
      setFeedback({ kind: 'err', text: errText });
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!draft.id || saving) return;
    setSaving(true);
    try {
      await onDeleteProfile(draft.id);
      setBotAvatarOverride(draft.id, null);
      onClose();
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Не удалось удалить бота',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleConnectHermes = async () => {
    if (!draft.id || hermesBusy) return;
    if (selectedScopes.length === 0) {
      setHermesNotice({
        kind: 'err',
        text: 'Отметьте хотя бы одно разрешение для подключения Hermes.',
      });
      return;
    }
    setHermesBusy(true);
    setHermesNotice(null);
    try {
      const targets = hermesStatus.discovery.targets;
      const target = targets[Math.min(selectedTargetIdx, Math.max(0, targets.length - 1))];
      const binding = await onCreateHermesBinding({
        callega_profile_id: draft.id,
        target,
        requested_scopes: selectedScopes,
        pending_only: false,
      });
      const vis = hermesBindingStatusVisual(binding.status);
      setHermesNotice({
        kind: 'ok',
        text: `${vis.label} (${binding.server_name}).`,
      });
    } catch (err) {
      setHermesNotice({
        kind: 'err',
        text:
          err instanceof CallegaApiError
            ? formatConflictError(err.code, err.message)
            : err instanceof Error
              ? err.message
              : 'Не удалось подключить Hermes',
      });
    } finally {
      setHermesBusy(false);
    }
  };

  const handleRevokeHermes = async (bindingId: string) => {
    if (hermesBusy) return;
    setConfirmRevokeHermesId(null);
    setHermesBusy(true);
    setHermesNotice(null);
    try {
      await onRevokeHermesBinding(bindingId);
      await onRefreshHermesStatus().catch(() => {});
      setHermesNotice({ kind: 'ok', text: 'Подключение Hermes отключено.' });
    } catch (err) {
      setHermesNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Не удалось отключить Hermes',
      });
    } finally {
      setHermesBusy(false);
    }
  };

  const handleModeChange = (mode: BotMode) => {
    updateDraft((prev) => ({
      ...prev,
      mode,
      llm_endpoint:
        mode === 'callega_built_in' ? prev.llm_endpoint || 'http://127.0.0.1:8000/v1' : null,
    }));
  };

  const currentVoice = (draft.tts_voice ?? '').trim() || 'ru_m5';
  const selectVoiceValue =
    customTtsMode || !isKnownPresetVoice(currentVoice) ? '__custom__' : currentVoice;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      style={{ backgroundColor: 'var(--backdrop-color)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleRequestClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="bot-settings-modal-title"
        tabIndex={-1}
        className="flex h-[100dvh] max-h-[100dvh] w-full max-w-[540px] flex-col overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-panel)',
          boxShadow: '-1px 0 0 var(--border-subtle), var(--shadow-drawer)',
        }}
      >
        {/* Header */}
        <div
          className="flex shrink-0 items-center justify-between gap-3 px-4 py-3.5 sm:px-5 sm:py-4"
          style={{ boxShadow: '0 1px 0 var(--border-subtle)' }}
        >
          <div className="flex min-w-0 items-center gap-3">
            <BotAvatar
              botId={draft.id}
              name={draft.display_name || draft.name}
              shape={resolvedAvatar.shape}
              seed={resolvedAvatar.seedUsed}
              size={38}
              framed
              phase="listening"
            />
            <div className="min-w-0">
              <h2
                id="bot-settings-modal-title"
                className="truncate text-[15px] font-semibold"
                style={{ letterSpacing: '-0.015em' }}
              >
                {draft.display_name || draft.name}
              </h2>
              <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                Настройки помощника ·{' '}
                {draft.mode === 'hermes_connected' ? 'Hermes MCP' : 'Встроенный'}
                {avatarHasUnsavedDiff ? ' · образ изменён' : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={handleRequestClose}
            className="icon-btn h-9 w-9"
            aria-label="Закрыть настройки бота"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSave} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 sm:p-5">
            {/* Visual Avatar Archetype Picker + Camera Ring Toggle */}
            <section
              className="flex shrink-0 flex-col gap-3 rounded-[12px] p-3.5"
              style={{
                backgroundColor: 'var(--bg-surface)',
                boxShadow: 'var(--ring-subtle), var(--inset-top)',
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[13px] font-medium">Образ бота</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={handleRerollAvatar}
                    className="btn-secondary inline-flex h-9 items-center gap-1.5 px-3 text-xs"
                    title="Сгенерировать новый геометрический узор"
                  >
                    <Shuffle className="h-3.5 w-3.5" />
                    Вариант
                  </button>
                  {(avatarShape || avatarSeed) && (
                    <button
                      type="button"
                      onClick={handleResetAvatar}
                      className="icon-btn h-9 w-9"
                      title="Сбросить к форме по умолчанию"
                      aria-label="Сбросить образ"
                    >
                      <RotateCcw className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
                {BOT_AVATAR_SHAPES.map((item) => {
                  const active = resolvedAvatar.shape === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => stageAvatarDraft(item.id, avatarSeed)}
                      className="flex flex-col items-center gap-1.5 rounded-[10px] border px-2 py-2.5 text-center transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--bg-active)' : 'var(--bg-input)',
                        borderColor: active ? 'var(--border-accent)' : 'var(--border-subtle)',
                      }}
                      title={item.hint}
                    >
                      <BotAvatar
                        botId={draft.id}
                        name={draft.display_name || draft.name}
                        shape={item.id}
                        seed={resolvedAvatar.seedUsed}
                        size={28}
                        phase={active ? 'listening' : 'idle'}
                      />
                      <span
                        className="text-[12px] font-medium"
                        style={{ color: active ? 'var(--text-primary)' : 'var(--text-muted)' }}
                      >
                        {item.shortLabel}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Virtual Camera Avatar Switch */}
              <div
                className="flex items-center justify-between gap-3 rounded-[10px] border px-3 py-2.5"
                style={{
                  backgroundColor: 'var(--bg-input)',
                  borderColor: 'var(--border-subtle)',
                }}
              >
                <div className="min-w-0">
                  <div
                    id={`${uid}-camera-avatar-label`}
                    className="flex items-center gap-1.5 text-[13px] font-medium"
                  >
                    <Video className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>Анимированный аватар в камере</span>
                  </div>
                  <p
                    className="mt-0.5 text-[12px] leading-snug"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Показывать анимированное кольцо Callega в окне камеры Google Meet и Телемоста
                    (слушает / думает / говорит)
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-labelledby={`${uid}-camera-avatar-label`}
                  aria-checked={cameraAvatarEnabled}
                  data-checked={cameraAvatarEnabled ? 'true' : 'false'}
                  onClick={() =>
                    updateDraft((prev) => ({
                      ...prev,
                      virtual_camera_avatar: !(prev.virtual_camera_avatar ?? true),
                    }))
                  }
                  className="v2-toggle"
                />
              </div>
            </section>

            {/* Identity & Mode */}
            <div className="grid shrink-0 grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className="text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
                  Имя на встрече
                </span>
                <input
                  type="text"
                  value={draft.display_name}
                  aria-invalid={nameInvalid}
                  onChange={(e) => {
                    const val = e.target.value;
                    updateDraft((prev) => ({ ...prev, display_name: val }));
                    if (nameInvalid && val.trim()) setNameInvalid(false);
                  }}
                  placeholder="Протоколист"
                  className="input-field h-9 px-3 text-[13px]"
                  style={
                    nameInvalid
                      ? {
                          borderColor: 'var(--status-danger-border)',
                          boxShadow: '0 0 0 1px var(--status-danger-border)',
                        }
                      : undefined
                  }
                />
              </label>

              <div className="flex flex-col gap-1">
                <span className="text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
                  Режим работы
                </span>
                <div className="v2-seg h-9 w-full">
                  <button
                    type="button"
                    className="flex-1"
                    data-active={draft.mode === 'callega_built_in' ? 'true' : 'false'}
                    onClick={() => handleModeChange('callega_built_in')}
                  >
                    Встроенный
                  </button>
                  <button
                    type="button"
                    className="flex-1"
                    data-active={draft.mode === 'hermes_connected' ? 'true' : 'false'}
                    onClick={() => handleModeChange('hermes_connected')}
                  >
                    Hermes MCP
                  </button>
                </div>
              </div>
            </div>

            {/* Instructions / Persona */}
            <label className="flex shrink-0 flex-col gap-1">
              <span className="text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
                Роль и инструкции
              </span>
              <textarea
                rows={4}
                value={draft.instructions}
                onChange={(e) => updateDraft((prev) => ({ ...prev, instructions: e.target.value }))}
                placeholder="Опишите роль бота, тон ответов и на что обращать внимание на созвоне…"
                className="input-field resize-y px-3 py-2 text-[13px] leading-relaxed"
              />
            </label>

            {/* Hermes MCP Binding (for Hermes bots) */}
            {draft.mode === 'hermes_connected' && (
              <section
                className="flex shrink-0 flex-col gap-3 rounded-[12px] p-3.5"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  boxShadow: 'var(--ring-subtle), var(--inset-top)',
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className="v2-dot"
                      style={{
                        backgroundColor: activeBindingVisual
                          ? activeBindingVisual.dot
                          : discoveryInfo.ok
                            ? 'var(--status-live-dot)'
                            : 'var(--text-muted)',
                      }}
                    />
                    <span className="truncate text-[13px] font-medium">
                      Подключение к Hermes Agent
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={refreshingHermes || hermesBusy}
                    onClick={() => void handleRefreshHermes()}
                    className="icon-btn h-9 w-9"
                    title="Обновить статус Hermes"
                    aria-label="Обновить статус Hermes"
                  >
                    <RefreshCw
                      className={`h-4 w-4 ${refreshingHermes ? 'animate-spin' : ''}`}
                    />
                  </button>
                </div>

                <div className="flex flex-col gap-0.5">
                  <p className="text-[12.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    {discoveryInfo.label}
                    {hermesStatus.discovery.cli_version
                      ? ` · версия ${hermesStatus.discovery.cli_version}`
                      : ''}
                  </p>
                  <p className="text-[12px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                    {discoveryInfo.hint}
                  </p>
                </div>

                {activeBinding && activeBindingVisual ? (
                  <div
                    className="flex flex-col gap-2.5 rounded-[10px] border p-3 text-xs"
                    style={{
                      backgroundColor: 'var(--bg-input)',
                      borderColor: 'var(--border-subtle)',
                    }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-mono-tabular truncate text-[12.5px] font-semibold">
                          {activeBinding.server_name}
                        </div>
                        <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                          Профиль: {activeBinding.target.label}
                        </div>
                      </div>
                      <span
                        className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-medium"
                        style={{
                          backgroundColor: activeBindingVisual.bg,
                          borderColor: activeBindingVisual.border,
                          color: activeBindingVisual.text,
                        }}
                      >
                        <span
                          className="v2-dot"
                          style={{ backgroundColor: activeBindingVisual.dot }}
                        />
                        {activeBindingVisual.label}
                      </span>
                    </div>

                    {activeBinding.scopes.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                          Выданные права:
                        </span>
                        {activeBinding.scopes.map((scopeId) => {
                          const meta = HERMES_SCOPE_CATALOG.find((s) => s.id === scopeId);
                          return (
                            <span
                              key={scopeId}
                              className="rounded-full border px-2 py-0.5 text-[12px]"
                              style={{
                                backgroundColor: 'var(--bg-surface)',
                                borderColor: 'var(--border-subtle)',
                                color: 'var(--text-secondary)',
                              }}
                            >
                              {meta ? meta.title : scopeId}
                            </span>
                          );
                        })}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
                      {confirmRevokeHermesId === activeBinding.id ? (
                        <>
                          <span
                            className="mr-auto text-[12px] font-medium"
                            style={{ color: 'var(--status-danger-text)' }}
                          >
                            Отозвать доступ Hermes?
                          </span>
                          <button
                            type="button"
                            disabled={hermesBusy}
                            onClick={() => setConfirmRevokeHermesId(null)}
                            className="btn-secondary h-9 px-3 text-xs"
                          >
                            Отмена
                          </button>
                          <button
                            type="button"
                            disabled={hermesBusy}
                            onClick={() => void handleRevokeHermes(activeBinding.id)}
                            className="btn-danger h-9 px-3 text-xs"
                          >
                            {hermesBusy ? 'Отключаем…' : 'Подтвердить отключение'}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={hermesBusy}
                          onClick={() => setConfirmRevokeHermesId(activeBinding.id)}
                          className="btn-danger inline-flex h-9 items-center gap-1.5 px-3 text-xs"
                        >
                          <Unlink className="h-3.5 w-3.5" />
                          Отключить Hermes
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col gap-3">
                    {hermesStatus.discovery.targets.length > 1 && (
                      <label className="flex flex-col gap-1 text-[12.5px]">
                        <span style={{ color: 'var(--text-secondary)' }}>
                          Профиль назначения Hermes
                        </span>
                        <select
                          disabled={hermesBusy}
                          value={selectedTargetIdx}
                          onChange={(e) => setSelectedTargetIdx(Number(e.target.value) || 0)}
                          className="input-field h-9 px-3 text-xs"
                        >
                          {hermesStatus.discovery.targets.map((target, idx) => (
                            <option
                              key={`${target.install_id}:${target.hermes_profile_id}`}
                              value={idx}
                              style={OPTION_STYLE}
                            >
                              {target.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}

                    {/* Права доступа Hermes (HERMES_SCOPE_CATALOG) */}
                    <div className="flex flex-col gap-1.5">
                      <span
                        className="text-[12.5px] font-medium"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        Разрешения для внешнего агента
                      </span>
                      <div className="flex flex-col gap-1.5">
                        {HERMES_SCOPE_CATALOG.map((scope) => {
                          const checked = selectedScopes.includes(scope.id);
                          return (
                            <label
                              key={scope.id}
                              className="flex cursor-pointer items-start gap-2.5 rounded-[10px] border px-3 py-2.5 transition-colors"
                              style={{
                                backgroundColor: checked ? 'var(--bg-active)' : 'var(--bg-input)',
                                borderColor: checked
                                  ? 'var(--border-accent)'
                                  : 'var(--border-subtle)',
                              }}
                            >
                              <input
                                type="checkbox"
                                disabled={hermesBusy}
                                checked={checked}
                                onChange={() => handleToggleScope(scope.id)}
                                className="mt-0.5 h-4 w-4 shrink-0 accent-current"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-medium">
                                  <span>{scope.title}</span>
                                  {scope.sensitive && (
                                    <span
                                      className="rounded-full border px-2 py-0.5 text-[11.5px]"
                                      style={{
                                        borderColor: 'var(--border-strong)',
                                        color: 'var(--text-muted)',
                                      }}
                                    >
                                      По выбору
                                    </span>
                                  )}
                                </div>
                                <p
                                  className="mt-0.5 text-[12px] leading-snug"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  {scope.desc}
                                </p>
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    </div>

                    {/* Дисклеймер доверия */}
                    <div
                      className="flex items-start gap-2 rounded-[10px] border px-3 py-2.5 text-[12px] leading-snug"
                      style={{
                        backgroundColor: 'var(--bg-input)',
                        borderColor: 'var(--border-subtle)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>
                        Внешний агент Hermes получит доступ только к встречам этого профиля и
                        строго в рамках отмеченных выше разрешений. Вы можете отозвать доступ в
                        любой момент.
                      </span>
                    </div>

                    <button
                      type="button"
                      disabled={
                        hermesBusy ||
                        hermesStatus.discovery.status !== 'ready' ||
                        selectedScopes.length === 0
                      }
                      onClick={() => void handleConnectHermes()}
                      className="btn-secondary inline-flex h-9 items-center justify-center gap-1.5 px-3.5 text-xs"
                    >
                      <Link2 className="h-3.5 w-3.5" />
                      {hermesBusy ? 'Подключаем…' : 'Подключить Hermes в 1 клик'}
                    </button>
                  </div>
                )}

                {hermesNotice && (
                  <div
                    role={hermesNotice.kind === 'err' ? 'alert' : 'status'}
                    className="rounded-[8px] border px-3 py-2 text-[12px]"
                    style={{
                      backgroundColor:
                        hermesNotice.kind === 'ok'
                          ? 'var(--status-live-bg)'
                          : 'var(--status-danger-bg)',
                      borderColor:
                        hermesNotice.kind === 'ok'
                          ? 'var(--status-live-border)'
                          : 'var(--status-danger-border)',
                      color:
                        hermesNotice.kind === 'ok'
                          ? 'var(--status-live-text)'
                          : 'var(--status-danger-text)',
                    }}
                  >
                    {hermesNotice.text}
                  </div>
                )}
              </section>
            )}

            {/* Voice Mode & Wake Phrases */}
            <section
              className="flex shrink-0 flex-col gap-2 rounded-[12px] p-3.5"
              style={{
                backgroundColor: 'var(--bg-surface)',
                boxShadow: 'var(--ring-subtle), var(--inset-top)',
              }}
            >
              <VoiceModeEditor
                value={draft.voice_config}
                onChange={(nextVoice) =>
                  updateDraft((prev) => ({
                    ...prev,
                    voice_config: nextVoice,
                    voice_enabled: nextVoice.output_enabled,
                    barge_in_enabled: nextVoice.barge_in.enabled,
                  }))
                }
                displayName={draft.display_name}
                presetsCatalog={voicePresets}
                compact
              />
            </section>

            {/* Voice Selection & Technical Parameters */}
            <div
              ref={advancedRef}
              className="shrink-0 overflow-hidden rounded-[12px]"
              style={{
                backgroundColor: 'var(--bg-surface)',
                boxShadow: 'var(--ring-subtle), var(--inset-top)',
              }}
            >
              <button
                type="button"
                onClick={() => {
                  setAdvancedOpen((prev) => {
                    const next = !prev;
                    if (next) {
                      window.setTimeout(() => {
                        advancedRef.current?.scrollIntoView({
                          behavior: 'smooth',
                          block: 'nearest',
                        });
                      }, 40);
                    }
                    return next;
                  });
                }}
                aria-expanded={advancedOpen}
                className="flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 border-0 bg-transparent px-3.5 py-2.5 text-left text-[12.5px] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                <span>Голос озвучки и системные параметры</span>
                {advancedOpen ? (
                  <ChevronDown className="h-4 w-4 shrink-0" />
                ) : (
                  <ChevronRight className="h-4 w-4 shrink-0" />
                )}
              </button>

              {advancedOpen && (
                <div
                  className="grid grid-cols-1 gap-3 border-t p-3.5 text-xs sm:grid-cols-2"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <label className="flex flex-col gap-1">
                    <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      Системное имя профиля
                    </span>
                    <input
                      type="text"
                      value={draft.name}
                      aria-invalid={slugInvalid}
                      onChange={(e) => {
                        const val = e.target.value;
                        updateDraft((prev) => ({ ...prev, name: val }));
                        if (slugInvalid && val.trim()) setSlugInvalid(false);
                      }}
                      placeholder="protokolist"
                      className="font-mono-tabular input-field h-9 px-3 text-xs"
                      style={
                        slugInvalid
                          ? {
                              borderColor: 'var(--status-danger-border)',
                              boxShadow: '0 0 0 1px var(--status-danger-border)',
                            }
                          : undefined
                      }
                    />
                  </label>

                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor={`${uid}-tts-voice-select`}
                      className="text-[12px]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      Голос озвучки
                    </label>
                    <select
                      id={`${uid}-tts-voice-select`}
                      value={selectVoiceValue}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val === '__custom__') {
                          setCustomTtsMode(true);
                        } else {
                          setCustomTtsMode(false);
                          updateDraft((prev) => ({ ...prev, tts_voice: val }));
                        }
                      }}
                      className="input-field h-9 px-3 text-xs"
                    >
                      {TTS_VOICE_PRESETS.map((voice) => (
                        <option key={voice.id} value={voice.id} style={OPTION_STYLE}>
                          {voice.label}
                        </option>
                      ))}
                      <option value="__custom__" style={OPTION_STYLE}>
                        Свой код голоса…
                      </option>
                    </select>
                    {selectVoiceValue === '__custom__' && (
                      <input
                        type="text"
                        value={draft.tts_voice ?? ''}
                        onChange={(e) =>
                          updateDraft((prev) => ({
                            ...prev,
                            tts_voice: e.target.value || null,
                          }))
                        }
                        placeholder="Например: ru_m5"
                        aria-label="Свой код голоса озвучки"
                        className="font-mono-tabular input-field mt-1 h-9 px-3 text-xs"
                      />
                    )}
                  </div>

                  {draft.mode === 'callega_built_in' && (
                    <label className="flex flex-col gap-1 sm:col-span-2">
                      <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                        Адрес языковой модели
                      </span>
                      <input
                        type="text"
                        value={draft.llm_endpoint ?? ''}
                        onChange={(e) =>
                          updateDraft((prev) => ({
                            ...prev,
                            llm_endpoint: e.target.value || null,
                          }))
                        }
                        placeholder="http://127.0.0.1:8000/v1"
                        className="font-mono-tabular input-field h-9 px-3 text-xs"
                      />
                    </label>
                  )}
                </div>
              )}
            </div>
          </div>

          {feedback && (
            <div
              role={feedback.kind === 'err' ? 'alert' : 'status'}
              className="mx-4 mb-2 shrink-0 rounded-[8px] px-3 py-2 text-xs sm:mx-5"
              style={{
                backgroundColor:
                  feedback.kind === 'ok' ? 'var(--status-live-bg)' : 'var(--status-danger-bg)',
                color:
                  feedback.kind === 'ok'
                    ? 'var(--status-live-text)'
                    : 'var(--status-danger-text)',
                boxShadow:
                  feedback.kind === 'ok'
                    ? '0 0 0 1px var(--status-live-border)'
                    : '0 0 0 1px var(--status-danger-border)',
              }}
            >
              {feedback.text}
            </div>
          )}

          {/* Responsive Footer (390px-safe, zero overflow) */}
          <div
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 py-3.5 sm:flex-nowrap sm:px-5"
            style={{ boxShadow: '0 -1px 0 var(--border-subtle)' }}
          >
            {confirmDelete ? (
              <div className="flex w-full flex-wrap items-center justify-between gap-2">
                <span
                  className="text-[12.5px] font-medium"
                  style={{ color: 'var(--status-danger-text)' }}
                >
                  Удалить бота «{draft.display_name || draft.name}»?
                </span>
                <div className="ml-auto flex items-center gap-2">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => setConfirmDelete(false)}
                    className="btn-secondary h-9 px-3 text-xs"
                  >
                    Отмена
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleDelete()}
                    className="btn-danger h-9 px-3.5 text-xs"
                  >
                    {saving ? 'Удаление…' : 'Удалить'}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="order-1 flex w-full items-center gap-2 sm:order-2 sm:w-auto">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={handleRequestClose}
                    className="btn-secondary h-9 flex-1 px-3.5 text-xs sm:flex-none"
                  >
                    Отмена
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="btn-primary inline-flex h-9 flex-1 items-center justify-center gap-1.5 px-4 text-xs sm:flex-none"
                  >
                    <Save className="h-3.5 w-3.5 shrink-0" />
                    <span>{saving ? 'Сохранение…' : 'Сохранить'}</span>
                  </button>
                </div>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setConfirmDelete(true)}
                  className="btn-ghost order-2 inline-flex h-9 w-full items-center justify-center gap-1.5 px-2.5 text-xs sm:order-1 sm:w-auto sm:justify-start"
                  style={{ color: 'var(--status-danger-text)' }}
                >
                  <Trash2 className="h-3.5 w-3.5 shrink-0" />
                  <span>Удалить бота</span>
                </button>
              </>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
