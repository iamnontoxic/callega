import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  Send,
  Share2,
  Sparkles,
} from 'lucide-react';
import type { MeetingSummary, ScreenFrame, Utterance } from '../api/types';
import { copyTextUniversal } from '../api/tauriBridge';
import { deriveLiveNotesFromUtterances, enrichMeetingSummary } from '../utils/briefingEnricher';
import {
  canNativeShare,
  downloadHtmlFile,
  downloadMarkdownFile,
  formatNotionBriefing,
  formatStandaloneHtmlReport,
  formatSummaryBriefingMarkdown,
  formatTelegramDigest,
  formatTranscriptAiPrompt,
  formatTranscriptMarkdown,
  formatTranscriptPlain,
  openInChatGPT,
  openInClaude,
  shareNativeText,
} from '../utils/exportShare';

interface ExportShareMenuProps {
  title: string;
  filename: string;
  utterances?: Utterance[];
  summary?: MeetingSummary | null;
  screens?: ScreenFrame[];
  checkedTaskIndices?: ReadonlySet<number>;
  /** Ленивая подгрузка транскрипта (например, из списка истории). */
  onLoadUtterances?: () => Promise<Utterance[]>;
  compact?: boolean;
  hideCopy?: boolean;
  onFeedback?: (msg: string) => void;
}

type ExportActionKey =
  | 'copy'
  | 'copy_md'
  | 'notion'
  | 'telegram'
  | 'md'
  | 'html'
  | 'share'
  | 'chatgpt'
  | 'claude';

