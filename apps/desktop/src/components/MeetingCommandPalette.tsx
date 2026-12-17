import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ArrowLeft,
  Camera,
  CheckSquare,
  Columns2,
  Copy,
  Download,
  FileText,
  MessageSquareText,
  MicOff,
  Monitor,
  Moon,
  Plus,
  Search,
  Send,
  Settings,
  Sparkles,
  Sun,
  X,
} from 'lucide-react';
import type {
  BotFarmStatus,
  MeetingSession,
  MeetingSummary,
  TranscriptSearchHit,
  Utterance,
} from '../api/types';
import { formatClock } from '../utils/exportShare';
import { platformDisplayName } from '../utils/urlValidation';
import { useFocusTrap } from '../utils/useFocusTrap';
import type { DetailWorkspaceLayout } from './LivePresenceHeader';

export interface PaletteCommand {
  id: string;
  group: 'commands' | 'meetings' | 'utterances' | 'notes';
  title: string;
  subtitle?: string;
  badge?: string;
  icon: ReactNode;
  keywords?: string;
  onSelect: () => void;
}

export interface MeetingCommandPaletteProps {
  open: boolean;
  onClose: () => void;
  activeMeeting: BotFarmStatus | null;
  activeMeetingTitle?: string;
  isDetailOpen: boolean;
  isActiveCall: boolean;
  workspaceLayout?: DetailWorkspaceLayout;
  meetings: Array<{ id: string; title: string; platform: MeetingSession['platform']; status: MeetingSession['status']; started_at: string }>;
  utterancesByMeeting: Record<string, Utterance[]>;
  summariesByMeeting: Record<string, MeetingSummary>;
  onSearchTranscripts?: (query: string) => Promise<TranscriptSearchHit[]>;
  onSelectMeeting: (meetingId: string, utteranceId?: number) => void;
  onChangeLayout?: (layout: DetailWorkspaceLayout) => void;
  onBackHome?: () => void;
  onOpenSettings: () => void;
  onCreateBot: () => void;
  theme?: 'dark' | 'light';
  onToggleTheme?: () => void;
  onQuickExport?: (format: 'markdown' | 'notion' | 'telegram' | 'html') => void;
  onStopSpeech?: () => void;
  onCaptureScreen?: () => void;
  onGenerateSummary?: () => void;
}

const GROUP_LABELS: Record<PaletteCommand['group'], string> = {
  commands: 'Быстрые команды',
  meetings: 'Встречи',
  notes: 'Задачи и решения',
  utterances: 'Реплики',
};

