import type { MeetingSummary, ScreenFrame, Utterance } from '../api/types';
import { copyTextUniversal } from '../api/tauriBridge';

export type BriefingExportFormat = 'markdown' | 'notion' | 'telegram' | 'html';

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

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
  checkedTaskIndices?: ReadonlySet<number>,
): string {
  const lines: string[] = [`# AI-сводка: ${title}`, ''];
  const metaParts: string[] = [];
  if (summary.source === 'llm') {
    metaParts.push(`Источник: AI · ${summary.model || 'LLM'}`);
  } else if (summary.source === 'live_draft') {
    metaParts.push('Источник: Живой черновик');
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
    lines.push('## Главное по встрече', summary.executive_summary.trim(), '');
  }
  if (summary.chapters && summary.chapters.length > 0) {
    lines.push('## Главы встречи');
    for (const ch of summary.chapters) {
      const ts = formatClock(ch.start_ms);
      const desc = ch.summary?.trim() ? ` — ${ch.summary.trim()}` : '';
      lines.push(`- **[${ts}] ${ch.title}**${desc}`);
    }
    lines.push('');
  } else if (summary.key_topics && summary.key_topics.length > 0) {
    lines.push('## Ключевые темы');
    for (const topic of summary.key_topics) lines.push(`- ${topic}`);
    lines.push('');
  }
  if (summary.completed_work && summary.completed_work.length > 0) {
    lines.push('## Что сделано');
    for (const done of summary.completed_work) lines.push(`- [x] ${done}`);
    lines.push('');
  }
  if (summary.decisions_detailed && summary.decisions_detailed.length > 0) {
    lines.push('## Принятые решения');
    for (const d of summary.decisions_detailed) {
      const owner = d.owner ? ` _(${d.owner})_` : '';
      lines.push(`- ${d.text}${owner}`);
    }
    lines.push('');
  } else if (summary.key_decisions.length > 0) {
    lines.push('## Принятые решения');
    for (const d of summary.key_decisions) lines.push(`- ${d}`);
    lines.push('');
  }
  if (summary.action_plan.length > 0) {
    lines.push('## План действий');
    summary.action_plan.forEach((item, idx) => {
      const mark = checkedTaskIndices?.has(idx) ? 'x' : ' ';
      const due = item.due_hint ? ` · срок: ${item.due_hint}` : '';
      const prio = item.priority ? ` [${priorityRu(item.priority)}]` : '';
      lines.push(`- [${mark}] **${item.owner || 'Команда'}**: ${item.task}${prio}${due}`);
    });
    lines.push('');
  }
  if (summary.notable_quotes && summary.notable_quotes.length > 0) {
    lines.push('## Дословные цитаты');
    for (const q of summary.notable_quotes) {
      lines.push(`> «${q.text}» — **${q.speaker}** [${formatClock(q.start_ms)}]`);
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
  checkedTaskIndices?: ReadonlySet<number>,
): string {
  const lines: string[] = [`# ${title}`, ''];
  if (summary) {
    lines.push('## Главное по встрече', summary.executive_summary, '');
    if (summary.chapters && summary.chapters.length > 0) {
      lines.push('### Главы встречи');
      for (const ch of summary.chapters) {
        lines.push(`- [${formatClock(ch.start_ms)}] **${ch.title}**${ch.summary ? ` — ${ch.summary}` : ''}`);
      }
      lines.push('');
    } else if (summary.key_topics && summary.key_topics.length > 0) {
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
      lines.push('### План действий');
      summary.action_plan.forEach((item, idx) => {
        const mark = checkedTaskIndices?.has(idx) ? 'x' : ' ';
        const due = item.due_hint ? ` (${item.due_hint})` : '';
        lines.push(`- [${mark}] **${item.owner || 'Команда'}**: ${item.task}${due}`);
      });
      lines.push('');
    }
    if (summary.open_questions.length > 0) {
      lines.push('### Открытые вопросы');
      for (const q of summary.open_questions) lines.push(`- ${q}`);
      lines.push('');
    }
  }
  const sorted = sortUtterancesChronologically(utterances);
  if (sorted.length > 0) {
    lines.push('## Расшифровка', '');
    for (const u of sorted) {
      lines.push(`**[${formatClock(u.start_ms)}] ${u.speaker}:** ${u.text}`);
      lines.push('');
    }
  }
  return lines.join('\n').trim() + '\n';
}

export function formatNotionBriefing(
  title: string,
  summary: MeetingSummary,
  utterances?: Utterance[],
  checkedTaskIndices?: ReadonlySet<number>,
): string {
  const lines: string[] = [`# ${title}`, ''];
  if (summary.executive_summary?.trim()) {
    lines.push(`> **Главное:** ${summary.executive_summary.trim()}`, '');
  }
  if (summary.chapters && summary.chapters.length > 0) {
    lines.push('## Главы встречи');
    for (const ch of summary.chapters) {
      const desc = ch.summary?.trim() ? ` — ${ch.summary.trim()}` : '';
      lines.push(`- \`${formatClock(ch.start_ms)}\` **${ch.title}**${desc}`);
    }
    lines.push('');
  } else if (summary.key_topics && summary.key_topics.length > 0) {
    lines.push('## Темы');
    for (const t of summary.key_topics) lines.push(`- ${t}`);
    lines.push('');
  }
  const decisions =
    summary.decisions_detailed && summary.decisions_detailed.length > 0
      ? summary.decisions_detailed
      : summary.key_decisions.map((text) => ({ text, owner: null }));
  if (decisions.length > 0) {
    lines.push('## Решения');
    for (const d of decisions) {
      lines.push(`- ${d.text}${d.owner ? ` — @${d.owner}` : ''}`);
    }
    lines.push('');
  }
  if (summary.action_plan.length > 0) {
    lines.push('## План действий');
    summary.action_plan.forEach((item, idx) => {
      const mark = checkedTaskIndices?.has(idx) ? 'x' : ' ';
      const due = item.due_hint ? ` · ${item.due_hint}` : '';
      lines.push(`- [${mark}] **@${item.owner || 'Команда'}** — ${item.task}${due}`);
    });
    lines.push('');
  }
  if (summary.notable_quotes && summary.notable_quotes.length > 0) {
    lines.push('## Дословные цитаты');
    for (const q of summary.notable_quotes) {
      lines.push(`> «${q.text}»`);
      lines.push(`> — ${q.speaker} (\`${formatClock(q.start_ms)}\`)`, '');
    }
  }
  if (summary.open_questions.length > 0) {
    lines.push('## Открытые вопросы');
    for (const q of summary.open_questions) lines.push(`- ${q}`);
    lines.push('');
  }
  const sorted = utterances ? sortUtterancesChronologically(utterances) : [];
  if (sorted.length > 0) {
    lines.push('<details>', `<summary>Расшифровка (${sorted.length} реплик)</summary>`, '');
    for (const u of sorted) {
      lines.push(`- \`${formatClock(u.start_ms)}\` **${u.speaker}:** ${u.text}`);
    }
    lines.push('', '</details>', '');
  }
  return lines.join('\n').trim() + '\n';
}

export function formatTelegramDigest(
  title: string,
  summary: MeetingSummary,
  checkedTaskIndices?: ReadonlySet<number>,
): string {
  const MAX_LEN = 4000;
  const sections: string[] = [];
  sections.push(`*${title.trim()}*`);
  if (summary.executive_summary?.trim()) {
    sections.push(summary.executive_summary.trim());
  }

  const decisions =
    summary.decisions_detailed && summary.decisions_detailed.length > 0
      ? summary.decisions_detailed.map((d) => (d.owner ? `${d.text} (${d.owner})` : d.text))
      : summary.key_decisions;
  if (decisions.length > 0) {
    sections.push(
      ['*Решения:*', ...decisions.slice(0, 8).map((d) => `• ${d}`)].join('\n'),
    );
  }

  if (summary.action_plan.length > 0) {
    const taskLines = summary.action_plan.slice(0, 12).map((item, idx) => {
      const icon = checkedTaskIndices?.has(idx) ? '✅' : '▫️';
      const due = item.due_hint ? ` (${item.due_hint})` : '';
      return `${icon} ${item.owner || 'Команда'}: ${item.task}${due}`;
    });
    sections.push(['*Задачи:*', ...taskLines].join('\n'));
  }

  if (summary.open_questions.length > 0) {
    sections.push(
      ['*Открытые вопросы:*', ...summary.open_questions.slice(0, 6).map((q) => `? ${q}`)].join('\n'),
    );
  }

  const full = sections.join('\n\n').trim();
  if (full.length <= MAX_LEN) return full;
  return `${full.slice(0, MAX_LEN - 24).trimEnd()}\n\n…(сокращено до лимита)`;
}

export function formatStandaloneHtmlReport(
  title: string,
  summary: MeetingSummary | null,
  utterances: Utterance[],
  screens: ScreenFrame[] = [],
  checkedTaskIndices?: ReadonlySet<number>,
): string {
  const safeTitle = escapeHtml(title);
  const sorted = sortUtterancesChronologically(utterances);
  const uniqueScreens = screens.filter((s) => !s.is_revisit);
  const dateStr = summary?.generated_at
    ? new Date(summary.generated_at).toLocaleString('ru-RU')
    : new Date().toLocaleString('ru-RU');

  const parts: string[] = [];
  if (summary) {
    if (summary.executive_summary?.trim()) {
      parts.push(`<section class="lead"><h2>Главное</h2><p>${escapeHtml(summary.executive_summary.trim())}</p></section>`);
    }
    if (summary.chapters && summary.chapters.length > 0) {
      const items = summary.chapters
        .map(
          (c) =>
            `<li><span class="ts">${escapeHtml(formatClock(c.start_ms))}</span><div><strong>${escapeHtml(c.title)}</strong>${
              c.summary ? `<p>${escapeHtml(c.summary)}</p>` : ''
            }</div></li>`,
        )
        .join('');
      parts.push(`<section><h2>Главы встречи</h2><ul class="chapters">${items}</ul></section>`);
    } else if (summary.key_topics && summary.key_topics.length > 0) {
      const items = summary.key_topics.map((t) => `<li>${escapeHtml(t)}</li>`).join('');
      parts.push(`<section><h2>Ключевые темы</h2><ul>${items}</ul></section>`);
    }
    const decisions =
      summary.decisions_detailed && summary.decisions_detailed.length > 0
        ? summary.decisions_detailed
        : summary.key_decisions.map((text) => ({ text, owner: null }));
    if (decisions.length > 0) {
      const items = decisions
        .map(
          (d) =>
            `<li>${escapeHtml(d.text)}${d.owner ? ` <span class="badge">${escapeHtml(d.owner)}</span>` : ''}</li>`,
        )
        .join('');
      parts.push(`<section><h2>Принятые решения</h2><ul>${items}</ul></section>`);
    }
    if (summary.action_plan.length > 0) {
      const items = summary.action_plan
        .map((item, idx) => {
          const checked = checkedTaskIndices?.has(idx) ? ' checked' : '';
          const due = item.due_hint ? ` · ${escapeHtml(item.due_hint)}` : '';
          return `<li class="task"><label><input type="checkbox" disabled${checked} /><span><strong>${escapeHtml(item.owner || 'Команда')}</strong>: ${escapeHtml(item.task)}<span class="muted"> [${escapeHtml(priorityRu(item.priority))}${due}]</span></span></label></li>`;
        })
        .join('');
      parts.push(`<section><h2>План действий</h2><ul class="tasks">${items}</ul></section>`);
    }
    if (summary.notable_quotes && summary.notable_quotes.length > 0) {
      const items = summary.notable_quotes
        .map(
          (q) =>
            `<blockquote><p>«${escapeHtml(q.text)}»</p><footer>— ${escapeHtml(q.speaker)} · ${escapeHtml(formatClock(q.start_ms))}</footer></blockquote>`,
        )
        .join('');
      parts.push(`<section><h2>Дословные цитаты</h2>${items}</section>`);
    }
    if (summary.open_questions.length > 0) {
      const items = summary.open_questions.map((q) => `<li>${escapeHtml(q)}</li>`).join('');
      parts.push(`<section><h2>Открытые вопросы</h2><ul>${items}</ul></section>`);
    }
  }

  if (uniqueScreens.length > 0) {
    const items = uniqueScreens
      .map(
        (s) =>
          `<li><strong>${escapeHtml(s.presenter || 'Экран')}</strong>: ${escapeHtml(s.digest_text || s.file_path)}</li>`,
      )
      .join('');
    parts.push(`<section><h2>Слайды экрана</h2><ul>${items}</ul></section>`);
  }

  if (sorted.length > 0) {
    const rows = sorted
      .map(
        (u) =>
          `<div class="utt"><span class="ts">${escapeHtml(formatClock(u.start_ms))}</span><strong>${escapeHtml(u.speaker)}</strong>: ${escapeHtml(u.text)}</div>`,
      )
      .join('');
    parts.push(`<section><h2>Расшифровка (${sorted.length})</h2><div class="transcript">${rows}</div></section>`);
  }

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle} — Callega</title>
<style>
  :root { color-scheme: light; }
  body { font-family: 'Segoe UI', Inter, system-ui, -apple-system, sans-serif; color: #111215; background: #ffffff; max-width: 780px; margin: 0 auto; padding: 40px 24px 64px; line-height: 1.62; }
  header { border-bottom: 1px solid #e5e7eb; padding-bottom: 18px; margin-bottom: 28px; }
  h1 { font-size: 24px; letter-spacing: -0.02em; margin: 0 0 6px; }
  .meta { font-size: 13px; color: #595e6a; }
  section { margin-bottom: 26px; }
  section.lead { background: #f6f6f7; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 20px; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #595e6a; margin: 0 0 12px; }
  p { margin: 0 0 8px; }
  ul { margin: 0; padding-left: 20px; }
  li { margin-bottom: 8px; }
  ul.chapters, ul.tasks { list-style: none; padding-left: 0; }
  ul.chapters li { display: flex; gap: 12px; align-items: baseline; }
  li.task label { display: flex; gap: 10px; align-items: flex-start; }
  li.task input { margin-top: 4px; }
  .ts { font-family: ui-monospace, Consolas, monospace; font-size: 12px; color: #595e6a; background: #f3f4f6; padding: 1px 6px; border-radius: 5px; white-space: nowrap; }
  .badge { font-size: 12px; color: #434750; background: #f3f4f6; padding: 1px 8px; border-radius: 999px; }
  .muted { color: #595e6a; font-size: 13px; }
  blockquote { margin: 0 0 12px; padding: 10px 16px; border-left: 3px solid #111215; background: #f8f9fa; border-radius: 0 8px 8px 0; }
  blockquote footer { font-size: 12px; color: #595e6a; margin-top: 4px; }
  .utt { margin-bottom: 8px; font-size: 14px; }
  @media print { body { padding: 0; } section.lead, blockquote { break-inside: avoid; } }
</style>
</head>
<body>
  <header>
    <h1>${safeTitle}</h1>
    <div class="meta">Отчёт Callega · ${escapeHtml(dateStr)}</div>
  </header>
  ${parts.join('\n  ')}
</body>
</html>
`;
}

export async function copyRichHtmlReport(html: string, plainText: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.write === 'function' &&
    typeof ClipboardItem !== 'undefined'
  ) {
    try {
      const item = new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([plainText], { type: 'text/plain' }),
      });
      await navigator.clipboard.write([item]);
      return true;
    } catch {
      // fall back to plain text universal copy
    }
  }
  return copyTextUniversal(plainText);
}

export function downloadHtmlFile(filename: string, html: string): void {
  const safeName =
    filename
      .replace(/[^a-zA-Z0-9а-яА-ЯёЁ._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'callega-report';
  const finalName = safeName.endsWith('.html') ? safeName : `${safeName}.html`;
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = finalName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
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
  const safeName =
    filename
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
