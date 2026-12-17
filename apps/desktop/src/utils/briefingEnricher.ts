import type {
  ActionItem,
  DecisionItem,
  MeetingSummary,
  Priority,
  ScreenFrame,
  SummaryChapter,
  SummaryQuote,
  Utterance,
} from '../api/types';
import { sortUtterancesChronologically } from './exportShare';

export interface TalkRatioItem {
  speaker: string;
  isBot: boolean;
  utteranceCount: number;
  durationMs: number;
  wordCount: number;
  sharePct: number;
}

export interface CatchUpPoint {
  speaker: string;
  text: string;
  startMs: number;
  utteranceId: number;
}

export interface CatchUpSummary {
  windowMinutes: number;
  utteranceCount: number;
  activeSpeakers: string[];
  keyPoints: CatchUpPoint[];
  decisions: CatchUpPoint[];
  questions: CatchUpPoint[];
}

export interface EnrichedMeetingSummary extends MeetingSummary {
  chapters: SummaryChapter[];
  decisions_detailed: DecisionItem[];
  notable_quotes: SummaryQuote[];
}

const STOP_WORDS = new Set([
  'это', 'как', 'что', 'для', 'или', 'при', 'без', 'под', 'над', 'про',
  'так', 'вот', 'ещё', 'еще', 'уже', 'все', 'всё', 'они', 'она', 'оно',
  'мы', 'вы', 'вас', 'нас', 'там', 'тут', 'где', 'кто', 'чем', 'тем',
  'если', 'чтобы', 'можно', 'нужно', 'будет', 'было', 'быть', 'есть',
  'очень', 'просто', 'давай', 'давайте', 'потом', 'сейчас', 'только',
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'will',
  'are', 'was', 'were', 'been', 'they', 'them', 'then', 'about', 'into',
]);

const SMALL_TALK_RE =
  /^(привет|здравствуйте|добрый день|доброе утро|всем привет|слышно|меня слышно|раз два|угу|ага|ок|окей|да|нет|понял|понятно|спасибо|пока|до свидания|хорошо|супер|отлично|hello|hi|hey|ok|okay|yes|yeah|sure|thanks|bye)[.!?,\s]*$/i;

const DECISION_RE =
  /(договорил|решил|утверд|согласовал|фиксиру|принимаем|оставляем|выбираем|переходим на|делаем через|итого|decided|agreed|approved|let's go with|we will use|confirmed)/i;

const ACTION_RE =
  /(сделаю|подготовлю|проверю|соберу|отправлю|напишу|настрою|обновлю|создам|заведу|возьму на себя|нужно сделать|надо сделать|нужно проверить|надо проверить|подготовить|собрать|проверить|исправить|отправить|i'll |i will |will prepare|will check|need to |action item|todo)/i;

const DUE_HINT_RE =
  /(сегодня|завтра|послезавтра|до пятницы|до понедельника|до вторника|до среды|до четверга|в пятницу|на этой неделе|в этом спринте|в текущем спринте|до конца недели|к вечеру|by friday|tomorrow|today|this sprint|this week)/i;

const CRITICAL_RE = /(критич|срочн|блокер|blocker|urgent|critical|asap|p0)/i;
const HIGH_RE = /(важно|приоритет|до пятницы|завтра|сегодня|релиз|high|p1)/i;

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-zа-яё0-9\s-]/gi, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
}

function overlapScore(needleTokens: string[], haystackTokens: string[]): number {
  if (needleTokens.length === 0 || haystackTokens.length === 0) return 0;
  const haySet = new Set(haystackTokens);
  let hits = 0;
  for (const t of needleTokens) {
    if (haySet.has(t)) {
      hits += 1;
      continue;
    }
    // Prefix match for Russian inflectional forms (e.g. чек-лист / чек-листа)
    if (t.length >= 5) {
      const stem = t.slice(0, Math.min(6, t.length - 1));
      for (const h of haySet) {
        if (h.startsWith(stem)) {
          hits += 0.75;
          break;
        }
      }
    }
  }
  return hits / Math.sqrt(needleTokens.length * Math.max(1, haystackTokens.length));
}

function findBestMatchingUtterance(
  queryText: string,
  utterances: Utterance[],
  usedIds?: Set<number>,
): Utterance | null {
  const qTokens = tokenize(queryText);
  if (qTokens.length === 0 || utterances.length === 0) return null;
  let best: Utterance | null = null;
  let bestScore = 0.14;
  for (const u of utterances) {
    const score = overlapScore(qTokens, tokenize(`${u.speaker} ${u.text}`));
    const adjusted = usedIds?.has(u.id) ? score * 0.85 : score;
    if (adjusted > bestScore) {
      bestScore = adjusted;
      best = u;
    }
  }
  return best;
}

