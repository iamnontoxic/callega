import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Link2,
  RefreshCw,
  RotateCcw,
  Save,
  Shuffle,
  Trash2,
  Unlink,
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
import {
  formatConflictError,
  hermesDiscoveryLabel,
  validateVoiceConfig,
} from '../utils/voicePresets';
import { BotAvatar } from './BotAvatar';
import { VoiceModeEditor } from './VoiceModeEditor';

interface BotSettingsModalProps {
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
}: BotSettingsModalProps) {
  const [draft, setDraft] = useState<BotProfile | null>(profile);
  const [avatarShape, setAvatarShape] = useState<BotAvatarShape | undefined>(undefined);
  const [avatarSeed, setAvatarSeed] = useState<string | undefined>(undefined);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmRevokeHermesId, setConfirmRevokeHermesId] = useState<string | null>(null);
  const [nameInvalid, setNameInvalid] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [hermesBusy, setHermesBusy] = useState(false);
  const [hermesNotice, setHermesNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [selectedScopes] = useState<HermesScope[]>(['read', 'join']);
  const onCloseRef = useRef(onClose);
  const prevProfileKeyRef = useRef<string | null>(null);
  const advancedRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const profileKey = profile ? `${profile.id}:${profile.profile_revision ?? 0}` : null;
  const isOpen = Boolean(profile);

  useEffect(() => {
    if (profileKey === prevProfileKeyRef.current) return;
    prevProfileKeyRef.current = profileKey;
    setDraft(profile);
    setFeedback(null);
    setHermesNotice(null);
    setConfirmDelete(false);
    setConfirmRevokeHermesId(null);
    setNameInvalid(false);
    setAdvancedOpen(false);
    if (profile) {
      const key = profile.id || profile.name;
      const existing = getBotAvatarOverride(key);
      setAvatarShape(existing?.shape);
      setAvatarSeed(existing?.seed);
    }
  }, [profileKey, profile]);

  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen]);

  const resolvedAvatar = useMemo(() => {
    if (!draft) return null;
    return resolveBotAvatarSpec(
      draft.id,
      draft.display_name || draft.name,
      avatarShape || avatarSeed ? { shape: avatarShape, seed: avatarSeed } : null,
    );
  }, [draft, avatarShape, avatarSeed]);

  const profileBindings = useMemo(
    () =>
      draft?.id ? hermesStatus.bindings.filter((b) => b.callega_profile_id === draft.id) : [],
    [hermesStatus.bindings, draft?.id],
  );
  const activeBinding = useMemo(
    () => profileBindings.find((b) => b.status !== 'revoked') ?? null,
    [profileBindings],
  );
  const discoveryInfo = useMemo(
    () => hermesDiscoveryLabel(hermesStatus.discovery.status),
    [hermesStatus.discovery.status],
  );

  if (!profile || !draft || !resolvedAvatar) return null;

  const avatarStorageKey = draft.id || draft.name;

  const applyAvatarOverride = (nextShape?: BotAvatarShape, nextSeed?: string) => {
    setAvatarShape(nextShape);
    setAvatarSeed(nextSeed);
    if (avatarStorageKey) {
      setBotAvatarOverride(
        avatarStorageKey,
        nextShape || nextSeed ? { shape: nextShape, seed: nextSeed } : null,
      );
    }
  };

  const handleRerollAvatar = () => {
    const nextSeed = generateRandomAvatarSeed();
    applyAvatarOverride(avatarShape, nextSeed);
  };

  const handleResetAvatar = () => {
    applyAvatarOverride(undefined, undefined);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    if (!draft.display_name.trim()) {
      setNameInvalid(true);
      setFeedback({ kind: 'err', text: 'Укажите отображаемое имя бота.' });
      return;
    }
    setNameInvalid(false);
    const voiceErrors = validateVoiceConfig(draft.voice_config);
    if (voiceErrors.length > 0) {
      setFeedback({ kind: 'err', text: voiceErrors[0].message });
      return;
    }
    setSaving(true);
    try {
      await onSaveProfile(draft, false, draft.profile_revision);
      if (avatarStorageKey) {
        setBotAvatarOverride(
          avatarStorageKey,
          avatarShape || avatarSeed ? { shape: avatarShape, seed: avatarSeed } : null,
        );
      }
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
    if (!draft.id) return;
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
    if (!draft.id) return;
    setHermesBusy(true);
    setHermesNotice(null);
    try {
      const target = hermesStatus.discovery.targets[0];
      const binding = await onCreateHermesBinding({
        callega_profile_id: draft.id,
        target,
        requested_scopes: selectedScopes,
        pending_only: false,
      });
      setHermesNotice({
        kind: 'ok',
        text:
          binding.status === 'connected'
            ? `Подключено к Hermes (${binding.server_name}).`
            : `Настроено (${binding.server_name}).`,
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
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            mode,
            llm_endpoint:
              mode === 'callega_built_in' ? prev.llm_endpoint || 'http://127.0.0.1:8000/v1' : null,
          }
        : prev,
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      style={{ backgroundColor: 'var(--backdrop-color)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="bot-settings-modal-title"
        className="flex h-full w-full max-w-[540px] flex-col"
        style={{
          backgroundColor: 'var(--bg-panel)',
          boxShadow: '-1px 0 0 var(--border-subtle), var(--shadow-drawer)',
        }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between gap-3 px-5 py-4"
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
                className="truncate text-[14.5px] font-semibold"
                style={{ letterSpacing: '-0.015em' }}
              >
                {draft.display_name || draft.name}
              </h2>
              <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                Настройки агента · {draft.mode === 'hermes_connected' ? 'Hermes MCP' : 'Встроенный'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="icon-btn h-8 w-8"
            aria-label="Закрыть настройки бота"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSave} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
            {/* Visual Avatar Archetype Picker */}
            <section
              className="flex shrink-0 flex-col gap-3 rounded-[12px] p-3.5"
              style={{
                backgroundColor: 'var(--bg-surface)',
                boxShadow: 'var(--ring-subtle), var(--inset-top)',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-medium">Образ бота</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={handleRerollAvatar}
                    className="btn-secondary inline-flex h-7 items-center gap-1.5 px-2.5 text-[11.5px]"
                    title="Перегенерировать геометрию"
                  >
                    <Shuffle className="h-3 w-3" />
                    Вариант
                  </button>
                  {(avatarShape || avatarSeed) && (
                    <button
                      type="button"
                      onClick={handleResetAvatar}
                      className="icon-btn h-7 w-7"
                      title="Сбросить к форме по умолчанию"
                      aria-label="Сбросить образ"
                    >
                      <RotateCcw className="h-3 w-3" />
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
                      onClick={() => applyAvatarOverride(item.id, avatarSeed)}
                      className="flex flex-col items-center gap-1.5 rounded-[10px] px-2 py-2.5 text-center transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--bg-elevated)' : 'var(--bg-input)',
                        boxShadow: active ? 'var(--ring-strong)' : 'var(--ring-subtle)',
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
                        className="text-[10.5px] font-medium"
                        style={{ color: active ? 'var(--text-primary)' : 'var(--text-muted)' }}
                      >
                        {item.shortLabel}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Identity & Mode */}
            <div className="grid shrink-0 grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  Имя на встрече
                </span>
                <input
                  type="text"
                  value={draft.display_name}
                  aria-invalid={nameInvalid}
                  onChange={(e) => {
                    const val = e.target.value;
                    setDraft((prev) => (prev ? { ...prev, display_name: val } : prev));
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
                <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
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
              <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                Роль и инструкции
              </span>
              <textarea
                rows={4}
                value={draft.instructions}
                onChange={(e) =>
                  setDraft((prev) => (prev ? { ...prev, instructions: e.target.value } : prev))
                }
                placeholder="Опишите роль бота, тон ответов и на что обращать внимание на созвоне…"
                className="input-field resize-y px-3 py-2 text-[12.5px] leading-relaxed"
              />
            </label>

            {/* Hermes MCP Binding (for Hermes bots) */}
            {draft.mode === 'hermes_connected' && (
              <section
                className="flex shrink-0 flex-col gap-2.5 rounded-[12px] p-3.5"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  boxShadow: 'var(--ring-subtle), var(--inset-top)',
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className="v2-dot"
                      style={{
                        backgroundColor: activeBinding
                          ? activeBinding.status === 'connected'
                            ? 'var(--status-live-dot)'
                            : 'var(--status-warn-dot)'
                          : 'var(--text-muted)',
                      }}
                    />
                    <span className="text-[12.5px] font-medium">Привязка Hermes MCP</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void onRefreshHermesStatus()}
                    className="icon-btn h-7 w-7"
                    title="Обновить статус Hermes"
                    aria-label="Обновить статус Hermes"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </button>
                </div>

                <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                  {discoveryInfo.label}
                  {hermesStatus.discovery.cli_version
                    ? ` · CLI ${hermesStatus.discovery.cli_version}`
                    : ''}
                </p>

                {activeBinding ? (
                  <div
                    className="flex items-center justify-between gap-2 rounded-[8px] px-3 py-2 text-xs"
                    style={{ backgroundColor: 'var(--bg-input)', boxShadow: 'var(--ring-subtle)' }}
                  >
                    <div className="min-w-0">
                      <div className="font-mono-tabular truncate font-medium">
                        {activeBinding.server_name}
                      </div>
                      <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        {activeBinding.target.label} · {activeBinding.status}
                      </div>
                    </div>
                    {confirmRevokeHermesId === activeBinding.id ? (
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          disabled={hermesBusy}
                          onClick={() => void handleRevokeHermes(activeBinding.id)}
                          className="btn-danger h-7 px-2 text-[11px]"
                        >
                          {hermesBusy ? 'Отключаем…' : 'Отключить?'}
                        </button>
                        <button
                          type="button"
                          disabled={hermesBusy}
                          onClick={() => setConfirmRevokeHermesId(null)}
                          className="btn-ghost h-7 px-2 text-[11px]"
                        >
                          Отмена
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={hermesBusy}
                        onClick={() => setConfirmRevokeHermesId(activeBinding.id)}
                        className="btn-danger inline-flex h-7 shrink-0 items-center gap-1 px-2.5 text-[11px]"
                      >
                        <Unlink className="h-3 w-3" />
                        Отключить
                      </button>
                    )}
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={hermesBusy || hermesStatus.discovery.status !== 'ready'}
                    onClick={() => void handleConnectHermes()}
                    className="btn-secondary inline-flex h-8 items-center justify-center gap-1.5 px-3 text-xs"
                  >
                    <Link2 className="h-3.5 w-3.5" />
                    {hermesBusy ? 'Подключаем…' : 'Подключить Hermes в 1 клик'}
                  </button>
                )}

                {hermesNotice && (
                  <div
                    className="rounded-[7px] px-2.5 py-1.5 text-[11.5px]"
                    style={{
                      backgroundColor:
                        hermesNotice.kind === 'ok'
                          ? 'var(--status-live-bg)'
                          : 'var(--status-danger-bg)',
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
                  setDraft((prev) =>
                    prev
                      ? {
                          ...prev,
                          voice_config: nextVoice,
                          voice_enabled: nextVoice.output_enabled,
                          barge_in_enabled: nextVoice.barge_in.enabled,
                        }
                      : prev,
                  )
                }
                displayName={draft.display_name}
                presetsCatalog={voicePresets}
                compact
              />
            </section>

            {/* Advanced Technical Settings */}
            <div
              ref={advancedRef}
              className="shrink-0 overflow-hidden rounded-[10px]"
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
                        advancedRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                      }, 40);
                    }
                    return next;
                  });
                }}
                aria-expanded={advancedOpen}
                className="flex w-full cursor-pointer items-center justify-between gap-2 border-0 bg-transparent px-3.5 py-2.5 text-left text-[12px]"
                style={{ color: 'var(--text-secondary)' }}
              >
                <span>Технические параметры (ID, голос TTS, LLM Endpoint)</span>
                {advancedOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                )}
              </button>

              {advancedOpen && (
                <div
                  className="grid grid-cols-1 gap-3 border-t p-3.5 text-xs sm:grid-cols-2"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <label className="flex flex-col gap-1">
                    <span style={{ color: 'var(--text-muted)' }}>Системное имя</span>
                    <input
                      type="text"
                      value={draft.name}
                      onChange={(e) =>
                        setDraft((prev) => (prev ? { ...prev, name: e.target.value } : prev))
                      }
                      className="font-mono-tabular input-field h-8 px-2.5 text-xs"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span style={{ color: 'var(--text-muted)' }}>Голос TTS</span>
                    <input
                      type="text"
                      value={draft.tts_voice ?? ''}
                      onChange={(e) =>
                        setDraft((prev) =>
                          prev ? { ...prev, tts_voice: e.target.value || null } : prev,
                        )
                      }
                      placeholder="ru_m5"
                      className="font-mono-tabular input-field h-8 px-2.5 text-xs"
                    />
                  </label>
                  {draft.mode === 'callega_built_in' && (
                    <label className="flex flex-col gap-1 sm:col-span-2">
                      <span style={{ color: 'var(--text-muted)' }}>LLM Endpoint</span>
                      <input
                        type="text"
                        value={draft.llm_endpoint ?? ''}
                        onChange={(e) =>
                          setDraft((prev) =>
                            prev ? { ...prev, llm_endpoint: e.target.value || null } : prev,
                          )
                        }
                        placeholder="http://127.0.0.1:8000/v1"
                        className="font-mono-tabular input-field h-8 px-2.5 text-xs"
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
              className="mx-5 mb-2 shrink-0 rounded-[8px] px-3 py-2 text-xs"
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

          {/* Footer */}
          <div
            className="flex shrink-0 items-center justify-between gap-2 px-5 py-3.5"
            style={{ boxShadow: '0 -1px 0 var(--border-subtle)' }}
          >
            {confirmDelete ? (
              <div className="flex items-center gap-2">
                <span className="text-xs" style={{ color: 'var(--status-danger-text)' }}>
                  Удалить бота?
                </span>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleDelete()}
                  className="btn-danger h-8 px-2.5 text-xs"
                >
                  Удалить
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="btn-ghost h-8 px-2 text-xs"
                >
                  Отмена
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={saving}
                onClick={() => setConfirmDelete(true)}
                className="btn-ghost inline-flex h-8 items-center gap-1.5 px-2.5 text-xs"
                style={{ color: 'var(--status-danger-text)' }}
              >
                <Trash2 className="h-3.5 w-3.5" />
                Удалить
              </button>
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="btn-secondary h-8 px-3 text-xs"
              >
                Закрыть
              </button>
              <button
                type="submit"
                disabled={saving}
                className="btn-primary inline-flex h-8 items-center gap-1.5 px-3.5 text-xs"
              >
                <Save className="h-3.5 w-3.5" />
                {saving ? 'Сохранение…' : 'Сохранить'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
