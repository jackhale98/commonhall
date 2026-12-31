import { useEffect, useRef, useState } from 'preact/hooks';
import { SEARCH_CAP, matchCount } from '../lib/bill-search';
import { latestOnly } from '../lib/latest';
import { BILL_STATUSES, STATUS_LABELS } from '@civic/congress-client/status';
import { memberHref } from '../lib/paths';
import { EXACT_COUNT_LIMIT, RestError, inList, rpc, selectWithCount, type Params } from '../lib/rest';
import { BILL_LIST_COLUMNS, type BillListItem as Bill } from '../lib/types';
import BillListItem from './BillListItem';

type DemoBill = Bill & { sponsor_party?: string | null; summary_text?: string | null };

interface Props {
  congress: number;
  initial: DemoBill[];
  /** How many bills the opening view (moving, see MOVING) holds, for its pager. */
  initialTotal?: number;
  policyAreas: string[];
  /** Demo mode: `initial` holds every bill and filtering happens in the browser. */
  local?: boolean;
  /** Ids of bills with a published discussion (for the "Has a discussion" filter). */
  discussed?: string[];
}

/**
 * Bills that moved past committee: the page opens on these, latest action first,
 * since most of each day's activity is new bills sent to committee. Simple and
 * concurrent resolutions "agreed to" (mostly commemorations) are left out.
 */
export const MOVING = [
  'passed_house',
  'passed_senate',
  'resolving_differences',
  'passed_both',
  'to_president',
  'vetoed',
  'law',
];

/** The opening view (only bills that moved) applies until the reader filters or searches. */
const unfiltered = (f: Filters) =>
  !f.q && !f.chamber && !f.status && !f.policy && !f.party && !f.sponsor && !f.discussed;
export const movingOnly = (f: Filters) => f.scope === 'moving' && unfiltered(f);