export function MeetingCommandPalette({
  open,
  onClose,
  activeMeeting,
  activeMeetingTitle,
  isDetailOpen,
  isActiveCall,
  meetings,
  utterancesByMeeting,
  summariesByMeeting,
  onSearchTranscripts,
  onSelectMeeting,
  onChangeLayout,
  onBackHome,
  onOpenSettings,
  onCreateBot,
  theme,
  onToggleTheme,
  onQuickExport,
  onStopSpeech,
  onCaptureScreen,
  onGenerateSummary,
}: MeetingCommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [remoteHits, setRemoteHits] = useState<TranscriptSearchHit[]>([]);
  const [searchingRemote, setSearchingRemote] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useFocusTrap(dialogRef, open, {
    onClose,
    initialFocusRef: inputRef,
  });

  useEffect(() => {
    if (!open) {
      setQuery('');
      setActiveIndex(0);
      setRemoteHits([]);
      setSearchingRemote(false);
    }
  }, [open]);

  // Live debounced FTS5 backend search when query >= 2 chars
  useEffect(() => {
    if (!open || !onSearchTranscripts) return;
    const q = query.trim();
    if (q.length < 2) {
      setRemoteHits([]);
      setSearchingRemote(false);
      return;
    }
    let cancelled = false;
    setSearchingRemote(true);
    const timer = window.setTimeout(() => {
      void onSearchTranscripts(q)
        .then((hits) => {
          if (!cancelled) setRemoteHits(hits.slice(0, 12));
        })
        .catch(() => {
          if (!cancelled) setRemoteHits([]);
        })
        .finally(() => {
          if (!cancelled) setSearchingRemote(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, onSearchTranscripts]);

  const isDarkTheme =
    theme !== undefined
      ? theme === 'dark'
      : typeof document !== 'undefined' &&
        document.documentElement.getAttribute('data-theme') !== 'light';

  const allItems = useMemo<PaletteCommand[]>(() => {
    const items: PaletteCommand[] = [];
    const q = query.trim().toLowerCase();

    const matches = (haystack: string) => !q || haystack.toLowerCase().includes(q);

    // 1. Quick Commands
    const commands: PaletteCommand[] = [];
    if (isDetailOpen && activeMeeting) {
      if (onChangeLayout) {
        commands.push(
          {
            id: 'cmd-layout-split',
            group: 'commands',
            title: 'Режим: Конспект + Эфир',
            subtitle: 'Двухколоночный вид на десктопе',
            icon: <Columns2 className="h-4 w-4" />,
            keywords: 'split сплит конспект эфир',
            onSelect: () => onChangeLayout('split'),
          },
          {
            id: 'cmd-layout-notes',
            group: 'commands',
            title: 'Режим: Конспект',
            subtitle: 'Только AI-сводка и задачи',
            icon: <FileText className="h-4 w-4" />,
            keywords: 'notes summary сводка брифинг',
            onSelect: () => onChangeLayout('notes'),
          },
          {
            id: 'cmd-layout-transcript',
            group: 'commands',
            title: 'Режим: Расшифровка',
            subtitle: 'Полная лента реплик',
            icon: <MessageSquareText className="h-4 w-4" />,
            keywords: 'transcript текст реплики',
            onSelect: () => onChangeLayout('transcript'),
          },
          {
            id: 'cmd-layout-screens',
            group: 'commands',
            title: 'Режим: Слайды',
            subtitle: 'Захваченные кадры экрана',
            icon: <Monitor className="h-4 w-4" />,
            keywords: 'screens слайды экран',
            onSelect: () => onChangeLayout('screens'),
          },
        );
      }
      if (onGenerateSummary) {
        commands.push({
          id: 'cmd-gen-summary',
          group: 'commands',
          title: 'Сформировать AI-сводку',
          subtitle: activeMeetingTitle,
          icon: <Sparkles className="h-4 w-4" />,
          keywords: 'summary briefing ai сводка отчёт',
          onSelect: onGenerateSummary,
        });
      }
      if (onQuickExport) {
        commands.push(
          {
            id: 'cmd-exp-md',
            group: 'commands',
            title: 'Копировать Markdown',
            subtitle: 'Сводка в формате Markdown',
            icon: <Copy className="h-4 w-4" />,
            keywords: 'markdown copy md экспорт',
            onSelect: () => onQuickExport('markdown'),
          },
          {
            id: 'cmd-exp-notion',
            group: 'commands',
            title: 'Копировать для Notion',
            subtitle: 'Блоки, чекбоксы и свёрнутый транскрипт',
            icon: <Copy className="h-4 w-4" />,
            keywords: 'notion copy экспорт',
            onSelect: () => onQuickExport('notion'),
          },
          {
            id: 'cmd-exp-tg',
            group: 'commands',
            title: 'Копировать дайджест для Telegram',
            subtitle: 'Компактные итоги до 4000 символов',
            icon: <Send className="h-4 w-4" />,
            keywords: 'telegram tg дайджест',
            onSelect: () => onQuickExport('telegram'),
          },
          {
            id: 'cmd-exp-html',
            group: 'commands',
            title: 'Скачать HTML-отчёт',
            subtitle: 'Автономный документ для печати и отправки',
            icon: <Download className="h-4 w-4" />,
            keywords: 'html download отчёт скачать',
            onSelect: () => onQuickExport('html'),
          },
        );
      }
      if (isActiveCall && onStopSpeech) {
        commands.push({
          id: 'cmd-stop-speech',
          group: 'commands',
          title: 'Остановить голос бота',
          subtitle: 'Немедленно прервать озвучку',
          icon: <MicOff className="h-4 w-4" />,
          keywords: 'stop mute прервать замолчи голос',
          onSelect: onStopSpeech,
        });
      }
      if (isActiveCall && onCaptureScreen) {
        commands.push({
          id: 'cmd-capture-screen',
          group: 'commands',
          title: 'Снять кадр экрана',
          subtitle: 'Сохранить текущий слайд демонстрации',
          icon: <Camera className="h-4 w-4" />,
          keywords: 'screen capture слайд скриншот',
          onSelect: onCaptureScreen,
        });
      }
      if (onBackHome) {
        commands.push({
          id: 'cmd-home',
          group: 'commands',
          title: 'Вернуться на главную',
          icon: <ArrowLeft className="h-4 w-4" />,
          keywords: 'home главная назад',
          onSelect: onBackHome,
        });
      }
    }

    commands.push(
      {
        id: 'cmd-new-bot',
        group: 'commands',
        title: 'Создать нового бота',
        subtitle: 'Выбрать роль, голос и аватар',
        icon: <Plus className="h-4 w-4" />,
        keywords: 'new bot новый бот профиль',
        onSelect: onCreateBot,
      },
      {
        id: 'cmd-settings',
        group: 'commands',
        title: 'Открыть настройки',
        subtitle: 'Распознавание речи, диктовка, телефон, AI',
        icon: <Settings className="h-4 w-4" />,
        keywords: 'settings настройки модели ключ',
        onSelect: onOpenSettings,
      },
    );

    if (onToggleTheme) {
      commands.push({
        id: 'cmd-theme',
        group: 'commands',
        title: isDarkTheme ? 'Переключить на светлую тему' : 'Переключить на тёмную тему',
        icon: isDarkTheme ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />,
        keywords: 'theme тема светлая тёмная dark light',
        onSelect: onToggleTheme,
      });
    }

    for (const c of commands) {
      if (matches(`${c.title} ${c.subtitle ?? ''} ${c.keywords ?? ''}`)) {
        items.push(c);
      }
    }

    // 2. Meetings
    const matchedMeetings = meetings
      .filter((m) => matches(`${m.title} ${platformDisplayName(m.platform)}`))
      .slice(0, q ? 8 : 5);
    for (const m of matchedMeetings) {
      const isLive = m.status === 'in_call' || m.status === 'lobby' || m.status === 'joining';
      items.push({
        id: `meeting:${m.id}`,
        group: 'meetings',
        title: m.title,
        subtitle: platformDisplayName(m.platform),
        badge: isLive ? 'Активна' : undefined,
        icon: <MessageSquareText className="h-4 w-4" />,
        onSelect: () => onSelectMeeting(m.id),
      });
    }

    // 3. Action items & Decisions (current meeting prioritized, or all cached when searching)
    const summaryEntries = q
      ? Object.entries(summariesByMeeting)
      : activeMeeting && summariesByMeeting[activeMeeting.id]
        ? [[activeMeeting.id, summariesByMeeting[activeMeeting.id]] as const]
        : [];
    let noteCount = 0;
    for (const [mid, sum] of summaryEntries) {
      if (noteCount >= 8) break;
      for (let i = 0; i < sum.action_plan.length && noteCount < 8; i++) {
        const a = sum.action_plan[i];
        if (matches(`${a.owner} ${a.task} ${a.due_hint ?? ''}`)) {
          noteCount++;
          items.push({
            id: `action:${mid}:${i}`,
            group: 'notes',
            title: a.task,
            subtitle: `@${a.owner || 'Команда'}${a.due_hint ? ` · ${a.due_hint}` : ''}`,
            badge: 'Задача',
            icon: <CheckSquare className="h-4 w-4" />,
            onSelect: () => onSelectMeeting(mid, a.source_utterance_id ?? undefined),
          });
        }
      }
      const decs = sum.decisions_detailed?.length
        ? sum.decisions_detailed
        : sum.key_decisions.map((text) => ({ text, owner: null, source_utterance_id: null }));
      for (let i = 0; i < decs.length && noteCount < 8; i++) {
        const d = decs[i];
        if (matches(`${d.text} ${d.owner ?? ''}`)) {
          noteCount++;
          items.push({
            id: `decision:${mid}:${i}`,
            group: 'notes',
            title: d.text,
            subtitle: d.owner ?? undefined,
            badge: 'Решение',
            icon: <Sparkles className="h-4 w-4" />,
            onSelect: () => onSelectMeeting(mid, d.source_utterance_id ?? undefined),
          });
        }
      }
    }

    // 4. Utterances (local + remote FTS5 deduped)
    if (q.length >= 1) {
      const seenUtt = new Set<string>();
      const pushUtt = (u: Utterance) => {
        const key = `${u.meeting_id}:${u.id}`;
        if (seenUtt.has(key)) return;
        seenUtt.add(key);
        const mTitle = meetings.find((m) => m.id === u.meeting_id)?.title;
        items.push({
          id: `utt:${key}`,
          group: 'utterances',
          title: u.text,
          subtitle: `${u.speaker}${mTitle ? ` · ${mTitle}` : ''}`,
          badge: formatClock(u.start_ms),
          icon: <MessageSquareText className="h-4 w-4" />,
          onSelect: () => onSelectMeeting(u.meeting_id, u.id),
        });
      };

      // Prioritize current meeting's utterances
      const orderedIds = activeMeeting
        ? [activeMeeting.id, ...Object.keys(utterancesByMeeting).filter((id) => id !== activeMeeting.id)]
        : Object.keys(utterancesByMeeting);
      for (const mid of orderedIds) {
        const list = utterancesByMeeting[mid] ?? [];
        for (const u of list) {
          if (seenUtt.size >= 10) break;
          if (matches(`${u.speaker} ${u.text}`)) pushUtt(u);
        }
        if (seenUtt.size >= 10) break;
      }
      for (const hit of remoteHits) {
        if (seenUtt.size >= 14) break;
        pushUtt(hit.utterance);
      }
    }

    return items;
  }, [
    query,
    isDetailOpen,
    activeMeeting,
    activeMeetingTitle,
    isActiveCall,
    meetings,
    utterancesByMeeting,
    summariesByMeeting,
    remoteHits,
    isDarkTheme,
    onChangeLayout,
    onGenerateSummary,
    onQuickExport,
    onStopSpeech,
    onCaptureScreen,
    onBackHome,
    onCreateBot,
    onOpenSettings,
    onToggleTheme,
    onSelectMeeting,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, allItems.length]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-palette-idx="${activeIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((i) => (allItems.length === 0 ? 0 : (i + 1) % allItems.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((i) =>
        allItems.length === 0 ? 0 : (i - 1 + allItems.length) % allItems.length,
      );
    } else if (e.key === 'Enter') {
      const selected = allItems[activeIndex];
      if (selected) {
        e.preventDefault();
        selected.onSelect();
        onClose();
      }
    }
  };

  // Group rendered items preserving flat index
  const grouped: Array<{ group: PaletteCommand['group']; entries: Array<{ item: PaletteCommand; index: number }> }> = [];
  allItems.forEach((item, index) => {
    const last = grouped[grouped.length - 1];
    if (last && last.group === item.group) {
      last.entries.push({ item, index });
    } else {
      grouped.push({ group: item.group, entries: [{ item, index }] });
    }
  });

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center px-3 pt-[10vh] sm:px-6"
      style={{ backgroundColor: 'var(--backdrop-color)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Быстрый поиск и команды"
        onKeyDown={handleKeyDown}
        className="flex max-h-[76dvh] w-full max-w-[600px] flex-col overflow-hidden rounded-[14px]"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          boxShadow: 'var(--ring-strong), var(--shadow-drawer)',
        }}
      >
        {/* Search input header */}
        <div
          className="flex items-center gap-2.5 px-4 py-3"
          style={{ boxShadow: '0 1px 0 var(--border-subtle)' }}
        >
          <Search className="h-4 w-4 shrink-0" style={{ color: 'var(--text-muted)' }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Поиск встреч, реплик, задач или команды…"
            aria-label="Поиск встреч, реплик, задач или команды"
            className="min-w-0 flex-1 border-0 bg-transparent text-[14px] outline-none placeholder:text-[var(--text-muted)]"
            style={{ color: 'var(--text-primary)' }}
          />
          {searchingRemote && (
            <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              Поиск…
            </span>
          )}
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="icon-btn h-7 w-7"
              aria-label="Очистить поиск"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded px-1.5 py-0.5 font-mono text-[10.5px]"
            style={{
              backgroundColor: 'var(--bg-surface)',
              color: 'var(--text-muted)',
              border: '1px solid var(--border-subtle)',
            }}
            aria-label="Закрыть палитру"
          >
            Esc
          </button>
        </div>

        {/* Results list */}
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-2">
          {allItems.length === 0 ? (
            <div
              className="px-4 py-10 text-center text-[13px]"
              style={{ color: 'var(--text-muted)' }}
            >
              Ничего не найдено по запросу «{query}»
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {grouped.map((section) => (
                <div key={section.group} className="flex flex-col gap-0.5">
                  <div
                    className="px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-[0.07em]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {GROUP_LABELS[section.group]}
                  </div>
                  {section.entries.map(({ item, index }) => {
                    const active = index === activeIndex;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-palette-idx={index}
                        onMouseEnter={() => setActiveIndex(index)}
                        onClick={() => {
                          item.onSelect();
                          onClose();
                        }}
                        className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-[9px] border-0 px-2.5 py-2 text-left transition-colors"
                        style={{
                          backgroundColor: active ? 'var(--bg-active)' : 'transparent',
                          color: 'var(--text-primary)',
                        }}
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span
                            className="shrink-0"
                            style={{ color: active ? 'var(--text-primary)' : 'var(--text-muted)' }}
                          >
                            {item.icon}
                          </span>
                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-medium">{item.title}</div>
                            {item.subtitle && (
                              <div
                                className="truncate text-[11.5px]"
                                style={{ color: 'var(--text-muted)' }}
                              >
                                {item.subtitle}
                              </div>
                            )}
                          </div>
                        </div>
                        {item.badge && (
                          <span
                            className="font-mono-tabular shrink-0 rounded-full px-2 py-0.5 text-[10.5px]"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              color: 'var(--text-secondary)',
                              border: '1px solid var(--border-subtle)',
                            }}
                          >
                            {item.badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer keyboard hints */}
        <div
          className="flex items-center justify-between gap-2 px-4 py-2 text-[11px]"
          style={{
            backgroundColor: 'var(--bg-panel)',
            color: 'var(--text-muted)',
            boxShadow: '0 -1px 0 var(--border-subtle)',
          }}
        >
          <span>↑↓ Навигация · Enter Выбрать</span>
          <span>Esc Закрыть</span>
        </div>
      </div>
    </div>
  );
}
