import type { RefObject } from 'react';
import { Mic, Moon, Sun } from 'lucide-react';
import { isTauriRuntime } from '../api/tauriBridge';
import type { ConnectionMode, DictationSnapshot } from '../api/types';
import { CallegaLogo } from './CallegaLogo';

export type AppTab = 'home';

interface TopHeaderProps {
  settingsOpen: boolean;
  onSelectHome: () => void;
  onOpenSettings: () => void;
  connectionMode: ConnectionMode;
  demoPreviewActive: boolean;
  inCallCount: number;
  dictation: DictationSnapshot;
  onDictationTrigger: () => void;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  onReconnect: () => void;
  settingsTriggerRef: RefObject<HTMLButtonElement | null>;
}

export function TopHeader({
  settingsOpen,
  onSelectHome,
  onOpenSettings,
  connectionMode,
  demoPreviewActive,
  inCallCount,
  dictation,
  onDictationTrigger,
  theme,
  onToggleTheme,
  onReconnect,
  settingsTriggerRef,
}: TopHeaderProps) {
  const dotColor =
    connectionMode === 'connected'
      ? 'var(--status-live-dot)'
      : connectionMode === 'connecting' || demoPreviewActive
        ? 'var(--status-warn-dot)'
        : 'var(--status-danger-dot)';

  const statusTitle =
    connectionMode === 'connected'
      ? 'Служба Callega готова'
      : connectionMode === 'connecting'
        ? 'Подключение к службе Callega…'
        : demoPreviewActive
          ? 'Демонстрационный режим (нажмите для подключения к службе)'
          : 'Нет связи с callega-daemon — нажмите, чтобы повторить';

  const inTauri = isTauriRuntime();
  const dictationRecording = inTauri && (dictation.state === 'recording' || dictation.state === 'starting');
  const dictationCopied = inTauri && dictation.state === 'copied';
  const dictationTitle = !inTauri
    ? 'Доступно в приложении для ПК'
    : dictationRecording
      ? 'Остановить диктовку'
      : dictation.enabled
        ? `Диктовка (${dictation.accelerator})`
        : 'Быстрая диктовка';

  return (
    <header
      className="sticky top-0 z-30 shrink-0 backdrop-blur-md"
      style={{
        backgroundColor: 'var(--bg-titlebar)',
        boxShadow: '0 1px 0 var(--border-subtle)',
      }}
    >
      <div className="mx-auto flex min-h-[52px] w-full max-w-[1280px] items-center justify-between gap-1.5 px-2.5 sm:min-h-[56px] sm:gap-3 sm:px-7">
        {/* Brand */}
        <button
          type="button"
          onClick={onSelectHome}
          className="flex shrink-0 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left sm:gap-2.5"
        >
          <CallegaLogo className="h-[15px] w-[24px] shrink-0 text-[var(--text-primary)] sm:h-[17px] sm:w-[28px]" />
          <span
            className="text-[14px] font-semibold sm:text-[15px]"
            style={{ letterSpacing: '-0.02em', color: 'var(--text-primary)' }}
          >
            Callega
          </span>
          {connectionMode === 'connected' && inCallCount > 0 && (
            <span
              className="font-mono-tabular inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px]"
              style={{
                backgroundColor: 'var(--bg-surface)',
                boxShadow: 'var(--ring-subtle)',
                color: 'var(--text-secondary)',
              }}
              title={`Активных звонков: ${inCallCount}`}
            >
              <span
                className="v2-dot"
                style={{ backgroundColor: 'var(--status-live-dot)' }}
                aria-hidden="true"
              />
              {inCallCount}
            </span>
          )}
        </button>

        {/* ONLY 2 navigation tabs: Главная + Настройки */}
        <nav aria-label="Основная навигация" className="v2-seg shrink-0">
          <button
            type="button"
            data-active={!settingsOpen ? 'true' : 'false'}
            onClick={onSelectHome}
            aria-current={!settingsOpen ? 'page' : undefined}
            className="!px-2.5 !py-1 !text-[12px] sm:!px-4 sm:!py-[5px] sm:!text-[13px]"
          >
            Главная
          </button>
          <button
            ref={settingsTriggerRef}
            type="button"
            data-active={settingsOpen ? 'true' : 'false'}
            onClick={onOpenSettings}
            aria-expanded={settingsOpen}
            className="!px-2.5 !py-1 !text-[12px] sm:!px-4 sm:!py-[5px] sm:!text-[13px]"
          >
            Настройки
          </button>
        </nav>

        {/* Icon-only right actions */}
        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          <button
            type="button"
            disabled={!inTauri}
            onClick={inTauri ? onDictationTrigger : undefined}
            title={dictationTitle}
            aria-label={dictationTitle}
            aria-pressed={dictationRecording}
            className="icon-btn relative !h-7 !w-7 sm:!h-8 sm:!w-8"
            style={
              dictationRecording
                ? {
                    backgroundColor: 'var(--status-danger-bg)',
                    boxShadow: '0 0 0 1px var(--status-danger-border)',
                    color: 'var(--status-danger-dot)',
                  }
                : dictationCopied
                  ? {
                      color: 'var(--status-live-dot)',
                    }
                  : undefined
            }
          >
            <Mic
              className={`h-[14px] w-[14px] sm:h-[15px] sm:w-[15px] ${dictationRecording ? 'animate-pulse' : ''}`}
              aria-hidden="true"
            />
          </button>

          <button
            type="button"
            onClick={onReconnect}
            title={statusTitle}
            aria-label={statusTitle}
            className="icon-btn !h-7 !w-7 sm:!h-8 sm:!w-8"
          >
            <span
              className="v2-dot"
              style={{ backgroundColor: dotColor }}
              aria-hidden="true"
            />
          </button>

          <button
            type="button"
            onClick={onToggleTheme}
            className="icon-btn !h-7 !w-7 sm:!h-8 sm:!w-8"
            aria-label={theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}
            title={theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}
          >
            {theme === 'dark' ? (
              <Sun className="h-[14px] w-[14px] sm:h-[15px] sm:w-[15px]" aria-hidden="true" />
            ) : (
              <Moon className="h-[14px] w-[14px] sm:h-[15px] sm:w-[15px]" aria-hidden="true" />
            )}
          </button>

        </div>
      </div>
    </header>
  );
}