/** In-browser equivalent of the database filters, for the demo build. */
export function filterLocally(bills: DemoBill[], f: Filters, discussed: string[] = []): DemoBill[] {
  const words = f.q.toLowerCase().split(/\s+/).filter(Boolean);
  const out = bills.filter((b) => {
    if (movingOnly(f) && !MOVING.includes(b.status)) return false;
    const house = b.bill_type.startsWith('h');
    if (f.chamber === 'house' && !house) return false;
    if (f.chamber === 'senate' && house) return false;
    if (f.status && b.status !== f.status) return false;
    if (f.policy && b.policy_area !== f.policy) return false;
    if (f.party && b.sponsor_party !== f.party) return false;
    if (f.sponsor && b.sponsor_id !== f.sponsor) return false;
    if (f.discussed && !discussed.includes(b.id)) return false;
    const text = `${b.title} ${b.short_title ?? ''} ${b.summary_text ?? ''}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  if (f.sort === 'introduced') out.sort((a, b) => (b.introduced_date ?? '').localeCompare(a.introduced_date ?? ''));
  return out;
}

export interface Filters {
  q: string;
  chamber: '' | 'house' | 'senate';
  status: string;
  policy: string;
  party: '' | 'D' | 'R' | 'I';
  /** Bioguide id: bills this member sponsored. */
  sponsor: string;
  sort: 'latest' | 'introduced';
  /** Only bills with a published discussion. */
  discussed: boolean;
  /** With no other filter: only bills that moved past committee (the default), or all. */
  scope: 'moving' | 'all';
  page: number;
}

const PAGE_SIZE = 25;
const EMPTY: Filters = {
  q: '',
  chamber: '',
  status: '',
  policy: '',
  party: '',
  sponsor: '',
  sort: 'latest',
  discussed: false,
  scope: 'moving',
  page: 1,
};

function readFilters(): Filters {
  if (typeof window === 'undefined') return EMPTY;
  const p = new URLSearchParams(window.location.search);
  return {
    q: p.get('q') ?? '',
    chamber: (p.get('chamber') as Filters['chamber']) ?? '',
    status: p.get('status') ?? '',
    policy: p.get('policy') ?? '',
    party: (p.get('party') as Filters['party']) ?? '',
    sponsor: /^[A-Z]\d{6}$/.test(p.get('sponsor') ?? '') ? p.get('sponsor')! : '',
    sort: p.get('sort') === 'introduced' ? 'introduced' : 'latest',
    discussed: p.get('discussed') === '1',
    scope: p.get('scope') === 'all' ? 'all' : 'moving',
    page: Math.max(1, Number(p.get('page') ?? 1) || 1),
  };
}

function writeFilters(f: Filters) {
  const p = new URLSearchParams();
  if (f.q) p.set('q', f.q);
  if (f.chamber) p.set('chamber', f.chamber);
  if (f.status) p.set('status', f.status);
  if (f.policy) p.set('policy', f.policy);
  if (f.party) p.set('party', f.party);
  if (f.sponsor) p.set('sponsor', f.sponsor);
  if (f.sort !== 'latest') p.set('sort', f.sort);
  if (f.discussed) p.set('discussed', '1');
  if (f.scope === 'all') p.set('scope', 'all');
  if (f.page > 1) p.set('page', String(f.page));
  const qs = p.toString();
  window.history.replaceState(null, '', qs ? `?${qs}` : window.location.pathname);
}

const isDefault = (f: Filters) => unfiltered(f) && f.scope === 'moving' && f.sort === 'latest' && f.page === 1;

/** Has a filter beside the search words. */
const narrowed = (f: Filters) => !unfiltered({ ...f, q: '' });

/** An estimated count to three significant figures: 12,345 → "12,300". */
const roughly = (n: number) => Number(n.toPrecision(3)).toLocaleString();

/** Build PostgREST filters shared by the table query and the search RPC. */
function restFilters(f: Filters, congress: number, discussed: string[]): Params {
  const params: Params = { congress: `eq.${congress}` };
  // No discussed bills: match nothing.
  if (f.discussed) params.id = discussed.length ? inList(discussed) : 'is.null';
  let select = BILL_LIST_COLUMNS;
  if (f.chamber === 'house') params.bill_type = 'in.(hr,hjres,hconres,hres)';
  if (f.chamber === 'senate') params.bill_type = 'in.(s,sjres,sconres,sres)';
  if (f.status) params.status = `eq.${f.status}`;
  if (movingOnly(f)) params.status = `in.(${MOVING.join(',')})`;
  if (f.policy) params.policy_area = `eq.${f.policy}`;
  if (f.sponsor) params.sponsor_id = `eq.${f.sponsor}`;
  if (f.party) {
    select += ',sponsor:members!inner(party)';
    params['sponsor.party'] = `eq.${f.party}`;
  }
  params.select = select;
  return params;
}

export default function BillExplorer({
  congress,
  initial,
  initialTotal,
  policyAreas,
  local = false,
  discussed = [],
}: Props) {
  const [filters, setFilters] = useState<Filters>(EMPTY);
  const [bills, setBills] = useState<Bill[]>(initial);
  const [total, setTotal] = useState<number | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [error, setError] = useState('');
  const requests = useRef(latestOnly()).current;
  // The search box as typed; it joins the filters on Enter, or with the next filter change.
  const [draft, setDraft] = useState('');
  const [hydrated, setHydrated] = useState(false);
  // Phones show status and topic; chamber, party, sort and discussions sit behind "More filters".
  const [moreFilters, setMoreFilters] = useState(false);

  useEffect(() => {
    const fromUrl = readFilters();
    setFilters(fromUrl);
    setDraft(fromUrl.q);
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    writeFilters(filters);
    // Every change, even one that needs no request, retires the requests before it.
    const isLatest = requests.next();
    if (isDefault(filters) && !local) {
      setBills(initial);
      setTotal(initialTotal ?? null);
      setState('idle');
      return;
    }
    if (local) {
      const matches = filterLocally(initial, filters, discussed);
      setBills(matches.slice((filters.page - 1) * PAGE_SIZE, filters.page * PAGE_SIZE));
      setTotal(matches.length);
      setState('idle');
      return;
    }
    setState('loading');
    (async () => {
      try {
        const params = restFilters(filters, congress, discussed);
        let rows: Bill[];
        let count: number;
        if (filters.q.trim()) {
          // Ranked full-text search; filters apply to the top matches (the count says so).
          rows = await rpc<Bill[]>('search_bills', { q: filters.q.trim(), max_results: SEARCH_CAP }, params);
          count = rows.length;
          rows = rows.slice((filters.page - 1) * PAGE_SIZE, filters.page * PAGE_SIZE);
        } else {
          const order =
            filters.sort === 'introduced'
              ? 'introduced_date.desc.nullslast,number.desc'
              : 'latest_action_date.desc.nullslast,id.asc';
          const result = await selectWithCount<Bill>('bills', {
            ...params,
            order,
            limit: PAGE_SIZE,
            offset: (filters.page - 1) * PAGE_SIZE,
          });
          rows = result.rows;
          count = result.count;
        }
        if (!isLatest()) return;
        setBills(rows);
        setTotal(count);
        setState('idle');
      } catch (e) {
        if (!isLatest()) return;
        setError(
          e instanceof RestError && e.status === 400 ? 'That search could not be understood.' : 'Could not load bills.',
        );
        setState('error');
      }
    })();
  }, [filters, hydrated]);

  const update = (patch: Partial<Filters>) => setFilters((f) => ({ ...f, q: draft.trim(), page: 1, ...patch }));
  const lastPage = total === null ? 1 : Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div>
      <form
        class="explorer-search"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          update({});
        }}
      >
        <div class="explorer-query">
          <label for="bills-q" class="visually-hidden">
            Search bills
          </label>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2" />
            <path d="m20 20-3.5-3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
          </svg>
          <input
            id="bills-q"
            name="q"
            type="search"
            value={draft}
            placeholder="Keyword or bill #"
            onInput={(e) => setDraft(e.currentTarget.value)}
          />
          <button type="submit" class="primary">
            Search
          </button>
        </div>
        <div class={moreFilters ? 'explorer-filters show-all' : 'explorer-filters'} role="group" aria-label="Filters">
          <label for="bills-chamber" class="visually-hidden">
            Chamber
          </label>
          <select
            id="bills-chamber"
            value={filters.chamber}
            class={filters.chamber ? 'filter-secondary is-set' : 'filter-secondary'}
            onChange={(e) => update({ chamber: e.currentTarget.value as Filters['chamber'] })}
          >
            <option value="">Both chambers</option>
            <option value="house">House</option>
            <option value="senate">Senate</option>
          </select>
          <label for="bills-status" class="visually-hidden">
            Status
          </label>
          <select
            id="bills-status"
            value={filters.status}
            class={filters.status ? 'is-set' : ''}
            onChange={(e) => update({ status: e.currentTarget.value })}
          >
            <option value="">Any status</option>
            {BILL_STATUSES.map((s) => (
              <option value={s}>{STATUS_LABELS[s]}</option>
            ))}
          </select>
          <label for="bills-policy" class="visually-hidden">
            Topic
          </label>
          <select
            id="bills-policy"
            value={filters.policy}
            class={filters.policy ? 'is-set' : ''}
            onChange={(e) => update({ policy: e.currentTarget.value })}
          >
            <option value="">All topics</option>
            {policyAreas.map((p) => (
              <option value={p}>{p}</option>
            ))}
          </select>
          <label for="bills-party" class="visually-hidden">
            Sponsor’s party
          </label>
          <select
            id="bills-party"
            value={filters.party}
            class={filters.party ? 'filter-secondary is-set' : 'filter-secondary'}
            onChange={(e) => update({ party: e.currentTarget.value as Filters['party'] })}
          >
            <option value="">Any sponsor party</option>
            <option value="D">Democratic sponsor</option>
            <option value="R">Republican sponsor</option>
            <option value="I">Independent sponsor</option>
          </select>
          {!filters.q && (
            <>
              <label for="bills-sort" class="visually-hidden">
                Sort by
              </label>
              <select
                id="bills-sort"
                value={filters.sort}
                class={filters.sort !== 'latest' ? 'filter-secondary is-set' : 'filter-secondary'}
                onChange={(e) => update({ sort: e.currentTarget.value as Filters['sort'] })}
              >
                <option value="latest">Sort: latest action</option>
                <option value="introduced">Sort: newest introduced</option>
              </select>
            </>
          )}
          {discussed.length > 0 && (
            <button
              type="button"
              class="filter-toggle filter-secondary"
              aria-pressed={filters.discussed}
              onClick={() => update({ discussed: !filters.discussed })}
            >
              Has a discussion
            </button>
          )}
          <button
            type="button"
            class="more-filters"
            aria-expanded={moreFilters}
            onClick={() => setMoreFilters((v) => !v)}
          >
            {moreFilters ? 'Fewer filters' : 'More filters'}
          </button>
          {!isDefault({ ...filters, page: 1 }) && (
            <button
              type="button"
              class="link-button clear-filters"
              onClick={() => {
                setDraft('');
                setFilters(EMPTY);
              }}
            >
              Clear all
            </button>
          )}
        </div>
      </form>

      {filters.sponsor && (
        <p class="notice">
          Showing bills sponsored by <a href={memberHref(filters.sponsor)}>{filters.sponsor}</a>.{' '}
          <button type="button" class="link-button" onClick={() => update({ sponsor: '' })}>
            Clear
          </button>
        </p>
      )}
      <h2 class="visually-hidden">Results</h2>
      <p class="small muted explorer-count" aria-live="polite">
        {state === 'loading'
          ? 'Loading…'
          : state === 'error'
            ? error
            : total === null
              ? 'Most recently active bills'
              : filters.q && !local
                ? matchCount(total, narrowed(filters))
                : `${total > EXACT_COUNT_LIMIT && !isDefault(filters) ? `About ${roughly(total)}` : total.toLocaleString()} ${total === 1 ? 'bill' : 'bills'}${filters.q ? ' matching' : movingOnly(filters) ? ' that moved past committee, latest action first' : ''}`}
        {state === 'idle' && unfiltered(filters) && (
          <>
            {' · '}
            <button
              type="button"
              class="link-button"
              onClick={() => update({ scope: filters.scope === 'moving' ? 'all' : 'moving' })}
            >
              {filters.scope === 'moving' ? 'Show all activity' : 'Only bills that moved'}
            </button>
          </>
        )}
      </p>

      {bills.length === 0 && state === 'idle' ? (
        <p>No bills match those filters.</p>
      ) : (
        <ul class="list" aria-busy={state === 'loading'}>
          {bills.map((b) => (
            <BillListItem bill={b} />
          ))}
        </ul>
      )}

      {total !== null && lastPage > 1 && (
        <nav class="pager" aria-label="Pages">
          <button
            type="button"
            disabled={filters.page <= 1}
            onClick={() => setFilters((f) => ({ ...f, page: f.page - 1 }))}
          >
            Previous
          </button>
          <span>
            Page {filters.page} of {lastPage}
          </span>
          <button
            type="button"
            disabled={filters.page >= lastPage}
            onClick={() => setFilters((f) => ({ ...f, page: f.page + 1 }))}
          >
            Next
          </button>
        </nav>
      )}
    </div>
  );
}
