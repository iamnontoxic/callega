import { ClipboardCopy, Loader2, Share2, Square, Trash2, X } from 'lucide-react';
import type { DictationSnapshot } from '../api/types';
import { formatDictationElapsed } from '../utils/dictationHotkeys';
import {
  canNativeShare,
  formatDictationAiPrompt,
  openInChatGPT,
  openInClaude,
  shareNativeText,
} from '../utils/exportShare';

export interface DictationWidgetProps {
  snapshot: DictationSnapshot;
  lastWebText?: string | null;
  detailViewOpen?: boolean;
  onStop: () => void;
  onCancel: () => void;
  onRetryCopy: () => void;
  onDiscardPending: () => void;
  onOpenSettings: () => void;
  onOpenSpeechSettings?: () => void;
  onOpenMicSettings: () => void;
  onDismissError: () => void;
  onDismissWebResult?: () => void;
}

function resolveErrorFallbackMessage(errorCode?: string | null): string {
  switch (errorCode) {
    case 'empty_speech':
    case 'silence':
    case 'empty_result':
      return 'Не расслышал — попробуйте сказать чуть громче';
    case 'mic_denied':
    case 'mic_permission':
      return 'Нет доступа к микрофону';
    case 'hotkey_conflict':
      return 'Горячая клавиша занята другим приложением';
    case 'stt_unavailable':
      return 'Распознавание речи не запущено';
    case 'stt_timeout':
      return 'Превышено время ожидания STT';
    case 'stt_invalid':
      return 'Ошибка настройки распознавания речи';
    default:
      return 'Ошибка диктовки';
  }
}

/**
 * Плавающая пилюля быстрой диктовки в стиле v2 (Handy-inspired).
 * В браузере/PWA после копирования предлагает Поделиться / ChatGPT / Claude.
 */
