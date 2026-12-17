import type { RefObject } from 'react';
import { FlaskConical, Loader2, Mic, Moon, Radio, Search, Sun, WifiOff } from 'lucide-react';
import { isTauriRuntime } from '../api/tauriBridge';
import type { ConnectionMode, DictationSnapshot } from '../api/types';
import { CallegaLogo } from './CallegaLogo';

export type AppTab = 'home';

export interface TopHeaderProps {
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
  onOpenCommandPalette?: () => void;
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
  onOpenCommandPalette,
}: TopHeaderProps) {
  const statusKind = demoPreviewActive
    ? 'demo'
    : connectionMode === 'connected'
      ? 'connected'
      : connectionMode === 'connecting'
        ? 'connecting'
        : 'offline';

  const dotColor =
    statusKind === 'connected'
      ? 'var(--status-live-dot)'
      : statusKind === 'connecting' || statusKind === 'demo'
        ? 'var(--status-warn-dot)'
        : 'var(--status-danger-dot)';

  const statusShortLabel =
    statusKind === 'demo'
      ? 'Демо'
      : statusKind === 'connected'
        ? 'Готово'
        : statusKind === 'connecting'
          ? 'Подключение…'
          : 'Нет связи';

  const statusTitle =
    statusKind === 'demo'
      ? 'Демонстрационный режим — нажмите, чтобы подключиться к службе'
      : statusKind === 'connected'
        ? 'Служба Callega готова'
        : statusKind === 'connecting'
          ? 'Подключение к службе Callega…'
          : 'Нет связи со службой Callega — нажмите, чтобы повторить';

  const inTauri = isTauriRuntime();
  const dictationRecording =
    inTauri && (dictation.state === 'recording' || dictation.state === 'starting');
  const dictationCopied = inTauri && dictation.state === 'copied';
  const dictationTitle = dictationRecording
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
      <div className="mx-auto flex min-h-[54px] w-full max-w-[1280px] items-center justify-between gap-1.5 px-2.5 sm:min-h-[58px] sm:gap-3 sm:px-7">
        {/* Brand */}
        <button
          type="button"
          onClick={onSelectHome}
          className="flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-[9px] border-0 bg-transparent px-1 py-1 text-left sm:gap-2.5"
        >
          <CallegaLogo className="h-[16px] w-auto shrink-0 text-[var(--text-primary)] sm:h-[18px]" />
          <span
            className="text-[13.5px] font-semibold sm:text-[15px]"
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
              aria-label={`Активных звонков: ${inCallCount}`}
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

        {/* Primary navigation: Главная + Настройки */}
        <nav aria-label="Основная навигация" className="v2-seg shrink-0">
          <button
            type="button"
            data-active={!settingsOpen ? 'true' : 'false'}
            onClick={onSelectHome}
            aria-current={!settingsOpen ? 'page' : undefined}
            className="min-h-8 px-2.5 py-1.5 text-[12px] sm:min-h-9 sm:px-4 sm:py-1.5 sm:text-[13px]"
          >
            Главная
          </button>
          <button
            ref={settingsTriggerRef}
            type="button"
            data-active={settingsOpen ? 'true' : 'false'}
            onClick={onOpenSettings}
            aria-expanded={settingsOpen}
            className="min-h-8 px-2.5 py-1.5 text-[12px] sm:min-h-9 sm:px-4 sm:py-1.5 sm:text-[13px]"
          >
            Настройки
          </button>
        </nav>

        {/* Right utility actions (all >= 36px touch targets) */}
        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          {onOpenCommandPalette && (
            <button
              type="button"
              onClick={onOpenCommandPalette}
              title="Поиск и команды (Ctrl+K)"
              aria-label="Поиск и команды (Ctrl+K)"
              className="icon-btn h-9 w-9 sm:w-auto sm:inline-flex sm:items-center sm:gap-2 sm:px-3"
            >
              <Search className="h-[15px] w-[15px] shrink-0" aria-hidden="true" />
              <span className="hidden text-[12.5px] font-medium sm:inline">Поиск</span>
              <kbd className="v2-kbd hidden md:inline-flex">Ctrl K</kbd>
            </button>
          )}

          {inTauri && (
            <button
              type="button"
              onClick={onDictationTrigger}
              title={dictationTitle}
              aria-label={dictationTitle}
              aria-pressed={dictationRecording}
              className="icon-btn relative h-9 w-9"
              style={
                dictationRecording
                  ? {
                      backgroundColor: 'var(--status-danger-bg)',
                      boxShadow: '0 0 0 1px var(--status-danger-border)',
                      color: 'var(--status-danger-dot)',
                    }
                  : dictationCopied
                    ? {
                        color: 'var(--status-live-text)',
                      }
                    : undefined
              }
            >
              <Mic
                className={`h-[15px] w-[15px] ${dictationRecording ? 'animate-pulse' : ''}`}
                aria-hidden="true"
              />
            </button>
          )}

          <button
            type="button"
            onClick={onReconnect}
            title={statusTitle}
            aria-label={statusTitle}
            className="icon-btn h-9 w-9 sm:w-auto sm:inline-flex sm:items-center sm:gap-1.5 sm:px-2.5"
            style={
              statusKind === 'offline'
                ? {
                    backgroundColor: 'var(--status-danger-bg)',
                    boxShadow: '0 0 0 1px var(--status-danger-border)',
                    color: 'var(--status-danger-text)',
                  }
                : statusKind === 'demo'
                  ? {
                      backgroundColor: 'var(--status-warn-bg)',
                      boxShadow: '0 0 0 1px var(--status-warn-border)',
                      color: 'var(--status-warn-text)',
                    }
                  : undefined
            }
          >
            {statusKind === 'offline' ? (
              <WifiOff className="h-[14px] w-[14px] shrink-0" aria-hidden="true" />
            ) : statusKind === 'connecting' ? (
              <Loader2
                className="h-[14px] w-[14px] shrink-0 animate-spin"
                style={{ color: dotColor }}
                aria-hidden="true"
              />
            ) : statusKind === 'demo' ? (
              <FlaskConical className="h-[14px] w-[14px] shrink-0" aria-hidden="true" />
            ) : (
              <span className="inline-flex items-center gap-1" aria-hidden="true">
                <Radio
                  className="h-[13px] w-[13px] shrink-0 sm:hidden"
                  style={{ color: dotColor }}
                />
                <span
                  className="v2-dot hidden sm:inline-block"
                  style={{ backgroundColor: dotColor }}
                />
              </span>
            )}
            <span className="hidden text-[12px] font-medium whitespace-nowrap sm:inline">
              {statusShortLabel}
            </span>
          </button>

          <button
            type="button"
            onClick={onToggleTheme}
            className="icon-btn h-9 w-9"
            aria-label={theme === 'dark' ? 'Переключить на светлую тему' : 'Переключить на тёмную тему'}
            title={theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}
          >
            {theme === 'dark' ? (
              <Sun className="h-[15px] w-[15px]" aria-hidden="true" />
            ) : (
              <Moon className="h-[15px] w-[15px]" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>
    </header>
  );
}
