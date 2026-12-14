import type { MeetingSummary, Utterance } from '../api/types';
import { copyTextUniversal } from '../api/tauriBridge';

export function formatClock(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '00:00';
  if (ms > 1_000_000_000_000) {
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleTimeString('ru-RU', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    }
  }
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const min = Math.floor((totalSec % 3600) / 60);
  const sec = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export function sortUtterancesChronologically(utterances: Utterance[]): Utterance[] {
  return [...utterances].sort((a, b) => {
    if (a.start_ms !== b.start_ms) return a.start_ms - b.start_ms;
    return a.seq - b.seq;
  });
}

export function formatTranscriptPlain(utterances: Utterance[]): string {
  return sortUtterancesChronologically(utterances)
    .map((u) => `[${formatClock(u.start_ms)}] ${u.speaker}: ${u.text}`)
    .join('\n');
}

function priorityRu(priority: string): string {
  switch (priority) {
    case 'critical':
      return 'критично';
    case 'high':
      return 'высокий';
    case 'medium':
      return 'средний';
    case 'low':
      return 'низкий';
    default:
      return priority;
  }
}

export function formatSummaryBriefingMarkdown(
  title: string,
  summary: MeetingSummary,
): string {
  const lines: string[] = [`# AI-брифинг: ${title}`, ''];
  const metaParts: string[] = [];
  if (summary.source === 'llm') {
    metaParts.push(`Источник: AI · ${summary.model || 'LLM'}`);
  } else if (summary.source === 'offline') {
    metaParts.push('Источник: Локальный разбор');
  }
  if (summary.generated_at) {
    const d = new Date(summary.generated_at);
    if (!Number.isNaN(d.getTime())) {
      metaParts.push(
        `Сформировано: ${d.toLocaleString('ru-RU', {
          day: '2-digit',
          month: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        })}`,
      );
    }
  }
  if (metaParts.length > 0) {
    lines.push(`_${metaParts.join(' · ')}_`, '');
  }

  if (summary.executive_summary?.trim()) {
    lines.push('## Главное по созвону', summary.executive_summary.trim(), '');
  }
  if (summary.key_topics && summary.key_topics.length > 0) {
    lines.push('## Ключевые темы');
    for (const topic of summary.key_topics) lines.push(`- ${topic}`);
    lines.push('');
  }
  if (summary.completed_work && summary.completed_work.length > 0) {
    lines.push('## Что сделано');
    for (const done of summary.completed_work) lines.push(`- [x] ${done}`);
    lines.push('');
  }
  if (summary.key_decisions.length > 0) {
    lines.push('## Принятые решения');
    for (const d of summary.key_decisions) lines.push(`- ${d}`);
    lines.push('');
  }
  if (summary.action_plan.length > 0) {
    lines.push('## Задачи и ответственные');
    for (const item of summary.action_plan) {
      const due = item.due_hint ? ` · срок: ${item.due_hint}` : '';
      const prio = item.priority ? ` [${priorityRu(item.priority)}]` : '';
      lines.push(`- [ ] **${item.owner || 'Команда'}**: ${item.task}${prio}${due}`);
    }
    lines.push('');
  }
  if (summary.open_questions.length > 0) {
    lines.push('## Открытые вопросы');
    for (const q of summary.open_questions) lines.push(`- ${q}`);
    lines.push('');
  }
  return lines.join('\n').trim() + '\n';
}

export function formatTranscriptMarkdown(
  title: string,
  utterances: Utterance[],
  summary?: MeetingSummary | null,
): string {
  const lines: string[] = [`# ${title}`, ''];
  if (summary) {
    lines.push('## Главное по созвону', summary.executive_summary, '');
    if (summary.key_topics && summary.key_topics.length > 0) {
      lines.push('### Ключевые темы');
      for (const topic of summary.key_topics) lines.push(`- ${topic}`);
      lines.push('');
    }
    if (summary.completed_work && summary.completed_work.length > 0) {
      lines.push('### Что сделано');
      for (const done of summary.completed_work) lines.push(`- [x] ${done}`);
      lines.push('');
    }
    if (summary.key_decisions.length > 0) {
      lines.push('### Принятые решения');
      for (const d of summary.key_decisions) lines.push(`- ${d}`);
      lines.push('');
    }
    if (summary.action_plan.length > 0) {
      lines.push('### Задачи и ответственные');
      for (const item of summary.action_plan) {
        const due = item.due_hint ? ` (${item.due_hint})` : '';
        lines.push(`- [ ] **${item.owner || 'Команда'}**: ${item.task}${due}`);
      }
      lines.push('');
    }
    if (summary.open_questions.length > 0) {
      lines.push('### Открытые вопросы');
      for (const q of summary.open_questions) lines.push(`- ${q}`);
      lines.push('');
    }
  }
  lines.push('## Расшифровка', '');
  for (const u of sortUtterancesChronologically(utterances)) {
    lines.push(`**[${formatClock(u.start_ms)}] ${u.speaker}:** ${u.text}`);
    lines.push('');
  }
  return lines.join('\n').trim() + '\n';
}

export function formatTranscriptAiPrompt(
  title: string,
  utterances: Utterance[],
  summary?: MeetingSummary | null,
): string {
  const md = formatTranscriptMarkdown(title, utterances, summary);
  return `Проанализируй расшифровку встречи «${title}». Выдели ключевые решения, задачи с ответственными и открытые вопросы.\n\n${md}`;
}

export function formatDictationAiPrompt(text: string): string {
  return `Обработай надиктованную заметку — исправь опечатки и структурируй смысл, сохранив тон:\n\n${text.trim()}`;
}

export function downloadMarkdownFile(filename: string, content: string): void {
  const safeName = filename
    .replace(/[^a-zA-Z0-9а-яА-ЯёЁ._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'callega-transcript';
  const finalName = safeName.endsWith('.md') ? safeName : `${safeName}.md`;
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = finalName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function canNativeShare(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.share === 'function';
}

export async function shareNativeText(title: string, text: string): Promise<boolean> {
  if (!canNativeShare()) return false;
  try {
    await navigator.share({ title, text });
    return true;
  } catch {
    return false;
  }
}

export async function openInChatGPT(fullPrompt: string): Promise<{ copied: boolean; truncatedInUrl: boolean }> {
  const copied = await copyTextUniversal(fullPrompt);
  const maxQueryChars = 1600;
  const truncatedInUrl = fullPrompt.length > maxQueryChars;
  const urlPrompt = truncatedInUrl
    ? `${fullPrompt.slice(0, maxQueryChars)}...\n\n[Полный текст скопирован в буфер обмена — нажмите Ctrl+V]`
    : fullPrompt;
  const url = `https://chatgpt.com/?q=${encodeURIComponent(urlPrompt)}`;
  window.open(url, '_blank', 'noopener,noreferrer');
  return { copied, truncatedInUrl };
}

export async function openInClaude(fullPrompt: string): Promise<{ copied: boolean }> {
  const copied = await copyTextUniversal(fullPrompt);
  window.open('https://claude.ai/new', '_blank', 'noopener,noreferrer');
  return { copied };
}
