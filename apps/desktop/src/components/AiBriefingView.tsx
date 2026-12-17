import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Download,
  FileText,
  HelpCircle,
  KeyRound,
  Loader2,
  Monitor,
  Quote,
  RefreshCw,
  Send,
  Sparkles,
  Wand2,
} from 'lucide-react';
import type { MeetingSummary, Priority, ScreenFrame, Utterance } from '../api/types';
import { copyTextUniversal } from '../api/tauriBridge';
import {
  buildCatchUpSummary,
  deriveLiveNotesFromUtterances,
  enrichMeetingSummary,
  loadActionChecks,
  saveActionChecks,
  type EnrichedMeetingSummary,
} from '../utils/briefingEnricher';
import {
  downloadHtmlFile,
  formatClock,
  formatNotionBriefing,
  formatStandaloneHtmlReport,
  formatSummaryBriefingMarkdown,
  formatTelegramDigest,
} from '../utils/exportShare';
import { ExportShareMenu } from './ExportShareMenu';

export type BriefingTemplateId =
  | 'universal'
  | 'standup'
  | 'one_on_one'
  | 'sales'
  | 'tech'
  | 'interview';

interface BriefingTemplateMeta {
  id: BriefingTemplateId;
  label: string;
  tldrTitle: string;
  decisionsTitle: string;
  actionsTitle: string;
  questionsTitle: string;
  chaptersTitle: string;
}

const BRIEFING_TEMPLATES: BriefingTemplateMeta[] = [
  {
    id: 'universal',
    label: 'Универсальный',
    tldrTitle: 'Главное по встрече',
    decisionsTitle: 'Принятые решения',
    actionsTitle: 'План действий',
    questionsTitle: 'Открытые вопросы',
    chaptersTitle: 'Главы встречи',
  },
  {
    id: 'standup',
    label: 'Стендап',
    tldrTitle: 'Статус команды',
    decisionsTitle: 'Синхронизация и договорённости',
    actionsTitle: 'Следующие шаги и блокеры',
    questionsTitle: 'Требует помощи',
    chaptersTitle: 'Апдейты по темам',
  },
  {
    id: 'one_on_one',
    label: '1:1',
    tldrTitle: 'Фокус разговора',
    decisionsTitle: 'Согласованные договорённости',
    actionsTitle: 'Обязательства и поддержка',
    questionsTitle: 'Темы на следующий 1:1',
    chaptersTitle: 'Обсуждённые темы',
  },
  {
    id: 'sales',
    label: 'Продажи / Discovery',
    tldrTitle: 'Профиль и боли клиента',
    decisionsTitle: 'Зафиксированные условия',
    actionsTitle: 'Следующие шаги сделки',
    questionsTitle: 'Возражения и пробелы',
    chaptersTitle: 'Этапы звонка',
  },
  {
    id: 'tech',
    label: 'Технический разбор',
    tldrTitle: 'Архитектурный контекст',
    decisionsTitle: 'Технические решения (ADR)',
    actionsTitle: 'Инженерные задачи',
    questionsTitle: 'Риски и открытые вопросы',
    chaptersTitle: 'Разбор узлов и тем',
  },
  {
    id: 'interview',
    label: 'Интервью',
    tldrTitle: 'Общее впечатление',
    decisionsTitle: 'Сильные сигналы и выводы',
    actionsTitle: 'Дальнейшие шаги найма',
    questionsTitle: 'Что допроверить',
    chaptersTitle: 'Блоки интервью',
  },
];

type RecipeId = 'followup' | 'tracker' | 'risks' | 'telegram';

const RECIPES: Array<{ id: RecipeId; label: string }> = [
  { id: 'followup', label: 'Follow-up письмо' },
  { id: 'tracker', label: 'Задачи для трекера' },
  { id: 'risks', label: 'Риски' },
  { id: 'telegram', label: 'Пост в Telegram' },
];

export interface AiBriefingViewProps {
  meetingId: string;
  meetingTitle: string;
  meetingStartedAt?: string;
  participants?: string[];
  isActiveMeeting?: boolean;
  summary: MeetingSummary | null;
  utterances: Utterance[];
  screens?: ScreenFrame[];
  generating: boolean;
  error?: string | null;
  onGenerate: () => void;
  onJumpToUtterance?: (utteranceId: number, startMs?: number) => void;
  onSelectScreenFrame?: (frame: ScreenFrame) => void;
  onOpenAiKeySettings: () => void;
  onCheckedTasksChange?: (next: Set<number>) => void;
  onFeedback?: (msg: string) => void;
}