interface MenuCoords {
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

const MENU_WIDTH = 236;
const VIEWPORT_MARGIN = 8;
const FLIP_THRESHOLD = 260;

export function ExportShareMenu({
  title,
  filename,
  utterances,
  summary,
  screens,
  checkedTaskIndices,
  onLoadUtterances,
  compact = false,
  hideCopy = false,
  onFeedback,
}: ExportShareMenuProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [doneKey, setDoneKey] = useState<string | null>(null);
  const [coords, setCoords] = useState<MenuCoords>({ left: 8, top: 8, maxHeight: 360 });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const doneTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (doneTimerRef.current !== null) {
        window.clearTimeout(doneTimerRef.current);
      }
    };
  }, []);

  const updatePosition = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const menuW = Math.min(MENU_WIDTH, vw - VIEWPORT_MARGIN * 2);
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(rect.right - menuW, vw - menuW - VIEWPORT_MARGIN),
    );
    const spaceBelow = vh - rect.bottom;
    const spaceAbove = rect.top;
    const flipUp = spaceBelow < FLIP_THRESHOLD && spaceAbove > spaceBelow;
    if (flipUp) {
      setCoords({
        left,
        bottom: Math.max(VIEWPORT_MARGIN, vh - rect.top + 6),
        maxHeight: Math.max(160, Math.min(420, spaceAbove - VIEWPORT_MARGIN - 8)),
      });
    } else {
      setCoords({
        left,
        top: Math.max(VIEWPORT_MARGIN, rect.bottom + 6),
        maxHeight: Math.max(160, Math.min(420, spaceBelow - VIEWPORT_MARGIN - 8)),
      });
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onViewportChange = () => updatePosition();
    const onDocPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      const items = menuRef.current
        ? Array.from(menuRef.current.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
        : [];
      if (items.length === 0) return;
      const activeIdx = items.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const next = activeIdx < 0 ? 0 : (activeIdx + 1) % items.length;
        items[next]?.focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const prev = activeIdx <= 0 ? items.length - 1 : activeIdx - 1;
        items[prev]?.focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        items[0]?.focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        items[items.length - 1]?.focus();
      }
    };

    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    document.addEventListener('mousedown', onDocPointerDown);
    document.addEventListener('keydown', onKeyDown);

    // Move initial focus to first menuitem for keyboard accessibility
    const rafId = window.requestAnimationFrame(() => {
      const firstItem = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
      firstItem?.focus();
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
      document.removeEventListener('mousedown', onDocPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, updatePosition]);

  const resolveUtterances = async (): Promise<Utterance[]> => {
    if (utterances && utterances.length > 0) return utterances;
    if (onLoadUtterances) {
      return onLoadUtterances();
    }
    return utterances ?? [];
  };

  const markDone = (key: string, msg: string) => {
    setDoneKey(key);
    onFeedback?.(msg);
    if (doneTimerRef.current !== null) {
      window.clearTimeout(doneTimerRef.current);
    }
    doneTimerRef.current = window.setTimeout(() => {
      setDoneKey((prev) => (prev === key ? null : prev));
    }, 1800);
  };

  const runAction = async (key: ExportActionKey) => {
    if (busy) return;
    setBusy(true);
    try {
      const list = await resolveUtterances();
      if (list.length === 0 && !summary) {
        onFeedback?.('Нет данных для экспорта.');
        setOpen(false);
        return;
      }
      const effectiveSummary = summary
        ? enrichMeetingSummary(summary, list)
        : deriveLiveNotesFromUtterances(filename, list, screens);

      if (key === 'copy') {
        const text =
          list.length > 0
            ? formatTranscriptPlain(list)
            : effectiveSummary
              ? formatSummaryBriefingMarkdown(title, effectiveSummary, checkedTaskIndices)
              : '';
        const ok = await copyTextUniversal(text);
        markDone('copy', ok ? 'Текст скопирован' : 'Не удалось скопировать');
      } else if (key === 'copy_md') {
        const md = effectiveSummary
          ? formatSummaryBriefingMarkdown(title, effectiveSummary, checkedTaskIndices)
          : formatTranscriptMarkdown(title, list, summary, checkedTaskIndices);
        const ok = await copyTextUniversal(md);
        markDone('copy_md', ok ? 'Markdown скопирован' : 'Не удалось скопировать');
      } else if (key === 'notion') {
        const content = effectiveSummary
          ? formatNotionBriefing(title, effectiveSummary, list, checkedTaskIndices)
          : formatTranscriptMarkdown(title, list, summary, checkedTaskIndices);
        const ok = await copyTextUniversal(content);
        markDone('notion', ok ? 'Скопировано для Notion' : 'Не удалось скопировать');
      } else if (key === 'telegram') {
        const digest = effectiveSummary
          ? formatTelegramDigest(title, effectiveSummary, checkedTaskIndices)
          : formatTranscriptPlain(list).slice(0, 3950);
        const ok = await copyTextUniversal(digest);
        markDone('telegram', ok ? 'Дайджест для Telegram скопирован' : 'Не удалось скопировать');
      } else if (key === 'md') {
        const md = formatTranscriptMarkdown(title, list, effectiveSummary, checkedTaskIndices);
        downloadMarkdownFile(filename, md);
        markDone('md', 'Скачан файл .md');
      } else if (key === 'html') {
        const html = formatStandaloneHtmlReport(
          title,
          effectiveSummary,
          list,
          screens,
          checkedTaskIndices,
        );
        downloadHtmlFile(filename, html);
        markDone('html', 'Скачан HTML-отчёт');
      } else if (key === 'share') {
        const md = formatTranscriptMarkdown(title, list, effectiveSummary, checkedTaskIndices);
        const shared = await shareNativeText(title, md);
        if (!shared) {
          const ok = await copyTextUniversal(md);
          markDone('share', ok ? 'Скопировано в буфер' : 'Не удалось поделиться');
        } else {
          markDone('share', 'Отправлено');
        }
      } else if (key === 'chatgpt') {
        const prompt = formatTranscriptAiPrompt(title, list, effectiveSummary);
        const res = await openInChatGPT(prompt);
        markDone(
          'chatgpt',
          !res.copied
            ? 'Открыт ChatGPT (скопируйте текст вручную)'
            : res.truncatedInUrl
              ? 'Открыт ChatGPT · полный текст скопирован в буфер'
              : 'Открыт ChatGPT · текст скопирован',
        );
      } else if (key === 'claude') {
        const prompt = formatTranscriptAiPrompt(title, list, effectiveSummary);
        const res = await openInClaude(prompt);
        markDone(
          'claude',
          res.copied
            ? 'Открыт Claude · текст скопирован (Ctrl+V)'
            : 'Открыт Claude (не удалось скопировать в буфер)',
        );
      }
      setOpen(false);
    } catch {
      onFeedback?.('Не удалось загрузить расшифровку для экспорта');
      setOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const nativeShareAvailable = canNativeShare();
  const itemCls =
    'flex w-full cursor-pointer items-center gap-2 rounded-[7px] border-0 bg-transparent px-2.5 py-2 text-left text-[12.5px] transition-colors hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)]';

  const menuPortal =
    open && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="Экспорт и отправка"
            className="fixed z-[60] overflow-y-auto rounded-[11px] p-1"
            style={{
              width: Math.min(MENU_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2),
              left: coords.left,
              ...(coords.top !== undefined ? { top: coords.top } : {}),
              ...(coords.bottom !== undefined ? { bottom: coords.bottom } : {}),
              maxHeight: coords.maxHeight,
              backgroundColor: 'var(--bg-elevated)',
              boxShadow: 'var(--ring-std), var(--shadow-card)',
            }}
          >
            {!hideCopy && (
              <button
                type="button"
                role="menuitem"
                onClick={() => void runAction('copy')}
                className={itemCls}
                style={{ color: 'var(--text-primary)' }}
              >
                <Copy className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
                Копировать текст
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => void runAction('copy_md')}
              className={itemCls}
              style={{ color: 'var(--text-primary)' }}
            >
              <FileText className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
              Копировать Markdown
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => void runAction('notion')}
              className={itemCls}
              style={{ color: 'var(--text-primary)' }}
            >
              <Copy className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
              Копировать для Notion
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => void runAction('telegram')}
              className={itemCls}
              style={{ color: 'var(--text-primary)' }}
            >
              <Send className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
              Дайджест для Telegram
            </button>
            <div className="my-1 h-px" style={{ backgroundColor: 'var(--border-subtle)' }} />
            <button
              type="button"
              role="menuitem"
              onClick={() => void runAction('md')}
              className={itemCls}
              style={{ color: 'var(--text-primary)' }}
            >
              <Download className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
              Скачать .md
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => void runAction('html')}
              className={itemCls}
              style={{ color: 'var(--text-primary)' }}
            >
              <FileCode2 className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
              Скачать HTML-отчёт
            </button>
            {nativeShareAvailable && (
              <button
                type="button"
                role="menuitem"
                onClick={() => void runAction('share')}
                className={itemCls}
                style={{ color: 'var(--text-primary)' }}
              >
                <Share2 className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
                Поделиться…
              </button>
            )}
            <div className="my-1 h-px" style={{ backgroundColor: 'var(--border-subtle)' }} />
            <button
              type="button"
              role="menuitem"
              onClick={() => void runAction('chatgpt')}
              className={`${itemCls} justify-between`}
              style={{ color: 'var(--text-primary)' }}
            >
              <span className="inline-flex items-center gap-2">
                <Sparkles className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
                Открыть в ChatGPT
              </span>
              <ExternalLink className="h-3 w-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => void runAction('claude')}
              className={`${itemCls} justify-between`}
              style={{ color: 'var(--text-primary)' }}
            >
              <span className="inline-flex items-center gap-2">
                <Sparkles className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
                Открыть в Claude
              </span>
              <ExternalLink className="h-3 w-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
            </button>
          </div>,
          document.body,
        )
      : null;

  return (
    <div className="relative inline-flex">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={busy}
        title="Экспорт и отправка"
        aria-label="Экспорт и отправка"
        aria-haspopup="menu"
        aria-expanded={open}
        className={compact ? 'icon-btn h-8 w-8' : 'icon-btn h-9 w-9'}
      >
        {doneKey ? (
          <Check className="h-3.5 w-3.5" style={{ color: 'var(--status-live-dot)' }} />
        ) : (
          <Share2 className="h-3.5 w-3.5" />
        )}
      </button>
      {menuPortal}
    </div>
  );
}
