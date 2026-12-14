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

interface DictationWidgetProps {
  snapshot: DictationSnapshot;
  lastWebText?: string | null;
  onStop: () => void;
  onCancel: () => void;
  onRetryCopy: () => void;
  onDiscardPending: () => void;
  onOpenSettings: () => void;
  onOpenMicSettings: () => void;
  onDismissError: () => void;
  onDismissWebResult?: () => void;
}

/**
 * Плавающая пилюля быстрой диктовки в стиле v2 (Handy-inspired).
 * В браузере/PWA после копирования предлагает Поделиться / ChatGPT / Claude.
 */
export function DictationWidget({
  snapshot,
  lastWebText,
  onStop,
  onCancel,
  onRetryCopy,
  onDiscardPending,
  onOpenSettings,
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
  const isCopied = state === 'copied' || (hasWebActions && (state === 'idle' || state === 'disabled'));
  const isRecording = state === 'recording';
  const barLevel = Math.max(0.08, Math.min(1, level ?? 0));
  const nativeShare = canNativeShare();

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

  return (
    <aside
      role="status"
      aria-live="polite"
      aria-label="Статус быстрой диктовки"
      className="fixed right-4 bottom-4 z-40 flex max-w-[calc(100vw-2rem)] flex-col gap-2 rounded-[14px] px-3.5 py-2 text-xs backdrop-blur-md"
      style={{
        backgroundColor: 'var(--bg-elevated)',
        boxShadow: 'var(--ring-std), 0 12px 32px rgba(0, 0, 0, 0.5)',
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
            className="ml-1 inline-grid h-5 w-5 place-items-center rounded-full hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="h-3 w-3" />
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
            <span className="font-mono-tabular text-[11px]" style={{ color: 'var(--status-warn-text)' }}>
              {warningSecondsLeft}с
            </span>
          )}
          <button
            type="button"
            onClick={onStop}
            title="Завершить запись"
            aria-label="Завершить запись"
            className="btn-primary inline-grid h-6 w-6 place-items-center rounded-full"
          >
            <Square className="h-2.5 w-2.5 fill-current" />
          </button>
          <button
            type="button"
            onClick={onCancel}
            title="Отмена"
            aria-label="Отмена"
            className="inline-grid h-6 w-6 place-items-center rounded-full hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {(state === 'transcribing' || state === 'copying') && (
        <div className="flex items-center gap-2">
          <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: 'var(--text-secondary)' }} />
          <span>{state === 'transcribing' ? 'Распознаю…' : 'Копирую…'}</span>
          {state === 'transcribing' && (
            <button
              type="button"
              onClick={onCancel}
              title="Отмена"
              aria-label="Отмена"
              className="ml-1 inline-grid h-5 w-5 place-items-center rounded-full hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
            >
              <X className="h-3 w-3" />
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
                  className="inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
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
                className="rounded-[6px] px-1.5 py-0.5 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                ChatGPT
              </button>
              <button
                type="button"
                onClick={() => void handleClaudeWeb()}
                className="rounded-[6px] px-1.5 py-0.5 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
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
                  className="inline-grid h-5 w-5 place-items-center rounded-full hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <X className="h-3 w-3" />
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
              <span>
                {errorMessage ||
                  (errorCode === 'empty_speech'
                    ? 'Не расслышал'
                    : 'Ошибка диктовки')}
              </span>
            </div>
            <button
              type="button"
              onClick={canRetryCopy ? onDiscardPending : onDismissError}
              className="inline-grid h-5 w-5 place-items-center rounded-full hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
              aria-label="Закрыть"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {errorCode === 'hotkey_conflict' && (
              <button
                type="button"
                onClick={onOpenSettings}
                className="btn-secondary px-2 py-1 text-[11px]"
              >
                Сочетание
              </button>
            )}
            {errorCode === 'mic_denied' && (
              <button
                type="button"
                onClick={onOpenMicSettings}
                className="btn-secondary px-2 py-1 text-[11px]"
              >
                Доступ к микрофону
              </button>
            )}
            {(errorCode === 'stt_unavailable' ||
              errorCode === 'stt_timeout' ||
              errorCode === 'stt_invalid') && (
              <button
                type="button"
                onClick={onOpenSettings}
                className="btn-secondary px-2 py-1 text-[11px]"
              >
                Настроить STT
              </button>
            )}
            {canRetryCopy && (
              <>
                <button
                  type="button"
                  onClick={onRetryCopy}
                  className="btn-primary inline-flex items-center gap-1 px-2 py-1 text-[11px]"
                >
                  <ClipboardCopy className="h-3 w-3" />
                  Копировать
                </button>
                <button
                  type="button"
                  onClick={onDiscardPending}
                  className="btn-secondary inline-flex items-center gap-1 px-2 py-1 text-[11px]"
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