function compactSentence(text: string, maxLen = 140): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const cut = clean.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > maxLen * 0.6 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

function makeChapterTitle(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const firstClause = clean.split(/[.!?\r\n]/)[0]?.trim() || clean;
  return compactSentence(firstClause, 62);
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function estimateUtteranceDurationMs(u: Utterance): number {
  if (Number.isFinite(u.end_ms) && Number.isFinite(u.start_ms) && u.end_ms > u.start_ms) {
    return Math.min(120_000, Math.max(800, u.end_ms - u.start_ms));
  }
  const words = countWords(u.text);
  return Math.min(30_000, Math.max(1500, words * 380));
}

export function computeTalkRatios(utterances: Utterance[]): TalkRatioItem[] {
  if (utterances.length === 0) return [];
  const map = new Map<
    string,
    { speaker: string; isBot: boolean; utteranceCount: number; durationMs: number; wordCount: number }
  >();

  for (const u of utterances) {
    const name = u.speaker?.trim() || (u.is_bot ? 'Callega' : 'Участник');
    const key = `${u.is_bot ? 'bot:' : 'human:'}${name.toLowerCase()}`;
    const prev = map.get(key);
    const dur = estimateUtteranceDurationMs(u);
    const words = countWords(u.text);
    if (prev) {
      prev.utteranceCount += 1;
      prev.durationMs += dur;
      prev.wordCount += words;
    } else {
      map.set(key, {
        speaker: name,
        isBot: u.is_bot,
        utteranceCount: 1,
        durationMs: dur,
        wordCount: words,
      });
    }
  }

  const items = [...map.values()].sort((a, b) => b.durationMs - a.durationMs);
  const totalDuration = items.reduce((acc, item) => acc + item.durationMs, 0) || 1;
  return items.map((item) => ({
    ...item,
    sharePct: Math.max(1, Math.round((item.durationMs / totalDuration) * 100)),
  }));
}

function extractQuotesFromUtterances(sorted: Utterance[], limit = 4): SummaryQuote[] {
  const candidates = sorted
    .filter((u) => {
      const text = u.text.trim();
      if (text.length < 32) return false;
      if (SMALL_TALK_RE.test(text)) return false;
      return true;
    })
    .map((u) => {
      const len = u.text.trim().length;
      let score = Math.min(len, 180) / 30;
      if (!u.is_bot) score += 2.2;
      if (DECISION_RE.test(u.text)) score += 3.0;
      if (ACTION_RE.test(u.text)) score += 1.6;
      if (/\d+/.test(u.text)) score += 1.2;
      if (u.text.includes('?')) score -= 0.4;
      return { u, score };
    })
    .sort((a, b) => b.score - a.score);

  const picked: SummaryQuote[] = [];
  const usedSpeakers = new Map<string, number>();
  for (const { u } of candidates) {
    if (picked.length >= limit) break;
    const spKey = u.speaker.trim().toLowerCase();
    const count = usedSpeakers.get(spKey) ?? 0;
    if (count >= 2 && candidates.length > limit) continue;
    usedSpeakers.set(spKey, count + 1);
    picked.push({
      speaker: u.speaker,
      text: compactSentence(u.text, 220),
      start_ms: u.start_ms,
      source_utterance_id: u.id,
    });
  }
  return picked.sort((a, b) => a.start_ms - b.start_ms);
}

function buildChaptersFromUtterances(sorted: Utterance[], maxChapters = 6): SummaryChapter[] {
  const substantive = sorted.filter((u) => u.text.trim().length >= 16 && !SMALL_TALK_RE.test(u.text.trim()));
  const pool = substantive.length >= 2 ? substantive : sorted;
  if (pool.length === 0) return [];

  const chunks: Utterance[][] = [];
  const targetSize = Math.max(2, Math.ceil(pool.length / maxChapters));
  let current: Utterance[] = [];

  for (const u of pool) {
    const prev = current[current.length - 1];
    const bigGap = prev && u.start_ms - prev.start_ms >= 90_000;
    if (current.length > 0 && (current.length >= targetSize || bigGap) && chunks.length < maxChapters - 1) {
      chunks.push(current);
      current = [u];
    } else {
      current.push(u);
    }
  }
  if (current.length > 0) chunks.push(current);

  return chunks.map((chunk) => {
    const lead =
      chunk.find((u) => DECISION_RE.test(u.text) || u.text.trim().length >= 40) ?? chunk[0];
    const speakers = [...new Set(chunk.map((u) => u.speaker).filter(Boolean))].slice(0, 3);
    const summaryText =
      chunk.length === 1
        ? compactSentence(lead.text, 150)
        : `${speakers.join(', ')}: ${compactSentence(lead.text, 140)}`;
    return {
      title: makeChapterTitle(lead.text),
      summary: summaryText,
      start_ms: chunk[0].start_ms,
      source_utterance_id: chunk[0].id,
    };
  });
}

export function enrichMeetingSummary(
  summary: MeetingSummary,
  utterances: Utterance[],
): EnrichedMeetingSummary {
  const sorted = sortUtterancesChronologically(utterances);
  const usedChapterIds = new Set<number>();

  // 1. Chapters
  let chapters: SummaryChapter[] = (summary.chapters ?? [])
    .filter((c) => c.title.trim().length > 0)
    .map((c) => {
      if (c.source_utterance_id != null && c.start_ms > 0) return c;
      const matched =
        (c.source_utterance_id != null
          ? sorted.find((u) => u.id === c.source_utterance_id)
          : null) ?? findBestMatchingUtterance(`${c.title} ${c.summary ?? ''}`, sorted, usedChapterIds);
      if (matched) usedChapterIds.add(matched.id);
      return {
        ...c,
        start_ms: c.start_ms || matched?.start_ms || 0,
        source_utterance_id: c.source_utterance_id ?? matched?.id ?? null,
      };
    });

  if (chapters.length === 0) {
    const topics = (summary.key_topics ?? []).filter((t) => t.trim().length > 0);
    if (topics.length > 0) {
      chapters = topics.map((topic, idx) => {
        const matched = findBestMatchingUtterance(topic, sorted, usedChapterIds);
        if (matched) {
          usedChapterIds.add(matched.id);
          return {
            title: topic.trim(),
            summary: compactSentence(matched.text, 140),
            start_ms: matched.start_ms,
            source_utterance_id: matched.id,
          };
        }
        const fallbackIdx =
          sorted.length > 0
            ? Math.min(sorted.length - 1, Math.floor((idx / Math.max(1, topics.length)) * sorted.length))
            : -1;
        const fallbackUtt = fallbackIdx >= 0 ? sorted[fallbackIdx] : null;
        return {
          title: topic.trim(),
          start_ms: fallbackUtt?.start_ms ?? 0,
          source_utterance_id: fallbackUtt?.id ?? null,
        };
      });
      chapters.sort((a, b) => a.start_ms - b.start_ms);
    } else if (sorted.length >= 2) {
      chapters = buildChaptersFromUtterances(sorted, 5);
    }
  }

  // 2. Detailed decisions
  let decisionsDetailed: DecisionItem[] = (summary.decisions_detailed ?? [])
    .filter((d) => d.text.trim().length > 0)
    .map((d) => {
      if (d.source_utterance_id != null && d.owner) return d;
      const matched =
        (d.source_utterance_id != null
          ? sorted.find((u) => u.id === d.source_utterance_id)
          : null) ?? findBestMatchingUtterance(d.text, sorted);
      return {
        text: d.text.trim(),
        owner: d.owner ?? matched?.speaker ?? null,
        source_utterance_id: d.source_utterance_id ?? matched?.id ?? null,
      };
    });

  if (decisionsDetailed.length === 0 && summary.key_decisions.length > 0) {
    decisionsDetailed = summary.key_decisions
      .filter((d) => d.trim().length > 0)
      .map((text) => {
        const matched = findBestMatchingUtterance(text, sorted);
        return {
          text: text.trim(),
          owner: matched?.speaker ?? null,
          source_utterance_id: matched?.id ?? null,
        };
      });
  }

  // 3. Notable quotes
  let notableQuotes: SummaryQuote[] = (summary.notable_quotes ?? [])
    .filter((q) => q.text.trim().length > 0)
    .map((q) => {
      if (q.source_utterance_id != null) return q;
      const matched = findBestMatchingUtterance(`${q.speaker} ${q.text}`, sorted);
      return {
        ...q,
        start_ms: q.start_ms || matched?.start_ms || 0,
        source_utterance_id: q.source_utterance_id ?? matched?.id ?? null,
      };
    });

  if (notableQuotes.length === 0 && sorted.length > 0) {
    notableQuotes = extractQuotesFromUtterances(sorted, 4);
  }

  // 4. Enrich action items with missing source_utterance_id
  const enrichedActions: ActionItem[] = (summary.action_plan ?? []).map((item) => {
    if (item.source_utterance_id != null) return item;
    const matched = findBestMatchingUtterance(`${item.owner} ${item.task}`, sorted);
    return matched ? { ...item, source_utterance_id: matched.id } : item;
  });

  return {
    ...summary,
    action_plan: enrichedActions,
    chapters,
    decisions_detailed: decisionsDetailed,
    notable_quotes: notableQuotes,
  };
}

export function deriveLiveNotesFromUtterances(
  meetingId: string,
  utterances: Utterance[],
  screens: ScreenFrame[] = [],
): EnrichedMeetingSummary | null {
  const sorted = sortUtterancesChronologically(utterances);
  if (sorted.length < 2) return null;

  const humanSpeakers = [
    ...new Set(sorted.filter((u) => !u.is_bot).map((u) => u.speaker.trim()).filter(Boolean)),
  ];
  const chapters = buildChaptersFromUtterances(sorted, 5);

  const decisionsDetailed: DecisionItem[] = [];
  const seenDecision = new Set<string>();
  for (const u of sorted) {
    if (DECISION_RE.test(u.text) && u.text.trim().length >= 24) {
      const text = compactSentence(u.text, 180);
      const key = text.toLowerCase();
      if (!seenDecision.has(key)) {
        seenDecision.add(key);
        decisionsDetailed.push({
          text,
          owner: u.speaker,
          source_utterance_id: u.id,
        });
      }
    }
    if (decisionsDetailed.length >= 5) break;
  }

  const actionPlan: ActionItem[] = [];
  const seenAction = new Set<string>();
  for (const u of sorted) {
    if (ACTION_RE.test(u.text) && u.text.trim().length >= 20) {
      const task = compactSentence(u.text, 170);
      const key = task.toLowerCase();
      if (!seenAction.has(key)) {
        seenAction.add(key);
        const dueMatch = u.text.match(DUE_HINT_RE);
        const priority: Priority = CRITICAL_RE.test(u.text)
          ? 'critical'
          : HIGH_RE.test(u.text)
            ? 'high'
            : 'medium';
        actionPlan.push({
          owner: u.speaker || 'Команда',
          task,
          priority,
          due_hint: dueMatch ? dueMatch[1] : null,
          source_utterance_id: u.id,
        });
      }
    }
    if (actionPlan.length >= 6) break;
  }

  const openQuestions: string[] = [];
  for (const u of sorted) {
    const clean = u.text.trim();
    if (clean.includes('?') && clean.length >= 16 && !SMALL_TALK_RE.test(clean)) {
      openQuestions.push(compactSentence(clean, 160));
    }
    if (openQuestions.length >= 5) break;
  }

  const notableQuotes = extractQuotesFromUtterances(sorted, 3);
  const uniqueSlides = screens.filter((s) => !s.is_revisit);
  const lastLead = sorted[sorted.length - 1];
  const speakerSummary =
    humanSpeakers.length > 0
      ? `Участники: ${humanSpeakers.slice(0, 4).join(', ')}${humanSpeakers.length > 4 ? ` +${humanSpeakers.length - 4}` : ''}.`
      : '';
  const slidePart =
    uniqueSlides.length > 0 ? ` Захвачено слайдов: ${uniqueSlides.length}.` : '';
  const focusPart =
    chapters.length > 0
      ? ` Основные темы: ${chapters.slice(0, 3).map((c) => c.title).join('; ')}.`
      : ` Последняя реплика (${lastLead.speaker}): ${compactSentence(lastLead.text, 120)}`;

  return {
    meeting_id: meetingId,
    executive_summary: `Зафиксировано ${sorted.length} реплик.${speakerSummary ? ` ${speakerSummary}` : ''}${slidePart}${focusPart}`.trim(),
    key_topics: chapters.map((c) => c.title),
    completed_work: [],
    key_decisions: decisionsDetailed.map((d) => d.text),
    action_plan: actionPlan,
    open_questions: openQuestions,
    generated_at: lastLead.created_at || new Date().toISOString(),
    source: 'live_draft',
    model: null,
    chapters,
    decisions_detailed: decisionsDetailed,
    notable_quotes: notableQuotes,
  };
}

export function buildCatchUpSummary(
  utterances: Utterance[],
  windowMinutes = 5,
): CatchUpSummary | null {
  const sorted = sortUtterancesChronologically(utterances);
  if (sorted.length === 0) return null;
  const latestMs = sorted[sorted.length - 1].start_ms;
  const cutoffMs = Math.max(0, latestMs - windowMinutes * 60_000);
  let recent = sorted.filter((u) => u.start_ms >= cutoffMs);
  if (recent.length === 0) {
    recent = sorted.slice(-Math.min(6, sorted.length));
  }

  const activeSpeakers = [...new Set(recent.map((u) => u.speaker).filter(Boolean))];
  const decisions: CatchUpPoint[] = [];
  const questions: CatchUpPoint[] = [];
  const keyPoints: CatchUpPoint[] = [];

  for (const u of recent) {
    const text = u.text.trim();
    if (text.length < 12 || SMALL_TALK_RE.test(text)) continue;
    const point: CatchUpPoint = {
      speaker: u.speaker,
      text: compactSentence(text, 150),
      startMs: u.start_ms,
      utteranceId: u.id,
    };
    if (DECISION_RE.test(text) && decisions.length < 3) {
      decisions.push(point);
    } else if (text.includes('?') && questions.length < 3) {
      questions.push(point);
    } else if (keyPoints.length < 4) {
      keyPoints.push(point);
    }
  }

  if (keyPoints.length === 0 && decisions.length === 0 && questions.length === 0) {
    for (const u of recent.slice(-3)) {
      keyPoints.push({
        speaker: u.speaker,
        text: compactSentence(u.text, 150),
        startMs: u.start_ms,
        utteranceId: u.id,
      });
    }
  }

  return {
    windowMinutes,
    utteranceCount: recent.length,
    activeSpeakers,
    keyPoints,
    decisions,
    questions,
  };
}

// ── Persistent local helpers (action checkboxes & speaker renames) ──

export function actionChecksStorageKey(meetingId: string): string {
  return `callega.actionChecks.v1:${meetingId}`;
}

export function loadActionChecks(meetingId: string): Set<number> {
  if (typeof window === 'undefined' || !meetingId) return new Set();
  try {
    const raw = window.localStorage.getItem(actionChecksStorageKey(meetingId));
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0));
  } catch {
    return new Set();
  }
}

