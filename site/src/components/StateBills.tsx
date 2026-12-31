import { useEffect, useRef, useState } from 'preact/hooks';
import type { StateBill } from '../lib/types';
import { stateBillHref } from '../lib/paths';
import { formatDate, tidyTitle } from '../lib/format';
import { latestOnly } from '../lib/latest';
import { listStateBills } from '../lib/state-data';
import type { SessionChoice } from '../lib/state-sessions';

const PAGE = 10;
/** Phones get half a page, so the sections below stay close. */
const pageSize = () => (typeof window !== 'undefined' && window.matchMedia('(max-width: 40rem)').matches ? 5 : PAGE);

/**
 * One session's bills, most recently active first (prerendered), with live search, paging
 * and, when a state has more than one session on file, a choice of session. Following is
 * on each bill's page.
 */
export default function StateBills({
  state,
  initial,
  total: initialTotal,
  sessions,
}: {
  state: string;
  initial: StateBill[];
  /** How many bills the session has (so the pager shows at once). */
  total?: number;
  /** Sessions with bills on file, newest first; `initial` is from the first. */
  sessions: SessionChoice[];
}) {
  const [bills, setBills] = useState(initial);
  const [size, setSize] = useState(PAGE);
  const [session, setSession] = useState(sessions[0]?.id ?? '');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState<number | null>(initialTotal ?? null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  // Bumped by "Try again" to repeat the same request.
  const [attempt, setAttempt] = useState(0);
  const requests = useRef(latestOnly()).current;
  const first = useRef(true);

  useEffect(() => {
    const s = pageSize();
    setSize(s);
    setBills((b) => b.slice(0, s));
  }, []);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (!session) return;
    const isLatest = requests.next();
    setLoading(true);
    setFailed(false);
    // Browsing leaves out agency reports filed like bills; a search finds everything.
    listStateBills({ state, session, q, limit: size, offset: (page - 1) * size })
      .then(({ rows, total: count }) => {
        if (!isLatest()) return;
        setBills(rows);
        setTotal(count);
        setLoading(false);
      })
      .catch(() => {
        if (!isLatest()) return;
        setBills([]);
        setTotal(null);
        setFailed(true);
        setLoading(false);
      });
  }, [q, page, state, session, size, attempt]);

  return (
    <div>
      <form
        class="explorer-search"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          setPage(1);
          setQ(String(new FormData(e.currentTarget as HTMLFormElement).get('q') ?? ''));
        }}
      >
        <div class="explorer-query">
          <label for={`sb-q-${state}`} class="visually-hidden">
            Search state bills
          </label>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2" />
            <path d="m20 20-3.5-3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
          </svg>
          <input id={`sb-q-${state}`} name="q" type="search" placeholder="Title or bill #" />
          <button type="submit" class="primary">
            Search
          </button>
        </div>
        {sessions.length > 1 && (
          <div class="explorer-filters one-filter">
            <label for={`sb-session-${state}`} class="visually-hidden">
              Session
            </label>
            <select
              id={`sb-session-${state}`}
              value={session}
              onChange={(e) => {
                setPage(1);
                setSession(e.currentTarget.value);
              }}
            >
              {sessions.map((s) => (
                <option value={s.id}>{s.label}</option>
              ))}
            </select>
          </div>
        )}
      </form>
      {failed ? (
        <p class="notice error" role="alert">
          State bills couldn’t be loaded.{' '}
          <button type="button" class="link-button" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
        </p>
      ) : bills.length === 0 ? (
        <p class="muted" role="status">
          {loading
            ? 'Loading…'
            : q.trim()
              ? `No bills in this session match “${q.trim()}”.`
              : 'No state bills loaded yet.'}
        </p>
      ) : (
        <div class="panel">
          <ul class="list" aria-busy={loading}>
            {bills.map((b) => (
              <li class="state-bill">
                <div>
                  <p class="meta">
                    <strong>{b.identifier}</strong> · {b.session}
                    {b.primary_sponsor_name && <> · {b.primary_sponsor_name}</>}
                  </p>
                  <p class="bill-title-sm">
                    <a href={stateBillHref(b.state, b.session, b.identifier)}>{tidyTitle(b.title)}</a>
                  </p>
                  {b.latest_action_text && (
                    <p class="meta">
                      {formatDate(b.latest_action_date)}: {b.latest_action_text}
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {total !== null && total > size && (
        <nav class="pager" aria-label="Pages">
          <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            Previous
          </button>
          <span>
            Page {page} of {Math.ceil(total / size)}
          </span>
          <button type="button" disabled={page >= Math.ceil(total / size)} onClick={() => setPage(page + 1)}>
            Next
          </button>
        </nav>
      )}
    </div>
  );
}