export function DictationWidget({
  snapshot,
  lastWebText,
  detailViewOpen = false,
  onStop,
  onCancel,
  onRetryCopy,
  onDiscardPending,
  onOpenSettings,
  onOpenSpeechSettings,
  onOpenMicSettings,
  onDismissError,
  onDismissWebResult,
}: DictationWidgetProps) {
  const { state, elapsedMs, level, errorCode, errorMessage, canRetryCopy, warningSecondsLeft } =
    snapshot;

  const hasWebActions = Boolean(lastWebText && lastWebText.trim());
  if ((state === 'disabled' || state === 'idle') && !hasWebActions) {
    return null;
  }

  const isError = state === 'error';
  const isCopied =
    state === 'copied' || (hasWebActions && (state === 'idle' || state === 'disabled'));
  const isRecording = state === 'recording';
  const barLevel = Math.max(0.08, Math.min(1, level ?? 0));
  const nativeShare = canNativeShare();

  const isMicError = errorCode === 'mic_denied' || errorCode === 'mic_permission';
  const isSttError = Boolean(errorCode && errorCode.startsWith('stt_'));
  const handleOpenSpeech = onOpenSpeechSettings ?? onOpenSettings;

  const handleShareWeb = async () => {
    if (!lastWebText) return;
    await shareNativeText('Диктовка Callega', lastWebText);
  };

  const handleChatGptWeb = async () => {
    if (!lastWebText) return;
    await openInChatGPT(formatDictationAiPrompt(lastWebText));
  };

  const handleClaudeWeb = async () => {
    if (!lastWebText) return;
    await openInClaude(formatDictationAiPrompt(lastWebText));
  };

  const bottomPositionClass = detailViewOpen ? 'bottom-16 sm:bottom-20' : 'bottom-4';

  return (
    <aside
      role="status"
      aria-live="polite"
      aria-label="Статус быстрой диктовки"
      className={`fixed right-4 ${bottomPositionClass} z-[55] flex max-w-[calc(100vw-2rem)] flex-col gap-2 rounded-[14px] px-3.5 py-2 text-xs backdrop-blur-md transition-[bottom] duration-150`}
      style={{
        backgroundColor: 'var(--bg-elevated)',
        boxShadow: 'var(--ring-std), var(--shadow-card)',
        color: 'var(--text-primary)',
      }}
    >
      {state === 'starting' && (
        <div className="flex items-center gap-2">
          <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: 'var(--text-secondary)' }} />
          <span>Микрофон…</span>
          <button
            type="button"
            onClick={onCancel}
            title="Отмена"
            aria-label="Отмена"
            className="ml-1 inline-grid h-6 w-6 place-items-center rounded-full hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {isRecording && (
        <div className="flex items-center gap-2.5">
          <span
            className="v2-dot animate-pulse"
            style={{ backgroundColor: 'var(--status-danger-dot)' }}
            aria-hidden="true"
          />
          <span className="font-mono-tabular font-medium">
            {formatDictationElapsed(elapsedMs)}
          </span>
          <div
            className="h-1.5 w-16 overflow-hidden rounded-full"
            style={{ backgroundColor: 'var(--bg-input)' }}
            aria-hidden="true"
          >
            <div
              className="h-full rounded-full transition-[width] duration-75"
              style={{
                width: `${Math.round(barLevel * 100)}%`,
                backgroundColor: 'var(--accent)',
              }}
            />
          </div>
          {warningSecondsLeft !== null && warningSecondsLeft !== undefined && (
            <span
              className="font-mono-tabular text-[11px]"
              style={{ color: 'var(--status-warn-text)' }}
            >
              {warningSecondsLeft}с
            </span>
          )}
          <button
            type="button"
            onClick={onStop}
            title="Завершить запись"
            aria-label="Завершить запись"
            className="btn-primary inline-grid h-7 w-7 place-items-center rounded-full p-0"
          >
            <Square className="h-2.5 w-2.5 fill-current" />
          </button>
          <button
            type="button"
            onClick={onCancel}
            title="Отмена"
            aria-label="Отмена"
            className="inline-grid h-7 w-7 place-items-center rounded-full hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {(state === 'transcribing' || state === 'copying') && (
        <div className="flex items-center gap-2">
          <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: 'var(--text-secondary)' }} />
          <span>
            {state === 'transcribing'
              ? 'Распознаю…'
              : snapshot.autoPaste
                ? 'Вставляю…'
                : 'Копирую…'}
          </span>
          {state === 'transcribing' && (
            <button
              type="button"
              onClick={onCancel}
              title="Отмена"
              aria-label="Отмена"
              className="ml-1 inline-grid h-6 w-6 place-items-center rounded-full hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      {isCopied && (
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="v2-dot"
            style={{ backgroundColor: 'var(--status-live-dot)' }}
            aria-hidden="true"
          />
          <span className="font-medium">
            {snapshot.autoPaste ? 'Вставлено' : 'Скопировано'}
          </span>
          {hasWebActions && (
            <>
              <span style={{ color: 'var(--text-muted)' }}>·</span>
              {nativeShare && (
                <button
                  type="button"
                  onClick={() => void handleShareWeb()}
                  className="inline-flex min-h-7 items-center gap-1 rounded-[6px] px-2 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-secondary)' }}
                  title="Поделиться"
                >
                  <Share2 className="h-3 w-3" />
                  Поделиться
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleChatGptWeb()}
                className="min-h-7 rounded-[6px] px-2 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                ChatGPT
              </button>
              <button
                type="button"
                onClick={() => void handleClaudeWeb()}
                className="min-h-7 rounded-[6px] px-2 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                Claude
              </button>
              {onDismissWebResult && (
                <button
                  type="button"
                  onClick={onDismissWebResult}
                  title="Закрыть"
                  aria-label="Закрыть"
                  className="inline-grid h-6 w-6 place-items-center rounded-full hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </>
          )}
        </div>
      )}

      {state === 'cancelled' && (
        <div className="flex items-center gap-2" style={{ color: 'var(--text-secondary)' }}>
          <span>Отменено</span>
        </div>
      )}

      {isError && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span
                className="v2-dot"
                style={{ backgroundColor: 'var(--status-danger-dot)' }}
                aria-hidden="true"
              />
              <span>{errorMessage || resolveErrorFallbackMessage(errorCode)}</span>
            </div>
            <button
              type="button"
              onClick={canRetryCopy ? onDiscardPending : onDismissError}
              className="inline-grid h-6 w-6 place-items-center rounded-full hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
              aria-label="Закрыть"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {errorCode === 'hotkey_conflict' && (
              <button
                type="button"
                onClick={onOpenSettings}
                className="btn-secondary min-h-7 px-2.5 py-1 text-[11px]"
              >
                Сочетание
              </button>
            )}
            {isMicError && (
              <button
                type="button"
                onClick={onOpenMicSettings}
                className="btn-secondary min-h-7 px-2.5 py-1 text-[11px]"
              >
                Доступ к микрофону
              </button>
            )}
            {isSttError && (
              <button
                type="button"
                onClick={handleOpenSpeech}
                className="btn-secondary min-h-7 px-2.5 py-1 text-[11px]"
              >
                Настроить STT
              </button>
            )}
            {canRetryCopy && (
              <>
                <button
                  type="button"
                  onClick={onRetryCopy}
                  className="btn-primary inline-flex min-h-7 items-center gap-1 px-2.5 py-1 text-[11px]"
                >
                  <ClipboardCopy className="h-3 w-3" />
                  Копировать
                </button>
                <button
                  type="button"
                  onClick={onDiscardPending}
                  className="btn-secondary inline-flex min-h-7 items-center gap-1 px-2.5 py-1 text-[11px]"
                >
                  <Trash2 className="h-3 w-3" />
                  Удалить
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