export function saveActionChecks(meetingId: string, checks: ReadonlySet<number>): void {
  if (typeof window === 'undefined' || !meetingId) return;
  try {
    window.localStorage.setItem(actionChecksStorageKey(meetingId), JSON.stringify([...checks].sort((a, b) => a - b)));
  } catch {
    // ignore quota errors
  }
}

export function speakerRenamesStorageKey(meetingId: string): string {
  return `callega.speakerRenames.v1:${meetingId}`;
}

export function loadSpeakerRenames(meetingId: string): Record<string, string> {
  if (typeof window === 'undefined' || !meetingId) return {};
  try {
    const raw = window.localStorage.getItem(speakerRenamesStorageKey(meetingId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        clean[k] = v.trim();
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function saveSpeakerRenames(meetingId: string, renames: Record<string, string>): void {
  if (typeof window === 'undefined' || !meetingId) return;
  try {
    const entries = Object.entries(renames).filter(([, v]) => v.trim().length > 0);
    if (entries.length === 0) {
      window.localStorage.removeItem(speakerRenamesStorageKey(meetingId));
    } else {
      window.localStorage.setItem(speakerRenamesStorageKey(meetingId), JSON.stringify(Object.fromEntries(entries)));
    }
  } catch {
    // ignore quota errors
  }
}

export function applySpeakerRenamesToUtterances(
  utterances: Utterance[],
  renames: Record<string, string>,
): Utterance[] {
  if (Object.keys(renames).length === 0) return utterances;
  return utterances.map((u) => {
    const mapped = renames[u.speaker];
    return mapped && mapped !== u.speaker ? { ...u, speaker: mapped } : u;
  });
}

export function applySpeakerRenamesToSummary(
  summary: MeetingSummary | null,
  renames: Record<string, string>,
): MeetingSummary | null {
  if (!summary || Object.keys(renames).length === 0) return summary;
  const mapName = (name?: string | null): string | null | undefined => {
    if (!name) return name;
    return renames[name] ?? name;
  };
  return {
    ...summary,
    action_plan: summary.action_plan.map((item) => ({
      ...item,
      owner: renames[item.owner] ?? item.owner,
    })),
    decisions_detailed: summary.decisions_detailed?.map((d) => ({
      ...d,
      owner: mapName(d.owner) ?? null,
    })),
    notable_quotes: summary.notable_quotes?.map((q) => ({
      ...q,
      speaker: renames[q.speaker] ?? q.speaker,
    })),
  };
}
