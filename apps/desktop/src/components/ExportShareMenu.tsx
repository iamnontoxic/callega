import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Share2,
  Sparkles,
} from 'lucide-react';
import type { MeetingSummary, Utterance } from '../api/types';
import { copyTextUniversal } from '../api/tauriBridge';
import {
  canNativeShare,
  downloadMarkdownFile,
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
  /** Ленивая подгрузка транскрипта (например, из списка истории). */
  onLoadUtterances?: () => Promise<Utterance[]>;
  compact?: boolean;
  hideCopy?: boolean;
  onFeedback?: (msg: string) => void;
}

export function ExportShareMenu({
  title,
  filename,
  utterances,
  summary,
  onLoadUtterances,
  compact = false,
  hideCopy = false,
  onFeedback,
}: ExportShareMenuProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [doneKey, setDoneKey] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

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
    window.setTimeout(() => setDoneKey((prev) => (prev === key ? null : prev)), 1800);
  };

  const runAction = async (key: 'copy' | 'md' | 'share' | 'chatgpt' | 'claude') => {
    if (busy) return;
    setBusy(true);
    try {
      const list = await resolveUtterances();
      if (list.length === 0 && !summary) {
        onFeedback?.('Нет реплик для экспорта.');
        setOpen(false);
        return;
      }
      if (key === 'copy') {
        const text = formatTranscriptPlain(list);
        const ok = await copyTextUniversal(text);
        markDone('copy', ok ? 'Расшифровка скопирована' : 'Не удалось скопировать');
      } else if (key === 'md') {
        const md = formatTranscriptMarkdown(title, list, summary);
        downloadMarkdownFile(filename, md);
        markDone('md', 'Скачан файл .md');
      } else if (key === 'share') {
        const md = formatTranscriptMarkdown(title, list, summary);
        const shared = await shareNativeText(title, md);
        if (!shared) {
          await copyTextUniversal(md);
          markDone('share', 'Скопировано в буфер');
        } else {
          markDone('share', 'Отправлено');
        }
      } else if (key === 'chatgpt') {
        const prompt = formatTranscriptAiPrompt(title, list, summary);
        const res = await openInChatGPT(prompt);
        markDone(
          'chatgpt',
          res.truncatedInUrl
            ? 'Открыт ChatGPT · полный текст скопирован в буфер'
            : 'Открыт ChatGPT · текст скопирован',
        );
      } else if (key === 'claude') {
        const prompt = formatTranscriptAiPrompt(title, list, summary);
        await openInClaude(prompt);
        markDone('claude', 'Открыт Claude · текст скопирован (Ctrl+V)');
      }
      setOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const nativeShareAvailable = canNativeShare();

  return (
    <div ref={containerRef} className="relative inline-flex">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={busy}
        title="Экспорт и отправка в ChatGPT / Claude"
        aria-label="Экспорт и отправка в ChatGPT / Claude"
        aria-expanded={open}
        className={compact ? 'icon-btn h-7 w-7' : 'icon-btn'}
      >
        {doneKey ? (
          <Check className="h-3.5 w-3.5" style={{ color: 'var(--status-live-dot)' }} />
        ) : (
          <Share2 className="h-3.5 w-3.5" />
        )}
      </button>

      {open && (
        <div
          role="menu"
          className="absolute top-full right-0 z-40 mt-1.5 w-48 overflow-hidden rounded-[10px] p-1"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            boxShadow: 'var(--ring-std), 0 12px 32px rgba(0, 0, 0, 0.45)',
          }}
        >
          {!hideCopy && (
            <button
              type="button"
              role="menuitem"
              onClick={() => void runAction('copy')}
              className="flex w-full items-center gap-2 rounded-[7px] px-2.5 py-2 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-primary)' }}
            >
              <Copy className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
              Копировать
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => void runAction('md')}
            className="flex w-full items-center gap-2 rounded-[7px] px-2.5 py-2 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-primary)' }}
          >
            <Download className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
            Скачать .md
          </button>
          {nativeShareAvailable && (
            <button
              type="button"
              role="menuitem"
              onClick={() => void runAction('share')}
              className="flex w-full items-center gap-2 rounded-[7px] px-2.5 py-2 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-primary)' }}
            >
              <Share2 className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
              Поделиться
            </button>
          )}
          <div className="my-1 h-px" style={{ backgroundColor: 'var(--border-subtle)' }} />
          <button
            type="button"
            role="menuitem"
            onClick={() => void runAction('chatgpt')}
            className="flex w-full items-center justify-between gap-2 rounded-[7px] px-2.5 py-2 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-primary)' }}
          >
            <span className="inline-flex items-center gap-2">
              <Sparkles className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
              ChatGPT
            </span>
            <ExternalLink className="h-3 w-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => void runAction('claude')}
            className="flex w-full items-center justify-between gap-2 rounded-[7px] px-2.5 py-2 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-primary)' }}
          >
            <span className="inline-flex items-center gap-2">
              <Sparkles className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
              Claude
            </span>
            <ExternalLink className="h-3 w-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
          </button>
        </div>
      )}
    </div>
  );
}
