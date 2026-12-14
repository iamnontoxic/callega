import { useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  HelpCircle,
  KeyRound,
  Loader2,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import type { MeetingSummary, Priority, Utterance } from '../api/types';
import { copyTextUniversal } from '../api/tauriBridge';
import { formatSummaryBriefingMarkdown } from '../utils/exportShare';
import { ExportShareMenu } from './ExportShareMenu';

interface AiBriefingViewProps {
  meetingId: string;
  meetingTitle: string;
  summary: MeetingSummary | null;
  utterances: Utterance[];
  generating: boolean;
  error?: string | null;
  onGenerate: () => void;
  onOpenAiKeySettings: () => void;
  onFeedback?: (msg: string) => void;
}

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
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

export function AiBriefingView({
  meetingId,
  meetingTitle,
  summary,
  utterances,
  generating,
  error,
  onGenerate,
  onOpenAiKeySettings,
  onFeedback,
}: AiBriefingViewProps) {
  const [copiedReport, setCopiedReport] = useState(false);

  const handleCopyReport = async () => {
    if (!summary) return;
    const md = formatSummaryBriefingMarkdown(meetingTitle, summary);
    const ok = await copyTextUniversal(md);
    if (ok) {
      setCopiedReport(true);
      onFeedback?.('Отчёт скопирован в буфер');
      window.setTimeout(() => setCopiedReport(false), 1800);
    }
  };

  if (generating) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-4 py-12">
        <div
          className="v2-card flex w-full max-w-[440px] flex-col items-center gap-3 px-6 py-8 text-center"
        >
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
            Собираем AI-брифинг по созвону…
          </div>
          <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            Анализируем расшифровку и захваченные кадры экрана, выделяем ключевые темы, решения и
            задачи.
          </p>
        </div>
      </div>
    );
  }

  if (!summary) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-4 py-12">
        <div
          className="v2-card flex w-full max-w-[480px] flex-col items-center gap-3.5 px-6 py-8 text-center"
        >
          <div
            className="inline-grid h-11 w-11 place-items-center rounded-[12px]"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              boxShadow: 'var(--ring-std)',
              color: 'var(--text-primary)',
            }}
          >
            <Sparkles className="h-5 w-5" />
          </div>
          <div>
            <div className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              AI-брифинг встречи
            </div>
            <p
              className="mt-1 text-[12.5px] leading-relaxed"
              style={{ color: 'var(--text-secondary)' }}
            >
              Получите структурированный отчёт по созвону: главное, темы, выполненные работы,
              принятые решения, задачи с ответственными и открытые вопросы.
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
            className="btn-primary inline-flex h-9 items-center gap-1.5 px-4 text-[13px]"
          >
            <Sparkles className="h-3.5 w-3.5" />
            Сформировать AI-сводку
          </button>
        </div>
      </div>
    );
  }

  const isLlm = summary.source === 'llm';
  const isOffline = !isLlm;
  const keyTopics = (summary.key_topics ?? []).filter((t) => t.trim().length > 0);
  const completedWork = (summary.completed_work ?? []).filter((c) => c.trim().length > 0);
  const keyDecisions = (summary.key_decisions ?? []).filter((d) => d.trim().length > 0);
  const actionPlan = summary.action_plan ?? [];
  const openQuestions = (summary.open_questions ?? []).filter((q) => q.trim().length > 0);
  const generatedLabel = formatTimestamp(summary.generated_at);

  return (
    <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-7">
      <div className="mx-auto flex w-full max-w-[780px] flex-col gap-4">
        {/* Top bar */}
        <div
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-[12px] px-3.5 py-2.5"
          style={{
            backgroundColor: 'var(--bg-panel)',
            boxShadow: 'var(--ring-subtle), var(--inset-top)',
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            {isLlm ? (
              <span
                className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-medium"
                style={{
                  backgroundColor: 'var(--status-live-bg)',
                  color: 'var(--status-live-text)',
                  border: '1px solid var(--status-live-border)',
                }}
              >
                <span
                  className="v2-dot"
                  style={{ backgroundColor: 'var(--status-live-dot)' }}
                  aria-hidden="true"
                />
                AI · {summary.model || 'LLM'}
              </span>
            ) : (
              <>
                <span
                  className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-medium"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    color: 'var(--text-secondary)',
                    boxShadow: 'var(--ring-subtle)',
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
              className="btn-secondary inline-flex h-8 items-center gap-1.5 px-2.5 text-[12px]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${generating ? 'animate-spin' : ''}`} />
              Обновить
            </button>
            <button
              type="button"
              onClick={() => void handleCopyReport()}
              className="btn-secondary inline-flex h-8 items-center gap-1.5 px-2.5 text-[12px]"
            >
              {copiedReport ? (
                <>
                  <Check
                    className="h-3.5 w-3.5"
                    style={{ color: 'var(--status-live-dot)' }}
                  />
                  Скопировано
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  Копировать отчёт
                </>
              )}
            </button>
            <ExportShareMenu
              title={meetingTitle}
              filename={`callega-briefing-${meetingId}`}
              utterances={utterances}
              summary={summary}
              hideCopy
              onFeedback={onFeedback}
            />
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
            className="flex flex-wrap items-center justify-between gap-2 rounded-[11px] px-3.5 py-2.5 text-[12px]"
            style={{
              backgroundColor: 'var(--bg-surface)',
              boxShadow: 'var(--ring-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            <span>
              Сейчас используется базовый локальный разбор. Добавьте API-ключ OpenAI, OpenRouter
              или Ollama в настройках, чтобы получать глубокие AI-брифинги.
            </span>
          </div>
        )}

        {/* 1. Главное по созвону */}
        {summary.executive_summary?.trim() && (
          <section className="v2-card flex flex-col gap-2 p-4 sm:p-5">
            <h3
              className="text-[11px] font-semibold uppercase tracking-[0.08em]"
              style={{ color: 'var(--text-muted)' }}
            >
              Главное по созвону
            </h3>
            <p
              className="text-[13.5px] leading-[1.6]"
              style={{ color: 'var(--text-primary)' }}
            >
              {summary.executive_summary}
            </p>
          </section>
        )}

        {/* 2. Ключевые темы */}
        {keyTopics.length > 0 && (
          <section className="v2-card flex flex-col gap-2.5 p-4 sm:p-5">
            <h3
              className="text-[11px] font-semibold uppercase tracking-[0.08em]"
              style={{ color: 'var(--text-muted)' }}
            >
              Ключевые темы
            </h3>
            <div className="flex flex-wrap gap-2">
              {keyTopics.map((topic, idx) => (
                <span
                  key={idx}
                  className="rounded-[8px] px-2.5 py-1 text-[12.5px]"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    color: 'var(--text-body)',
                    boxShadow: 'var(--ring-subtle)',
                  }}
                >
                  {topic}
                </span>
              ))}
            </div>
          </section>
        )}

        {/* 3. Что сделано */}
        {completedWork.length > 0 && (
          <section className="v2-card flex flex-col gap-2.5 p-4 sm:p-5">
            <h3
              className="text-[11px] font-semibold uppercase tracking-[0.08em]"
              style={{ color: 'var(--text-muted)' }}
            >
              Что сделано
            </h3>
            <ul className="flex flex-col gap-2">
              {completedWork.map((item, idx) => (
                <li
                  key={idx}
                  className="flex items-start gap-2.5 text-[13px] leading-relaxed"
                  style={{ color: 'var(--text-body)' }}
                >
                  <CheckCircle2
                    className="mt-0.5 h-4 w-4 shrink-0"
                    style={{ color: 'var(--status-live-dot)' }}
                  />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* 4. Принятые решения */}
        {keyDecisions.length > 0 && (
          <section className="v2-card flex flex-col gap-2.5 p-4 sm:p-5">
            <h3
              className="text-[11px] font-semibold uppercase tracking-[0.08em]"
              style={{ color: 'var(--text-muted)' }}
            >
              Принятые решения
            </h3>
            <ol className="flex flex-col gap-2">
              {keyDecisions.map((decision, idx) => (
                <li
                  key={idx}
                  className="flex items-start gap-2.5 text-[13px] leading-relaxed"
                  style={{ color: 'var(--text-body)' }}
                >
                  <span
                    className="font-mono-tabular mt-0.5 inline-grid h-5 w-5 shrink-0 place-items-center rounded-[6px] text-[11px] font-medium"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      color: 'var(--text-secondary)',
                      boxShadow: 'var(--ring-subtle)',
                    }}
                  >
                    {idx + 1}
                  </span>
                  <span>{decision}</span>
                </li>
              ))}
            </ol>
          </section>
        )}

        {/* 5. Задачи и ответственные */}
        {actionPlan.length > 0 && (
          <section className="v2-card flex flex-col gap-2.5 p-4 sm:p-5">
            <h3
              className="text-[11px] font-semibold uppercase tracking-[0.08em]"
              style={{ color: 'var(--text-muted)' }}
            >
              Задачи и ответственные
            </h3>
            <div className="flex flex-col gap-2">
              {actionPlan.map((item, idx) => {
                const prio = priorityMeta(item.priority);
                return (
                  <div
                    key={idx}
                    className="flex flex-col justify-between gap-2 rounded-[10px] px-3.5 py-3 sm:flex-row sm:items-start"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      boxShadow: 'var(--ring-subtle), var(--inset-top)',
                    }}
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="rounded-[6px] px-2 py-0.5 text-[11.5px] font-medium"
                          style={{
                            backgroundColor: 'var(--bg-elevated)',
                            color: 'var(--text-primary)',
                            boxShadow: 'var(--ring-subtle)',
                          }}
                        >
                          {item.owner || 'Команда'}
                        </span>
                        {item.due_hint && (
                          <span
                            className="font-mono-tabular text-[11.5px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            · {item.due_hint}
                          </span>
                        )}
                      </div>
                      <div
                        className="text-[13px] leading-snug"
                        style={{ color: 'var(--text-body)' }}
                      >
                        {item.task}
                      </div>
                    </div>
                    <span
                      className="w-fit shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium"
                      style={{
                        backgroundColor: prio.bg,
                        color: prio.color,
                        border: `1px solid ${prio.border}`,
                      }}
                    >
                      {prio.label}
                    </span>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* 6. Открытые вопросы */}
        {openQuestions.length > 0 && (
          <section className="v2-card flex flex-col gap-2.5 p-4 sm:p-5">
            <h3
              className="text-[11px] font-semibold uppercase tracking-[0.08em]"
              style={{ color: 'var(--text-muted)' }}
            >
              Открытые вопросы
            </h3>
            <ul className="flex flex-col gap-2">
              {openQuestions.map((q, idx) => (
                <li
                  key={idx}
                  className="flex items-start gap-2.5 text-[13px] leading-relaxed"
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
      </div>
    </div>
  );
}
