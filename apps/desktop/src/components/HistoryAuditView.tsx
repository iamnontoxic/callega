import { useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  FileSearch,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type {
  AgentAuditEntry,
  AgentAuditEventType,
  AuditResultStatus,
  McpSnippetsResponse,
  MeetingSession,
  TranscriptSearchHit,
  Utterance,
} from '../api/types';
import { copyTextUniversal } from '../api/tauriBridge';
import { platformDisplayName } from '../utils/urlValidation';
import { ExportShareMenu } from './ExportShareMenu';

type SubTab = 'history' | 'audit' | 'mcp';

interface HistoryAuditViewProps {
  meetings: MeetingSession[];
  auditEntries: AgentAuditEntry[];
  mcpSnippets: McpSnippetsResponse;
  onSearch: (query: string) => Promise<TranscriptSearchHit[]>;
  onLoadTranscript: (meetingId: string) => Promise<Utterance[]>;
  onOpenMeetingInFarm: (meetingId: string) => void;
  onRefreshAudit: () => Promise<void>;
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function auditDotColor(status: AuditResultStatus): string {
  switch (status) {
    case 'ok':
      return 'var(--status-live-dot)';
    case 'denied':
      return 'var(--status-warn-dot)';
    case 'error':
      return 'var(--status-danger-dot)';
  }
}

export function HistoryAuditView({
  meetings,
  auditEntries,
  mcpSnippets,
  onSearch,
  onLoadTranscript,
  onOpenMeetingInFarm,
  onRefreshAudit,
}: HistoryAuditViewProps) {
  const [subTab, setSubTab] = useState<SubTab>('history');
  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<TranscriptSearchHit[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [auditFilter, setAuditFilter] = useState<AgentAuditEventType | 'all'>('all');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [refreshingAudit, setRefreshingAudit] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 2200);
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits(null);
      setSearchError(null);
      return;
    }
    setSearching(true);
    setSearchError(null);
    try {
      const hits = await onSearch(q);
      setSearchHits(hits);
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'Ошибка поиска');
    } finally {
      setSearching(false);
    }
  };

  const handleCopySnippet = async (key: string, text: string) => {
    const ok = await copyTextUniversal(text);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1600);
    }
  };

  const handleRefreshAudit = async () => {
    setRefreshingAudit(true);
    try {
      await onRefreshAudit();
    } finally {
      setRefreshingAudit(false);
    }
  };

  const visibleAudit =
    auditFilter === 'all'
      ? auditEntries
      : auditEntries.filter((entry) => entry.event_type === auditFilter);

  return (
    <div className="mx-auto flex w-full max-w-[920px] flex-1 flex-col gap-4 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="tablist" aria-label="Разделы истории" className="v2-seg">
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'history'}
            data-active={subTab === 'history' ? 'true' : 'false'}
            onClick={() => setSubTab('history')}
          >
            Встречи ({meetings.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'audit'}
            data-active={subTab === 'audit' ? 'true' : 'false'}
            onClick={() => setSubTab('audit')}
          >
            Журнал ({auditEntries.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'mcp'}
            data-active={subTab === 'mcp' ? 'true' : 'false'}
            onClick={() => setSubTab('mcp')}
          >
            MCP
          </button>
        </div>
        {toast && (
          <span role="status" className="text-xs" style={{ color: 'var(--status-live-text)' }}>
            {toast}
          </span>
        )}
      </div>

      {subTab === 'history' && (
        <div className="flex flex-col gap-3.5">
          <form onSubmit={handleSearch} className="v2-cmd-bar">
            <Search className="h-4 w-4 shrink-0" style={{ color: 'var(--text-muted)' }} />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Поиск по тексту всех встреч…"
              aria-label="Поиск по транскриптам"
              className="min-w-0 flex-1 border-0 bg-transparent text-[13.5px] outline-none placeholder:text-[var(--text-muted)]"
              style={{ color: 'var(--text-primary)' }}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setSearchHits(null);
                }}
                className="icon-btn h-7 w-7"
                aria-label="Сбросить поиск"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="submit"
              disabled={searching}
              className="btn-primary inline-flex h-8 items-center gap-1.5 px-3 text-xs"
            >
              <FileSearch className="h-3.5 w-3.5" />
              {searching ? 'Поиск…' : 'Найти'}
            </button>
          </form>

          {searchError && (
            <p className="text-xs" style={{ color: 'var(--status-danger-text)' }}>
              {searchError}
            </p>
          )}

          {searchHits !== null && (
            <section className="v2-card flex flex-col gap-2.5 p-4">
              <div className="flex items-center justify-between text-xs">
                <span style={{ color: 'var(--text-secondary)' }}>
                  Совпадений: <strong>{searchHits.length}</strong>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSearchHits(null);
                    setSearchQuery('');
                  }}
                  className="btn-ghost px-2 py-0.5 text-xs"
                >
                  Сбросить
                </button>
              </div>
              {searchHits.length === 0 ? (
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Совпадений не найдено.
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {searchHits.map((hit) => (
                    <div
                      key={`${hit.utterance.meeting_id}_${hit.utterance.id}`}
                      className="v2-row-card items-start"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-semibold">{hit.utterance.speaker}</span>
                          <span
                            className="font-mono-tabular text-[11px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {hit.utterance.meeting_id} · #{hit.utterance.seq}
                          </span>
                        </div>
                        <p className="mt-1 text-[13px]" style={{ color: 'var(--text-body)' }}>
                          {hit.snippet || hit.utterance.text}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => onOpenMeetingInFarm(hit.utterance.meeting_id)}
                        className="icon-btn h-8 w-8"
                        title="Открыть встречу"
                        aria-label="Открыть встречу"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          <section className="v2-card flex flex-col gap-2.5 p-4" aria-label="История встреч">
            {meetings.length === 0 ? (
              <p className="py-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                Сохранённых встреч пока нет.
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {meetings.map((m) => (
                  <div key={m.id} className="v2-row-card">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-[13.5px] font-medium">
                          {m.title || platformDisplayName(m.platform)}
                        </span>
                        <span
                          className="font-mono-tabular text-[11px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {platformDisplayName(m.platform)}
                        </span>
                      </div>
                      <div
                        className="font-mono-tabular mt-0.5 flex flex-wrap items-center gap-2 text-[11.5px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <span>{formatDateTime(m.started_at)}</span>
                        <span>·</span>
                        <span>{m.status}</span>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <ExportShareMenu
                        title={m.title || `${platformDisplayName(m.platform)} (${m.id})`}
                        filename={`callega-${m.id}`}
                        onLoadUtterances={() => onLoadTranscript(m.id)}
                        onFeedback={showToast}
                      />
                      <button
                        type="button"
                        onClick={() => onOpenMeetingInFarm(m.id)}
                        className="icon-btn"
                        title="Открыть встречу"
                        aria-label="Открыть встречу"
                      >
                        <ExternalLink className="h-[15px] w-[15px]" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {subTab === 'audit' && (
        <section className="v2-card flex flex-col gap-3 p-4" aria-label="Журнал действий">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <select
              value={auditFilter}
              onChange={(e) => setAuditFilter(e.target.value as AgentAuditEventType | 'all')}
              aria-label="Фильтр событий"
              className="input-field h-8 px-2.5 text-xs"
            >
              <option value="all">Все события</option>
              <option value="tool_call">Вызовы инструментов</option>
              <option value="bot_speak">Озвучка</option>
              <option value="dialogue_toggle">Диалог</option>
              <option value="voice_config_change">Режим голоса</option>
              <option value="artifact_created">Артефакты</option>
              <option value="hermes_bind">Привязка Hermes</option>
              <option value="hermes_revoke">Отзыв Hermes</option>
              <option value="auth_flow">Авторизация</option>
            </select>
            <button
              type="button"
              onClick={() => void handleRefreshAudit()}
              disabled={refreshingAudit}
              className="icon-btn h-8 w-8"
              title="Обновить журнал"
              aria-label="Обновить журнал"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshingAudit ? 'animate-spin' : ''}`} />
            </button>
          </div>

          {visibleAudit.length === 0 ? (
            <p className="py-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              Записей пока нет.
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {visibleAudit.map((entry) => (
                <div key={entry.id} className="v2-row-card items-start">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span
                        className="v2-dot"
                        style={{ backgroundColor: auditDotColor(entry.result_status) }}
                      />
                      <span className="font-mono-tabular font-medium">{entry.action_name || entry.event_type}</span>
                      <span style={{ color: 'var(--text-muted)' }}>{entry.agent_session_id}</span>
                      <span
                        className="font-mono-tabular text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {formatDateTime(entry.created_at)}
                      </span>
                    </div>
                    {(entry.error_message || entry.args_summary_json) && (
                      <p
                        className="mt-1 truncate text-xs"
                        style={{
                          color: entry.error_message
                            ? 'var(--status-danger-text)'
                            : 'var(--text-secondary)',
                        }}
                      >
                        {entry.error_message || entry.args_summary_json}
                      </p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {subTab === 'mcp' && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {(
            [
              { key: 'hermes', title: 'Hermes Agent', entry: mcpSnippets.hermes },
              { key: 'claude_desktop', title: 'Claude Desktop', entry: mcpSnippets.claude_desktop },
              { key: 'cursor', title: 'Cursor', entry: mcpSnippets.cursor },
            ] as const
          ).map(({ key, title, entry }) => (
            <article key={key} className="v2-card flex flex-col justify-between gap-3 p-4">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[13.5px] font-semibold">{title}</h3>
                  <span
                    className="font-mono-tabular text-[10.5px] uppercase"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {entry.format}
                  </span>
                </div>
                <div
                  className="font-mono-tabular mt-1 truncate text-[11px]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {entry.target_file}
                </div>
                <pre
                  className="font-mono-tabular mt-2.5 overflow-x-auto rounded-[8px] p-2.5 text-[11px] leading-relaxed"
                  style={{
                    backgroundColor: 'var(--bg-code)',
                    boxShadow: 'var(--ring-subtle)',
                    color: 'var(--text-body)',
                  }}
                >
                  <code>{entry.snippet}</code>
                </pre>
              </div>
              <button
                type="button"
                onClick={() => void handleCopySnippet(key, entry.snippet)}
                className="btn-secondary inline-flex h-8 w-full items-center justify-center gap-1.5 text-xs"
              >
                {copiedKey === key ? (
                  <>
                    <Check className="h-3.5 w-3.5" />
                    Скопировано
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Копировать
                  </>
                )}
              </button>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