function formatTimestamp(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function isRenderableImageSrc(path: string): boolean {
  return /^(data:image\/|https?:\/\/|blob:|\/api\/)/i.test(path.trim());
}

function priorityMeta(p: Priority): {
  label: string;
  bg: string;
  color: string;
  border: string;
} {
  switch (p) {
    case 'critical':
      return {
        label: 'Критично',
        bg: 'var(--status-danger-bg)',
        color: 'var(--status-danger-text)',
        border: 'var(--status-danger-border)',
      };
    case 'high':
      return {
        label: 'Высокий',
        bg: 'var(--status-warn-bg)',
        color: 'var(--status-warn-text)',
        border: 'var(--status-warn-border)',
      };
    case 'medium':
      return {
        label: 'Средний',
        bg: 'var(--bg-elevated)',
        color: 'var(--text-secondary)',
        border: 'var(--border-strong)',
      };
    case 'low':
      return {
        label: 'Низкий',
        bg: 'var(--bg-surface)',
        color: 'var(--text-muted)',
        border: 'var(--border-subtle)',
      };
  }
}

function buildRecipeOutput(
  recipe: RecipeId,
  title: string,
  enriched: EnrichedMeetingSummary,
  checkedSet: ReadonlySet<number>,
): string {
  if (recipe === 'telegram') {
    return formatTelegramDigest(title, enriched, checkedSet);
  }
  if (recipe === 'followup') {
    const lines: string[] = [
      `Тема: Итоги встречи «${title}»`,
      '',
      'Коллеги, привет!',
      'Делюсь краткими итогами нашего созвона:',
      '',
      enriched.executive_summary,
      '',
    ];
    if (enriched.decisions_detailed.length > 0) {
      lines.push('Ключевые решения:');
      for (const d of enriched.decisions_detailed) {
        lines.push(`— ${d.text}${d.owner ? ` (${d.owner})` : ''}`);
      }
      lines.push('');
    }
    if (enriched.action_plan.length > 0) {
      lines.push('Следующие шаги:');
      enriched.action_plan.forEach((a, idx) => {
        const done = checkedSet.has(idx) ? '[готово] ' : '';
        const due = a.due_hint ? ` · срок: ${a.due_hint}` : '';
        lines.push(`— ${done}${a.owner || 'Команда'}: ${a.task}${due}`);
      });
      lines.push('');
    }
    if (enriched.open_questions.length > 0) {
      lines.push('Осталось уточнить:');
      for (const q of enriched.open_questions) lines.push(`— ${q}`);
      lines.push('');
    }
    lines.push('Если что-то упустил — дополните в ответном письме.');
    return lines.join('\n');
  }
  if (recipe === 'tracker') {
    if (enriched.action_plan.length === 0) {
      return `# Задачи по встрече «${title}»\n\nЯвных задач не выделено.`;
    }
    return [
      `# Задачи по встрече «${title}»`,
      '',
      ...enriched.action_plan.map((item, idx) => {
        const box = checkedSet.has(idx) ? 'x' : ' ';
        const due = item.due_hint ? ` | Срок: ${item.due_hint}` : '';
        return `- [${box}] **${item.task}** — Исполнитель: @${item.owner || 'Команда'} | Приоритет: ${priorityMeta(item.priority).label}${due}`;
      }),
    ].join('\n');
  }
  // risks
  const riskLines: string[] = [`# Риски и открытые вопросы: ${title}`, ''];
  const highTasks = enriched.action_plan.filter(
    (t) => t.priority === 'critical' || t.priority === 'high',
  );
  if (highTasks.length > 0) {
    riskLines.push('## Критичные и срочные задачи');
    for (const t of highTasks) {
      riskLines.push(`- [${priorityMeta(t.priority).label}] ${t.owner || 'Команда'}: ${t.task}${t.due_hint ? ` (${t.due_hint})` : ''}`);
    }
    riskLines.push('');
  }
  if (enriched.open_questions.length > 0) {
    riskLines.push('## Нерешённые вопросы');
    for (const q of enriched.open_questions) riskLines.push(`- ${q}`);
    riskLines.push('');
  }
  if (highTasks.length === 0 && enriched.open_questions.length === 0) {
    riskLines.push('Явных рисков и блокеров по итогам встречи не зафиксировано.');
  }
  return riskLines.join('\n');
}

export function AiBriefingView({
  meetingId,
  meetingTitle,
  meetingStartedAt,
  participants = [],
  isActiveMeeting = false,
  summary,
  utterances,
  screens = [],
  generating,
  error,
  onGenerate,
  onJumpToUtterance,
  onSelectScreenFrame,
  onOpenAiKeySettings,
  onCheckedTasksChange,
  onFeedback,
}: AiBriefingViewProps) {
  const [templateId, setTemplateId] = useState<BriefingTemplateId>('universal');
  const [checkedTasks, setCheckedTasks] = useState<Set<number>>(() => loadActionChecks(meetingId));
  const [catchUpOpen, setCatchUpOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [brokenFrames, setBrokenFrames] = useState<Record<string, boolean>>({});
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setCheckedTasks(loadActionChecks(meetingId));
    setCatchUpOpen(false);
    setBrokenFrames({});
  }, [meetingId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const triggerCopyFeedback = (key: string, msg: string) => {
    setCopiedKey(key);
    onFeedback?.(msg);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  };

  const toggleTask = (idx: number) => {
    const next = new Set(checkedTasks);
    if (next.has(idx)) next.delete(idx);
    else next.add(idx);
    saveActionChecks(meetingId, next);
    setCheckedTasks(next);
    onCheckedTasksChange?.(next);
  };

  const enrichedSummary = useMemo<EnrichedMeetingSummary | null>(() => {
    if (summary) return enrichMeetingSummary(summary, utterances);
    if (utterances.length >= 2) {
      return deriveLiveNotesFromUtterances(meetingId, utterances, screens);
    }
    return null;
  }, [summary, utterances, meetingId, screens]);

  const isLiveDraft = Boolean(!summary && enrichedSummary);
  const catchUp = useMemo(() => buildCatchUpSummary(utterances, 5), [utterances]);
  const uniqueSlides = useMemo(() => screens.filter((s) => !s.is_revisit), [screens]);
  const activeTemplate = useMemo(
    () => BRIEFING_TEMPLATES.find((t) => t.id === templateId) ?? BRIEFING_TEMPLATES[0],
    [templateId],
  );

  const utteranceTimeById = useMemo(() => {
    const map = new Map<number, number>();
    for (const u of utterances) map.set(u.id, u.start_ms);
    return map;
  }, [utterances]);

  const handleQuickExport = async (fmt: 'markdown' | 'notion' | 'telegram' | 'html') => {
    if (!enrichedSummary) return;
    if (fmt === 'html') {
      const html = formatStandaloneHtmlReport(
        meetingTitle,
        enrichedSummary,
        utterances,
        screens,
        checkedTasks,
      );
      downloadHtmlFile(`callega-${meetingId}`, html);
      triggerCopyFeedback('html', 'Скачан HTML-отчёт');
      return;
    }
    const text =
      fmt === 'markdown'
        ? formatSummaryBriefingMarkdown(meetingTitle, enrichedSummary, checkedTasks)
        : fmt === 'notion'
          ? formatNotionBriefing(meetingTitle, enrichedSummary, utterances, checkedTasks)
          : formatTelegramDigest(meetingTitle, enrichedSummary, checkedTasks);
    const ok = await copyTextUniversal(text);
    if (ok) {
      const label =
        fmt === 'markdown'
          ? 'Markdown скопирован'
          : fmt === 'notion'
            ? 'Скопировано для Notion'
            : 'Дайджест для Telegram скопирован';
      triggerCopyFeedback(fmt, label);
    } else {
      onFeedback?.('Не удалось скопировать в буфер обмена');
    }
  };

  const handleRecipe = async (recipeId: RecipeId) => {
    if (!enrichedSummary) return;
    const text = buildRecipeOutput(recipeId, meetingTitle, enrichedSummary, checkedTasks);
    const ok = await copyTextUniversal(text);
    if (ok) {
      const label = RECIPES.find((r) => r.id === recipeId)?.label ?? 'Шаблон';
      triggerCopyFeedback(`recipe:${recipeId}`, `${label} — скопировано`);
    } else {
      onFeedback?.('Не удалось скопировать в буфер обмена');
    }
  };

  const handleCopyQuote = async (idx: number, speaker: string, text: string, startMs: number) => {
    const ok = await copyTextUniversal(`«${text}» — ${speaker} [${formatClock(startMs)}]`);
    if (ok) {
      triggerCopyFeedback(`quote:${idx}`, 'Цитата скопирована');
    } else {
      onFeedback?.('Не удалось скопировать цитату');
    }
  };

  // Full skeleton ONLY when generating and nothing to show yet (FE-037)
  if (generating && !enrichedSummary) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-4 py-12">
        <div className="v2-card flex w-full max-w-[440px] flex-col items-center gap-3 px-6 py-8 text-center">
          <div
            className="inline-grid h-11 w-11 place-items-center rounded-[12px]"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              boxShadow: 'var(--ring-std)',
              color: 'var(--text-primary)',
            }}
          >
            <Loader2 className="h-5 w-5 animate-spin" />
          </div>
          <div className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
            Собираем AI-сводку по встрече…
          </div>
          <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            Анализируем расшифровку и захваченные слайды, выделяем главы, решения и задачи.
          </p>
        </div>
      </div>
    );
  }

  if (!enrichedSummary) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-4 py-12">
        <div className="v2-card flex w-full max-w-[480px] flex-col items-center gap-3.5 px-6 py-8 text-center">
          <div
            className="inline-grid h-11 w-11 place-items-center rounded-[12px]"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              boxShadow: 'var(--ring-std)',
              color: 'var(--text-primary)',
            }}
          >
            <Sparkles className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <div className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              AI-сводка встречи
            </div>
            <p
              className="mt-1 text-[13px] leading-relaxed"
              style={{ color: 'var(--text-secondary)' }}
            >
              {isActiveMeeting
                ? 'Как только появятся первые реплики, здесь автоматически начнёт собираться живой конспект встречи.'
                : 'Соберите структурированный конспект: главное, главы с таймкодами, решения, задачи и открытые вопросы.'}
            </p>
          </div>
          {error && (
            <div
              role="alert"
              className="flex w-full items-center gap-2 rounded-[9px] px-3 py-2 text-left text-xs"
              style={{
                backgroundColor: 'var(--status-danger-bg)',
                color: 'var(--status-danger-text)',
                boxShadow: '0 0 0 1px var(--status-danger-border)',
              }}
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          <button
            type="button"
            onClick={onGenerate}
            disabled={generating}
            className="btn-primary inline-flex min-h-[40px] items-center gap-1.5 px-4 text-[13px]"
          >
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            Сформировать AI-сводку
          </button>
        </div>
      </div>
    );
  }

  const isLlm = summary?.source === 'llm';
  const isOffline = Boolean(summary && !isLlm);
  const completedWork = (enrichedSummary.completed_work ?? []).filter((c) => c.trim().length > 0);
  const actionPlan = enrichedSummary.action_plan ?? [];
  const openQuestions = (enrichedSummary.open_questions ?? []).filter((q) => q.trim().length > 0);
  const completedTasksCount = actionPlan.reduce(
    (acc, _, idx) => acc + (checkedTasks.has(idx) ? 1 : 0),
    0,
  );
  const generatedLabel = formatTimestamp(enrichedSummary.generated_at);
  const startedLabel = formatTimestamp(meetingStartedAt);

  return (
    <div className="relative flex-1 overflow-y-auto px-4 py-5 sm:px-7">
      {/* Non-destructive regeneration progress bar (FE-037) */}
      {generating && (
        <div className="sticky top-0 z-10 mb-3">
          <div className="v3-progress-track">
            <div className="v3-progress-fill" data-indeterminate="true" style={{ width: '42%' }} />
          </div>
        </div>
      )}

      <article
        className={`mx-auto flex w-full max-w-[740px] flex-col gap-6 transition-opacity ${
          generating ? 'opacity-70' : 'opacity-100'
        }`}
      >
        {/* Editorial Header + 1-click Export Bar */}
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {isLiveDraft ? (
                <span
                  className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-medium"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    color: 'var(--text-primary)',
                    border: '1px solid var(--border-strong)',
                  }}
                >
                  <span
                    className="v2-dot animate-pulse"
                    style={{ width: 6, height: 6, backgroundColor: 'var(--status-live-dot)' }}
                    aria-hidden="true"
                  />
                  Живой черновик конспекта
                </span>
              ) : isLlm ? (
                <span
                  className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-medium"
                  style={{
                    backgroundColor: 'var(--status-live-bg)',
                    color: 'var(--status-live-text)',
                    border: '1px solid var(--status-live-border)',
                  }}
                >
                  <Sparkles className="h-3 w-3" aria-hidden="true" />
                  AI-сводка · {summary?.model || 'LLM'}
                </span>
              ) : (
                <>
                  <span
                    className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-medium"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      color: 'var(--text-secondary)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    Локальный разбор
                  </span>
                  <button
                    type="button"
                    onClick={onOpenAiKeySettings}
                    className="btn-secondary inline-flex h-7 items-center gap-1.5 px-2.5 text-[11.5px]"
                  >
                    <KeyRound className="h-3 w-3" />
                    Настроить AI-ключ
                  </button>
                </>
              )}

              {generatedLabel && (
                <span
                  className="font-mono-tabular text-[11.5px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {generatedLabel}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={onGenerate}
                disabled={generating}
                className={
                  isLiveDraft
                    ? 'btn-primary inline-flex h-8 items-center gap-1.5 px-3 text-[12px]'
                    : 'btn-secondary inline-flex h-8 items-center gap-1.5 px-2.5 text-[12px]'
                }
              >
                {isLiveDraft ? (
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <RefreshCw className={`h-3.5 w-3.5 ${generating ? 'animate-spin' : ''}`} />
                )}
                {generating
                  ? 'Собираем…'
                  : isLiveDraft
                    ? 'Сформировать AI-сводку'
                    : 'Пересобрать'}
              </button>
              <ExportShareMenu
                title={meetingTitle}
                filename={`callega-briefing-${meetingId}`}
                utterances={utterances}
                summary={enrichedSummary}
                screens={screens}
                checkedTaskIndices={checkedTasks}
                compact
                onFeedback={onFeedback}
              />
            </div>
          </div>

          {/* 1-click Export Bar: Markdown / Notion / Telegram / HTML */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
              Экспорт:
            </span>
            {(
              [
                { id: 'markdown', label: 'Markdown', icon: FileText },
                { id: 'notion', label: 'Notion', icon: Copy },
                { id: 'telegram', label: 'Telegram', icon: Send },
                { id: 'html', label: 'HTML', icon: Download },
              ] as const
            ).map((btn) => {
              const Icon = btn.icon;
              const isDone = copiedKey === btn.id;
              return (
                <button
                  key={btn.id}
                  type="button"
                  onClick={() => void handleQuickExport(btn.id)}
                  className="btn-secondary inline-flex h-8 items-center gap-1.5 px-2.5 text-[12px]"
                >
                  {isDone ? (
                    <Check className="h-3.5 w-3.5" style={{ color: 'var(--status-live-dot)' }} />
                  ) : (
                    <Icon className="h-3.5 w-3.5" />
                  )}
                  {isDone ? 'Готово' : btn.label}
                </button>
              );
            })}
          </div>

          {/* Template Selector (6 presets) */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
              Формат:
            </span>
            {BRIEFING_TEMPLATES.map((tpl) => {
              const active = tpl.id === templateId;
              return (
                <button
                  key={tpl.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTemplateId(tpl.id)}
                  className="cursor-pointer rounded-full px-2.5 py-1 text-[11.5px] transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--accent)' : 'var(--bg-surface)',
                    color: active ? 'var(--accent-fg)' : 'var(--text-secondary)',
                    border: `1px solid ${active ? 'transparent' : 'var(--border-subtle)'}`,
                    fontWeight: active ? 500 : 400,
                  }}
                >
                  {tpl.label}
                </button>
              );
            })}
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-[10px] px-3.5 py-2.5 text-xs"
            style={{
              backgroundColor: 'var(--status-danger-bg)',
              color: 'var(--status-danger-text)',
              boxShadow: '0 0 0 1px var(--status-danger-border)',
            }}
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {isOffline && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] px-3.5 py-2.5 text-[12.5px]"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            <span>
              Собрано локально без облачной LLM. Подключите AI-ключ для более глубокого анализа.
            </span>
            <button
              type="button"
              onClick={onOpenAiKeySettings}
              className="cursor-pointer border-0 bg-transparent text-[12.5px] font-medium underline underline-offset-4"
              style={{ color: 'var(--text-primary)' }}
            >
              Настроить
            </button>
          </div>
        )}

        {/* Collapsible Catch-up Card: «Что я пропустил? (5 мин)» */}
        {catchUp && (
          <section
            className="rounded-[12px] px-4 py-3"
            style={{
              backgroundColor: 'var(--bg-panel)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <button
              type="button"
              aria-expanded={catchUpOpen}
              onClick={() => setCatchUpOpen((v) => !v)}
              className="flex w-full cursor-pointer items-center justify-between gap-2 border-0 bg-transparent p-0 text-left"
            >
              <span
                className="inline-flex items-center gap-2 text-[13px] font-medium"
                style={{ color: 'var(--text-primary)' }}
              >
                <Clock className="h-3.5 w-3.5" style={{ color: 'var(--text-secondary)' }} />
                Что я пропустил? (последние 5 мин)
                <span
                  className="font-mono-tabular text-[11.5px] font-normal"
                  style={{ color: 'var(--text-muted)' }}
                >
                  · {catchUp.utteranceCount} репл.
                </span>
              </span>
              {catchUpOpen ? (
                <ChevronUp className="h-4 w-4" style={{ color: 'var(--text-muted)' }} />
              ) : (
                <ChevronDown className="h-4 w-4" style={{ color: 'var(--text-muted)' }} />
              )}
            </button>

            {catchUpOpen && (
              <div className="mt-3 flex flex-col gap-2.5 border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
                {catchUp.activeSpeakers.length > 0 && (
                  <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                    Говорили: {catchUp.activeSpeakers.join(', ')}
                  </div>
                )}
                {[...catchUp.decisions, ...catchUp.keyPoints, ...catchUp.questions].map((pt, i) => (
                  <div key={`${pt.utteranceId}-${i}`} className="flex items-start justify-between gap-2.5 text-[13px]">
                    <div className="min-w-0 leading-relaxed" style={{ color: 'var(--text-body)' }}>
                      <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                        {pt.speaker}:
                      </span>{' '}
                      {pt.text}
                    </div>
                    {onJumpToUtterance && (
                      <button
                        type="button"
                        onClick={() => onJumpToUtterance(pt.utteranceId, pt.startMs)}
                        className="font-mono-tabular shrink-0 cursor-pointer rounded-[6px] px-1.5 py-0.5 text-[11px] transition-colors hover:bg-[var(--bg-hover)]"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          color: 'var(--text-secondary)',
                          border: '1px solid var(--border-subtle)',
                        }}
                        title="Перейти к реплике в расшифровке"
                      >
                        {formatClock(pt.startMs)}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* 1. Executive TL;DR */}
        <section
          className="rounded-[14px] px-5 py-4"
          style={{
            backgroundColor: 'var(--bg-panel)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2
              className="text-[11px] font-semibold uppercase tracking-[0.08em]"
              style={{ color: 'var(--text-muted)' }}
            >
              {activeTemplate.tldrTitle}
            </h2>
            {(startedLabel || participants.length > 0) && (
              <span className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                {[startedLabel, participants.length > 0 ? `${participants.length} уч.` : '']
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
          </div>
          <p
            className="text-[14.5px] leading-[1.68]"
            style={{ color: 'var(--text-primary)' }}
          >
            {enrichedSummary.executive_summary}
          </p>
        </section>

        {/* 2. Clickable Chapters with [MM:SS] pills */}
        {enrichedSummary.chapters.length > 0 && (
          <section
            className="flex flex-col gap-3 border-t pt-5"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <h3
              className="text-[11px] font-semibold uppercase tracking-[0.08em]"
              style={{ color: 'var(--text-muted)' }}
            >
              {activeTemplate.chaptersTitle}
            </h3>
            <div className="flex flex-col gap-2.5">
              {enrichedSummary.chapters.map((ch, idx) => {
                const canJump = Boolean(onJumpToUtterance && ch.source_utterance_id != null);
                return (
                  <div key={`${ch.title}-${idx}`} className="flex items-start gap-3">
                    <button
                      type="button"
                      disabled={!canJump}
                      onClick={() => {
                        if (ch.source_utterance_id != null) {
                          onJumpToUtterance?.(ch.source_utterance_id, ch.start_ms);
                        }
                      }}
                      className="font-mono-tabular mt-0.5 inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-[6px] px-2 py-0.5 text-[11px] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:opacity-75"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        color: 'var(--text-secondary)',
                        border: '1px solid var(--border-subtle)',
                      }}
                      title={canJump ? 'Перейти к этому фрагменту расшифровки' : undefined}
                    >
                      {formatClock(ch.start_ms)}
                      {canJump && <ArrowUpRight className="h-2.5 w-2.5" />}
                    </button>
                    <div className="min-w-0 flex-1">
                      <div
                        className="text-[13.5px] font-medium leading-snug"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {ch.title}
                      </div>
                      {ch.summary && (
                        <p
                          className="mt-0.5 text-[12.5px] leading-relaxed"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {ch.summary}
                        </p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Completed work (prominent for Standup or whenever present) */}
        {completedWork.length > 0 && (
          <section
            className="flex flex-col gap-2.5 border-t pt-5"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <h3
              className="text-[11px] font-semibold uppercase tracking-[0.08em]"
              style={{ color: 'var(--text-muted)' }}
            >
              Что уже сделано
            </h3>
            <ul className="flex flex-col gap-2">
              {completedWork.map((item, idx) => (
                <li
                  key={idx}
                  className="flex items-start gap-2.5 text-[13.5px] leading-relaxed"
                  style={{ color: 'var(--text-body)' }}
                >
                  <Check
                    className="mt-1 h-3.5 w-3.5 shrink-0"
                    style={{ color: 'var(--status-live-dot)' }}
                  />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* 3. Decisions with speaker & source link */}
        {enrichedSummary.decisions_detailed.length > 0 && (
          <section
            className="flex flex-col gap-3 border-t pt-5"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <h3
              className="text-[11px] font-semibold uppercase tracking-[0.08em]"
              style={{ color: 'var(--text-muted)' }}
            >
              {activeTemplate.decisionsTitle}
            </h3>
            <ul className="flex flex-col gap-2.5">
              {enrichedSummary.decisions_detailed.map((d, idx) => {
                const ts =
                  d.source_utterance_id != null
                    ? utteranceTimeById.get(d.source_utterance_id)
                    : undefined;
                return (
                  <li
                    key={idx}
                    className="flex items-start justify-between gap-3 text-[13.5px] leading-relaxed"
                    style={{ color: 'var(--text-body)' }}
                  >
                    <div className="flex min-w-0 items-start gap-2.5">
                      <span
                        className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: 'var(--text-primary)' }}
                        aria-hidden="true"
                      />
                      <div className="min-w-0">
                        <span>{d.text}</span>
                        {d.owner && (
                          <span
                            className="ml-2 inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              color: 'var(--text-secondary)',
                              border: '1px solid var(--border-subtle)',
                            }}
                          >
                            {d.owner}
                          </span>
                        )}
                      </div>
                    </div>
                    {onJumpToUtterance && d.source_utterance_id != null && (
                      <button
                        type="button"
                        onClick={() => onJumpToUtterance(d.source_utterance_id!, ts)}
                        className="font-mono-tabular inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-[6px] px-2 py-0.5 text-[11px] transition-colors hover:bg-[var(--bg-hover)]"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          color: 'var(--text-secondary)',
                          border: '1px solid var(--border-subtle)',
                        }}
                        title="Перейти к источнику в расшифровке"
                      >
                        <ArrowUpRight className="h-3 w-3" />
                        {ts != null ? formatClock(ts) : 'Реплика'}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {/* 4. Interactive Action Plan with persistent squircle checkboxes */}
        {actionPlan.length > 0 && (
          <section
            className="flex flex-col gap-3 border-t pt-5"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <div className="flex items-center justify-between gap-2">
              <h3
                className="text-[11px] font-semibold uppercase tracking-[0.08em]"
                style={{ color: 'var(--text-muted)' }}
              >
                {activeTemplate.actionsTitle}
              </h3>
              <span
                className="font-mono-tabular rounded-full px-2.5 py-0.5 text-[11px]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  color: 'var(--text-secondary)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                {completedTasksCount} / {actionPlan.length} готово
              </span>
            </div>

            <div className="flex flex-col gap-2">
              {actionPlan.map((item, idx) => {
                const done = checkedTasks.has(idx);
                const prio = priorityMeta(item.priority);
                const ts =
                  item.source_utterance_id != null
                    ? utteranceTimeById.get(item.source_utterance_id)
                    : undefined;
                return (
                  <div
                    key={idx}
                    className="flex items-start gap-3 rounded-[10px] px-3 py-2.5 transition-colors"
                    style={{
                      backgroundColor: done ? 'transparent' : 'var(--bg-panel)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={done}
                      aria-label={`Отметить задачу: ${item.task}`}
                      onClick={() => toggleTask(idx)}
                      className="mt-0.5 inline-grid h-5 w-5 shrink-0 cursor-pointer place-items-center rounded-[6px] transition-colors"
                      style={{
                        backgroundColor: done ? 'var(--accent)' : 'transparent',
                        color: done ? 'var(--accent-fg)' : 'transparent',
                        border: `1.5px solid ${done ? 'var(--accent)' : 'var(--border-strong)'}`,
                      }}
                    >
                      {done && <Check className="h-3 w-3 stroke-[2.5]" />}
                    </button>

                    <div className="min-w-0 flex-1">
                      <div
                        className={`text-[13.5px] leading-snug ${done ? 'line-through opacity-55' : ''}`}
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {item.task}
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        <span
                          className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                          style={{
                            backgroundColor: 'var(--bg-surface)',
                            color: 'var(--text-primary)',
                            border: '1px solid var(--border-subtle)',
                          }}
                        >
                          @{item.owner || 'Команда'}
                        </span>
                        {item.due_hint && (
                          <span
                            className="font-mono-tabular text-[11px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {item.due_hint}
                          </span>
                        )}
                        <span
                          className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                          style={{
                            backgroundColor: prio.bg,
                            color: prio.color,
                            border: `1px solid ${prio.border}`,
                          }}
                        >
                          {prio.label}
                        </span>
                        {onJumpToUtterance && item.source_utterance_id != null && (
                          <button
                            type="button"
                            onClick={() => onJumpToUtterance(item.source_utterance_id!, ts)}
                            className="font-mono-tabular inline-flex cursor-pointer items-center gap-0.5 rounded-[6px] px-1.5 py-0.5 text-[11px] transition-colors hover:bg-[var(--bg-hover)]"
                            style={{
                              backgroundColor: 'var(--bg-surface)',
                              color: 'var(--text-secondary)',
                              border: '1px solid var(--border-subtle)',
                            }}
                            title="Перейти к реплике в расшифровке"
                          >
                            <ArrowUpRight className="h-2.5 w-2.5" />
                            {ts != null ? formatClock(ts) : 'К реплике'}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* 5. Notable Quotes with 1-click copy */}
        {enrichedSummary.notable_quotes.length > 0 && (
          <section
            className="flex flex-col gap-3 border-t pt-5"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <h3
              className="text-[11px] font-semibold uppercase tracking-[0.08em]"
              style={{ color: 'var(--text-muted)' }}
            >
              Дословные цитаты
            </h3>
            <div className="flex flex-col gap-2.5">
              {enrichedSummary.notable_quotes.map((q, idx) => (
                <blockquote
                  key={idx}
                  className="m-0 flex flex-col gap-1.5 rounded-r-[10px] border-l-2 py-2 pl-4 pr-3"
                  style={{
                    borderLeftColor: 'var(--border-accent)',
                    backgroundColor: 'var(--bg-panel)',
                  }}
                >
                  <p
                    className="text-[13.5px] italic leading-relaxed"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    «{q.text}»
                  </p>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                    <span
                      className="inline-flex items-center gap-1.5"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <Quote className="h-3 w-3" aria-hidden="true" />
                      <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
                        {q.speaker}
                      </span>
                      {onJumpToUtterance && q.source_utterance_id != null ? (
                        <button
                          type="button"
                          onClick={() => onJumpToUtterance(q.source_utterance_id!, q.start_ms)}
                          className="font-mono-tabular cursor-pointer border-0 bg-transparent p-0 text-[11px] underline-offset-2 hover:underline"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          [{formatClock(q.start_ms)}]
                        </button>
                      ) : (
                        <span className="font-mono-tabular">[{formatClock(q.start_ms)}]</span>
                      )}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopyQuote(idx, q.speaker, q.text, q.start_ms)}
                      className="btn-ghost inline-flex h-7 items-center gap-1 px-2 text-[11px]"
                    >
                      {copiedKey === `quote:${idx}` ? (
                        <Check className="h-3 w-3" style={{ color: 'var(--status-live-dot)' }} />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                      {copiedKey === `quote:${idx}` ? 'Скопировано' : 'Копировать'}
                    </button>
                  </div>
                </blockquote>
              ))}
            </div>
          </section>
        )}

        {/* 6. Slide Filmstrip (!is_revisit) */}
        {uniqueSlides.length > 0 && (
          <section
            className="flex flex-col gap-3 border-t pt-5"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <h3
              className="text-[11px] font-semibold uppercase tracking-[0.08em]"
              style={{ color: 'var(--text-muted)' }}
            >
              Кинолента слайдов · {uniqueSlides.length}
            </h3>
            <div className="flex gap-3 overflow-x-auto pb-1">
              {uniqueSlides.map((frame) => {
                const showImg =
                  isRenderableImageSrc(frame.file_path) && !brokenFrames[frame.frame_id];
                return (
                  <button
                    key={frame.frame_id}
                    type="button"
                    onClick={() => onSelectScreenFrame?.(frame)}
                    className="flex w-[210px] shrink-0 cursor-pointer flex-col overflow-hidden rounded-[10px] p-0 text-left transition-colors hover:border-[var(--border-strong)]"
                    style={{
                      backgroundColor: 'var(--bg-panel)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <div
                      className="flex h-[108px] w-full items-center justify-center overflow-hidden"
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
                          className="flex flex-col items-center gap-1 text-[11px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <Monitor className="h-4 w-4" />
                          <span>Превью недоступно</span>
                        </div>
                      )}
                    </div>
                    <div className="flex flex-col gap-0.5 px-2.5 py-2">
                      <span
                        className="truncate text-[11.5px] font-medium"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {frame.presenter || 'Экран'}
                      </span>
                      <span
                        className="line-clamp-2 text-[11px] leading-snug"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {frame.digest_text || `${frame.width}×${frame.height}`}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* 7. Open Questions */}
        {openQuestions.length > 0 && (
          <section
            className="flex flex-col gap-2.5 border-t pt-5"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <h3
              className="text-[11px] font-semibold uppercase tracking-[0.08em]"
              style={{ color: 'var(--text-muted)' }}
            >
              {activeTemplate.questionsTitle}
            </h3>
            <ul className="flex flex-col gap-2">
              {openQuestions.map((q, idx) => (
                <li
                  key={idx}
                  className="flex items-start gap-2.5 text-[13.5px] leading-relaxed"
                  style={{ color: 'var(--text-body)' }}
                >
                  <HelpCircle
                    className="mt-0.5 h-4 w-4 shrink-0"
                    style={{ color: 'var(--text-muted)' }}
                  />
                  <span>{q}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* 8. 1-Click Recipes Bar */}
        <section
          className="flex flex-col gap-2.5 border-t pt-5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div
            className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.08em]"
            style={{ color: 'var(--text-muted)' }}
          >
            <Wand2 className="h-3.5 w-3.5" aria-hidden="true" />
            Быстрые рецепты (копировать в 1 клик)
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {RECIPES.map((r) => {
              const done = copiedKey === `recipe:${r.id}`;
              return (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => void handleRecipe(r.id)}
                  className="btn-secondary inline-flex h-8 items-center gap-1.5 px-3 text-[12px]"
                >
                  {done ? (
                    <Check className="h-3.5 w-3.5" style={{ color: 'var(--status-live-dot)' }} />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {done ? 'Скопировано' : r.label}
                </button>
              );
            })}
          </div>
        </section>
      </article>
    </div>
  );
}
