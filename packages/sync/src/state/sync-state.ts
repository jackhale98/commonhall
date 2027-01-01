/**
 * Hourly state sync from Open States: current-session bills (trimmed to
 * essentials) for all 50 states and DC. Legislators and committees come from the
 * weekly "Load state people and committees" workflow instead (people.ts), so every
 * API request goes on bills.
 *
 * Open States' free-tier limits are low (about 500 requests a day), so the job:
 *  - spends at most a daily request budget (shared `api_usage`, per UTC day);
 *  - spaces requests out (the client's minIntervalMs);
 *  - reads bills in rounds that alternate first-class states (Massachusetts,
 *    Connecticut) with each other state in turn, so first-class states together
 *    get about half the requests and every state moves forward every night.
 *
 * A state's first load reads newest-updated bills first (page by page), so its
 * recent bills appear after one request; it remembers the newest timestamp seen at
 * the start. When the load reaches the end (or bills an earlier load already
 * stored), the state switches to the nightly catch-up: oldest-update first with
 * `updated_since`, always page 1, which cannot skip bills the way page offsets can.
 * Anything updated during the first load is newer than that starting timestamp, so
 * the catch-up gets it. New-bill feed events are only written once a state's first
 * full load is done.
 */
import { safeUrl } from '@civic/congress-client';
import {
  BudgetExhaustedError,
  HttpError,
  RateLimitedError,
  currentSession,
  jurisdictionToState,
  stateJurisdiction,
  type OSBill,
  type OSPerson,
  type OSSession,
  type OpenStatesClient,
} from '@civic/congress-client';
import { toDate } from '../text.ts';
import { hash, type FeedEventRow } from '../federal/events.ts';
import type { JobRun } from '../job.ts';
import type { IngestItem } from './state-data.ts';

export const STATE_JOB = 'state';
export const OPENSTATES_API = 'openstates';
/** Requests a UTC day, a margin below the free tier's 500. */
export const OPENSTATES_DAILY = 450;
/**
 * Address lookups' part of it (state/reps.ts); the bill sync has the rest. Lookups past it
 * match districts against our own legislators instead, so a busy day neither breaks lookups
 * nor stops the sync.
 */
export const GEO_DAILY_SHARE = 75;

/** 50 states and DC: the legislatures Open States covers. */
export const STATES = [
  'AL',
  'AK',
  'AZ',
  'AR',
  'CA',
  'CO',
  'CT',
  'DE',
  'DC',
  'FL',
  'GA',
  'HI',
  'ID',
  'IL',
  'IN',
  'IA',
  'KS',
  'KY',
  'LA',
  'ME',
  'MD',
  'MA',
  'MI',
  'MN',
  'MS',
  'MO',
  'MT',
  'NE',
  'NV',
  'NH',
  'NJ',
  'NM',
  'NY',
  'NC',
  'ND',
  'OH',
  'OK',
  'OR',
  'PA',
  'RI',
  'SC',
  'SD',
  'TN',
  'TX',
  'UT',
  'VT',
  'VA',
  'WA',
  'WV',
  'WI',
  'WY',
];

/** Session dates are read once a day (one request for every state), so a session's start and end show soon after Open States records them. */
const SESSIONS_EVERY_MS = 24 * 3_600_000;
/** Sooner when a state has none: it was missing from the last list. */
const SESSIONS_RETRY_MS = 3 * 3_600_000;
/** How often a loaded state (other than a first-class one) is checked for changes. */
const CATCH_UP_EVERY_MS = 20 * 3_600_000;

export interface StateBillsCursor {
  session: string;
  /** Catch-up: bills updated since this time (oldest first). */
  since?: string;
  page?: number;
  filled?: boolean;
  lastRun?: string;
  /** First load (newest first): the newest updated_at when it began, and the next page. */
  newest?: string;
  backPage?: number;
  /** First load can stop at bills updated before this: an earlier load stored them. */
  stopAt?: string;
  /** When Open States' count of the session's bills was last recorded (state_bill_counts). */
  totalAt?: string;
  /** The last turn left pages unread, so the next run goes on with it. */
  more?: boolean;
  /** When the session was last read again because bills were missing. */
  rereadAt?: string;
  /** First-class states: the stored bills carry their detail (histories, roll calls). */
  detail?: boolean;
}

/** Open States' count of a session's bills is recorded about weekly per state (one request). */
const TOTAL_EVERY_MS = 7 * 86_400_000;

/** A session short of bills is read again at most this often: the gap may be Open States' own. */
const REREAD_EVERY_MS = 30 * 86_400_000;
/** Bills short before a session is read again (and at least 1%): a few come and go upstream. */
const REREAD_SHORT = 20;

export interface StateCursor extends Record<string, unknown> {
  sessions?: Record<string, string>;
  sessionsCheckedAt?: string;
  bills?: Record<string, StateBillsCursor>;
}

/** Where the bills are kept: Cloudflare D1 (workers/sync) or, until that takes over, Postgres. */
export interface StateStore {
  saveSessions(state: string, sessions: OSSession[]): Promise<void>;
  /** A state moved on to this session; returns rows removed (D1 keeps every session, decisions §146). */
  startSession(state: string, session: string): Promise<number>;
  /** How many things of each state's people follow, discuss or asked to discuss. */
  demand(): Promise<Map<string, number>>;
  /** How many bills we lack of those Open States last counted in a state's session, and its count. */
  short(state: string, session: string): Promise<{ short: number; total: number }>;
  /** Record how many bills Open States lists for a state's session, for the coverage line. */
  recordTotal(state: string, session: string, total: number): Promise<void>;
  /** Whether any of a state's bills in a session has its history stored. */
  hasActions(state: string, session: string): Promise<boolean>;
  /** Write a page of bills and, when `filled`, feed events for new ones; returns rows written. */
  writeBills(bills: OSBill[], filled: boolean): Promise<number>;
}

/** The part of a job run the sync uses, whichever runner it is under. */
export type StateRun = Pick<JobRun<StateCursor>, 'cursor' | 'rowsWritten' | 'log' | 'outOfTime' | 'checkpoint'>;

export interface SyncStateOptions {
  client: OpenStatesClient;
  now?: () => Date;
  /** At most this many pages of bills per state per run. Default 60. */
  pagesPerState?: number;
  /** Only these states (e.g. for a manual run). */
  states?: string[];
}

export function stateBillRow(bill: OSBill): Record<string, unknown> | null {
  const state = jurisdictionToState(bill.jurisdiction?.id ?? '');
  if (!state) return null;
  const sponsor = bill.sponsorships?.find((s) => s.primary) ?? bill.sponsorships?.[0];
  const chamber = bill.from_organization?.classification;
  return {
    id: bill.id,
    state,
    session: bill.session,
    identifier: bill.identifier,
    title: bill.title?.trim() || bill.identifier,
    chamber: chamber === 'upper' || chamber === 'lower' || chamber === 'legislature' ? chamber : null,
    classification: bill.classification?.[0] ?? null,
    first_action_date: toDate(bill.first_action_date),
    latest_action_date: toDate(bill.latest_action_date),
    latest_action_text: bill.latest_action_description?.trim() || null,
    latest_passage_date: toDate(bill.latest_passage_date),
    primary_sponsor_id: sponsor?.person?.id ?? null,
    primary_sponsor_name: sponsor?.person?.name ?? sponsor?.name ?? null,
    openstates_url: safeUrl(bill.openstates_url),
    updated_at: bill.updated_at ?? null,
    subjects: [...new Set((bill.subject ?? []).map((t) => t.trim()).filter(Boolean))].slice(0, 12),
    // Only when the summary was asked for (first-class states), so others keep theirs.
    ...(bill.abstracts ? { abstract: bill.abstracts[0]?.abstract?.trim() || null } : {}),
  };
}

/** Every sponsor of a bill, primary first, in Open States' order. */
export function stateBillSponsorRows(bill: OSBill): Record<string, unknown>[] {
  const list = [...(bill.sponsorships ?? [])].filter((s) => s.person?.name ?? s.name);
  list.sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)));
  return list.map((s, i) => ({
    bill_id: bill.id,
    seq: i,
    person_id: s.person?.id ?? null,
    name: (s.person?.name ?? s.name).trim(),
    is_primary: Boolean(s.primary),
    classification: s.classification ?? null,
  }));
}

/** A first-class bill's actions, oldest first. */
export function stateBillActionRows(bill: OSBill): Record<string, unknown>[] {
  return [...(bill.actions ?? [])]
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.date ?? '').localeCompare(b.date ?? ''))
    .map((a, i) => {
      const chamber = a.organization?.classification;
      return {
        bill_id: bill.id,
        seq: i,
        action_date: toDate(a.date),
        description: a.description.trim(),
        chamber: chamber === 'upper' || chamber === 'lower' || chamber === 'legislature' ? chamber : null,
        classification: a.classification ?? [],
      };
    });
}

/**
 * Floor votes only: a vote taken by a chamber (or a one-house legislature). Committee
 * votes (organization classification "committee") are left out: they are a large share
 * of Connecticut's roll calls and the site shows chamber votes. A vote with no
 * organization is kept.
 */
export function isFloorVote(v: { organization?: { classification?: string } }): boolean {
  const c = v.organization?.classification;
  return !c || c === 'upper' || c === 'lower' || c === 'legislature';
}

/** A first-class bill's floor roll calls, each with how every legislator voted. */
export function stateVoteRows(
  bill: OSBill,
  state: string,
): { vote: Record<string, unknown>; positions: Record<string, unknown>[] }[] {
  return (bill.votes ?? [])
    .filter((v) => v.id?.startsWith('ocd-vote/') && isFloorVote(v))
    .map((v) => {
      const count = (option: string) => v.counts?.find((c) => c.option === option)?.value ?? 0;
      const total = (v.counts ?? []).reduce((n, c) => n + c.value, 0);
      const chamber = v.organization?.classification;
      return {
        vote: {
          id: v.id,
          bill_id: bill.id,
          state,
          vote_date: toDate(v.start_date),
          motion: v.motion_text?.trim() || null,
          result: v.result ?? null,
          chamber: chamber === 'upper' || chamber === 'lower' || chamber === 'legislature' ? chamber : null,
          yes: count('yes'),
          no: count('no'),
          other: total - count('yes') - count('no'),
        },
        positions: (v.votes ?? []).map((p, i) => ({
          vote_id: v.id,
          seq: i,
          person_id: p.voter?.id ?? null,
          name: (p.voter?.name ?? p.voter_name).trim(),
          option: p.option.toLowerCase(),
        })),
      };
    });
}

export function stateLegislatorRow(person: OSPerson): Record<string, unknown> | null {
  const state = jurisdictionToState(person.jurisdiction?.id ?? '');
  if (!state) return null;
  const role = person.current_role;
  const chamber = role?.org_classification;
  return {
    id: person.id,
    name: person.name,
    party: person.party ?? null,
    state,
    chamber: chamber === 'upper' || chamber === 'lower' || chamber === 'legislature' ? chamber : null,
    district: role?.district !== undefined && role?.district !== null ? String(role.district) : null,
    title: role?.title ?? null,
    photo_url: safeUrl(person.image),
    email: person.email || null,
    openstates_url: safeUrl(person.openstates_url),
    current: true,
    updated_at: person.updated_at ?? null,
  };
}

/**
 * When a change belongs in the feed. States date some actions ahead ("Effective 3/12/28", bills
 * filed for a session that hasn't opened); those are news when we learn of them, not on top of
 * the feed until that day comes.
 */
function eventTime(date: unknown, now = new Date()): string {
  const noon = date ? `${String(date)}T12:00:00.000Z` : null;
  return noon && Date.parse(noon) < now.getTime() + 86_400_000 ? noon : now.toISOString();
}

export function stateBillEvents(
  row: Record<string, unknown>,
  previous: { latest_action_date: string | null; latest_action_text: string | null } | undefined,
  filled: boolean,
): FeedEventRow[] {
  const label = `${row.state} ${row.identifier}`;
  const payload = { label, title: row.title, openstates_url: row.openstates_url, state: row.state };
  const events: FeedEventRow[] = [];
  if (!previous && filled) {
    events.push({
      target_type: 'state_bill',
      target_id: row.id as string,
      kind: 'new_bill',
      member_type: row.primary_sponsor_id ? 'state_legislator' : null,
      member_id: (row.primary_sponsor_id as string | null) ?? null,
      occurred_at: eventTime(row.first_action_date),
      summary: `${label} introduced: ${row.title}`,
      payload,
      dedupe_key: `state_new:${row.id}`,
    });
  }
  const changed =
    previous &&
    row.latest_action_text &&
    (previous.latest_action_text !== row.latest_action_text || previous.latest_action_date !== row.latest_action_date);
  if (changed) {
    events.push({
      target_type: 'state_bill',
      target_id: row.id as string,
      kind: 'action',
      member_type: null,
      member_id: null,
      occurred_at: eventTime(row.latest_action_date),
      summary: `${label}: ${row.latest_action_text}`,
      payload: { ...payload, text: row.latest_action_text, action_date: row.latest_action_date },
      dedupe_key: `state_action:${row.id}:${row.latest_action_date ?? ''}:${hash(String(row.latest_action_text))}`,
    });
  }
  return events;
}

/** The same page as the data Worker takes it: each bill, with its detail for first-class states. */
export async function stateDataItems(
  bills: OSBill[],
  partiesOf: (people: string[]) => Promise<Map<string, string | null>>,
): Promise<IngestItem[]> {
  const items: IngestItem[] = [];
  const firstClass: OSBill[] = [];
  for (const bill of bills) {
    const row = stateBillRow(bill);
    if (!row) continue;
    const item: IngestItem = { bill: row };
    if (FIRST_CLASS_STATES.includes(row.state as string)) {
      firstClass.push(bill);
      const drop = ({ bill_id: _id, ...rest }: Record<string, unknown>) => rest;
      if (bill.sponsorships) item.sponsors = stateBillSponsorRows(bill).map(drop);
      if (bill.actions) item.actions = stateBillActionRows(bill).map(drop);
    }
    items.push(item);
  }
  // Roll calls carry each legislator's party, so the Worker can work out party unity.
  const votes = new Map(
    firstClass
      .filter((b) => b.votes)
      .map((b) => [b.id, stateVoteRows(b, jurisdictionToState(b.jurisdiction?.id ?? '')!)]),
  );
  const people = [
    ...new Set([...votes.values()].flat().flatMap((v) => v.positions.map((p) => p.person_id as string | null))),
  ].filter((id): id is string => Boolean(id));
  const party = people.length ? await partiesOf(people) : new Map<string, string | null>();
  for (const item of items) {
    const list = votes.get(item.bill.id as string);
    if (!list) continue;
    item.votes = list.map(({ vote: { bill_id: _id, ...vote }, positions }) => ({
      vote,
      positions: positions.map(({ vote_id: _v, ...p }) => ({ ...p, party: party.get(p.person_id as string) ?? null })),
    }));
  }
  return items;
}

/**
 * First-class states: synced first every run, with full histories, floor roll calls and
 * summaries, and prerendered pages for bills that moved (see docs/decisions.md).
 */
export const FIRST_CLASS_STATES = ['MA', 'CT'];
/** What first-class states' bill requests also return: full history, roll calls and summary. */
const FIRST_CLASS_DETAIL = ['actions', 'votes', 'abstracts'];

/** First-class states, then states people follow or saved in their profile, then least recently synced. */
function stateOrder(demand: Map<string, number>, cursor: StateCursor, only?: string[]): string[] {
  const pool = only ?? STATES;
  return [...pool].sort((a, b) => {
    const first = Number(FIRST_CLASS_STATES.includes(b)) - Number(FIRST_CLASS_STATES.includes(a));
    if (first !== 0) return first;
    const unfilledA = cursor.bills?.[a]?.filled ? 1 : 0;
    const unfilledB = cursor.bills?.[b]?.filled ? 1 : 0;
    const d = (demand.get(b) ?? 0) - (demand.get(a) ?? 0);
    if (d !== 0) return d;
    const lastA = cursor.bills?.[a]?.lastRun ?? '';
    const lastB = cursor.bills?.[b]?.lastRun ?? '';
    if (lastA !== lastB) return lastA.localeCompare(lastB);
    return unfilledA - unfilledB;
  });
}

/**
 * One round of bill pages: first-class states take turns in the odd slots and the
 * other states in the even ones, so first-class states together get about half the
 * requests however many there are, and each state gets at least one turn.
 */
export function billRound(first: string[], others: string[]): string[] {
  if (first.length === 0) return others;
  if (others.length === 0) return first;
  const n = Math.max(first.length, others.length);
  return Array.from({ length: n }, (_, i) => [first[i % first.length]!, others[i % others.length]!]).flat();
}

async function refreshSessions(
  store: StateStore,
  client: OpenStatesClient,
  cursor: StateCursor,
  now: Date,
): Promise<number> {
  const jurisdictions = await client.jurisdictions();
  let written = 0;
  const sessions = { ...(cursor.sessions ?? {}) };
  const bills = { ...(cursor.bills ?? {}) };
  for (const j of jurisdictions) {
    const state = jurisdictionToState(j.id);
    if (!state || !STATES.includes(state)) continue;
    const all = j.legislative_sessions ?? [];
    await store.saveSessions(state, all);
    let session = currentSession(all, now);
    if (!session) continue;
    // Never step back to an earlier session than the one held: its bills are gone, and
    // going back would drop the newer ones and load it all again. (Until December 2026
    // a state moved to its next session as soon as Open States listed it.)
    const held = all.find((x) => x.identifier === sessions[state]);
    if (held?.start_date && held.start_date > (session.start_date ?? '')) session = held;
    if (sessions[state] && sessions[state] !== session.identifier) {
      // A new session: start over for this state.
      written += await store.startSession(state, session.identifier);
      bills[state] = { session: session.identifier };
    }
    sessions[state] = session.identifier;
    bills[state] ??= { session: session.identifier };
  }
  cursor.sessions = sessions;
  cursor.bills = bills;
  cursor.sessionsCheckedAt = now.toISOString();
  return written;
}

async function recordTotal(store: StateStore, state: string, session: string, total: number | undefined) {
  if (total !== undefined) await store.recordTotal(state, session, total);
}

/**
 * One page of a state's bills: newest first during its first load, then the nightly
 * catch-up (oldest update first since the last one seen). Returns true when the state
 * has nothing more to read this run.
 */
async function billPage(
  run: StateRun,
  store: StateStore,
  client: OpenStatesClient,
  cursor: StateCursor,
  state: string,
  now: Date,
): Promise<boolean> {
  const session = cursor.sessions![state]!;
  const bc: StateBillsCursor = { ...(cursor.bills?.[state] ?? { session }) };
  if (FIRST_CLASS_STATES.includes(state) && !bc.detail) {
    // A state made first-class after its bills were loaded without their detail: read
    // the session once more, newest first, with histories and roll calls. (Checked once:
    // Massachusetts already has its histories.)
    if (bc.filled && !(await store.hasActions(state, session))) {
      run.log('sync-state: reading the session again with its detail', { state });
      bc.filled = false;
      for (const key of ['since', 'page', 'backPage', 'stopAt', 'newest'] as const) delete bc[key];
    }
    bc.detail = true;
  }
  let done: boolean;
  if (!bc.filled) {
    // First load, newest first. A state part-loaded by the older oldest-first load keeps
    // those bills: this load stops when it reaches them.
    if (bc.backPage === undefined) {
      bc.stopAt = bc.since;
      bc.backPage = 1;
      bc.page = 1;
    }
    const page = bc.backPage;
    const result = await client.bills({
      jurisdiction: stateJurisdiction(state),
      session,
      sort: 'updated_desc',
      page,
      include: FIRST_CLASS_STATES.includes(state) ? FIRST_CLASS_DETAIL : undefined,
    });
    if (page === 1) {
      bc.newest = result.results[0]?.updated_at ?? bc.newest;
      await recordTotal(store, state, session, result.pagination?.total_items);
      bc.totalAt = now.toISOString();
    }
    run.rowsWritten += await store.writeBills(result.results, false);
    const oldest = result.results.at(-1)?.updated_at;
    done =
      result.results.length === 0 ||
      page >= (result.pagination?.max_page ?? 1) ||
      Boolean(bc.stopAt && oldest && oldest < bc.stopAt) ||
      // Read again for missing bills: stop once they are all here.
      Boolean(bc.rereadAt && (await store.short(state, session)).short === 0);
    if (done) {
      // Loaded: from now on, catch up from the newest bill seen when the load began.
      bc.filled = true;
      bc.since = bc.newest ?? bc.since;
      bc.page = 1;
      delete bc.backPage;
      delete bc.stopAt;
      delete bc.newest;
    } else bc.backPage = page + 1;
  } else {
    if (!bc.totalAt || now.getTime() - Date.parse(bc.totalAt) > TOTAL_EVERY_MS) {
      // The session's newest page: its pagination counts every bill in the session.
      const newest = await client.bills({
        jurisdiction: stateJurisdiction(state),
        session,
        sort: 'updated_desc',
        page: 1,
      });
      run.rowsWritten += await store.writeBills(newest.results, true);
      await recordTotal(store, state, session, newest.pagination?.total_items);
      bc.totalAt = now.toISOString();
    }
    const page = bc.page ?? 1;
    const result = await client.bills({
      jurisdiction: stateJurisdiction(state),
      session,
      updatedSince: bc.since,
      sort: 'updated_asc',
      page,
      include: FIRST_CLASS_STATES.includes(state) ? FIRST_CLASS_DETAIL : undefined,
    });
    run.rowsWritten += await store.writeBills(result.results, true);
    const last = result.results.at(-1)?.updated_at;
    done = result.results.length === 0 || page >= (result.pagination?.max_page ?? 1);
    if (done) {
      if (last) bc.since = last;
      bc.page = 1;
    } else if (last && last !== bc.since) {
      bc.since = last;
      bc.page = 1;
    } else {
      // A full page sharing one timestamp: step through pages at this timestamp.
      bc.page = page + 1;
    }
    const reread = bc.rereadAt ? Date.parse(bc.rereadAt) : 0;
    if (done && now.getTime() - reread > REREAD_EVERY_MS) {
      const { short, total } = await store.short(state, session);
      if (short > Math.max(REREAD_SHORT, total / 100)) {
        run.log('sync-state: reading the session again for missing bills', { state, short });
        bc.rereadAt = now.toISOString();
        bc.filled = false;
        bc.backPage = 1;
        done = false;
      }
    }
  }
  bc.more = !done;
  bc.lastRun = now.toISOString();
  cursor.bills = { ...(cursor.bills ?? {}), [state]: bc };
  await run.checkpoint(cursor);
  return done;
}

export async function syncStateBills(
  run: StateRun,
  store: StateStore,
  options: SyncStateOptions,
): Promise<StateCursor> {
  const cursor = await readStates(run, store, options);
  // After the other states' bills, so one missing state doesn't stop them.
  // (With the day's requests spent before the first list, there is nothing to check yet.)
  const { sessions } = cursor;
  const missing = sessions ? (options.states ?? STATES).filter((state) => !sessions[state]) : [];
  if (missing.length > 0) throw new Error(`Open States listed no session for ${missing.join(', ')}`);
  return cursor;
}

async function readStates(run: StateRun, store: StateStore, options: SyncStateOptions): Promise<StateCursor> {
  const { client } = options;
  const now = options.now ?? (() => new Date());
  const cursor: StateCursor = structuredClone(run.cursor ?? {});
  const pagesPerState = options.pagesPerState ?? 60;

  try {
    const checked = cursor.sessionsCheckedAt ? new Date(cursor.sessionsCheckedAt).getTime() : 0;
    const complete = (options.states ?? STATES).every((state) => cursor.sessions?.[state]);
    const every = complete ? SESSIONS_EVERY_MS : SESSIONS_RETRY_MS;
    if (now().getTime() - checked > every || !cursor.sessions) {
      run.rowsWritten += await refreshSessions(store, client, cursor, now());
      await run.checkpoint(cursor);
    }
    const order = stateOrder(await store.demand(), cursor, options.states).filter((state) => cursor.sessions?.[state]);

    // Bills in rounds: a first-class state (taking turns among them) alternates with
    // each other state in turn, so first-class states share about half the requests.
    const pages = new Map<string, number>();
    // Loaded states catch up once a day (first-class states every run), so the checks
    // don't use up the budget that first loads need.
    const caughtUp = new Set(
      order.filter((st) => {
        const bc = cursor.bills?.[st];
        return (
          bc?.filled &&
          !bc.more &&
          !FIRST_CLASS_STATES.includes(st) &&
          bc.lastRun &&
          now().getTime() - new Date(bc.lastRun).getTime() < CATCH_UP_EVERY_MS
        );
      }),
    );
    const busy = (state: string) => !caughtUp.has(state) && (pages.get(state) ?? 0) < pagesPerState;
    for (;;) {
      const first = order.filter((st) => FIRST_CLASS_STATES.includes(st) && busy(st));
      const others = order.filter((st) => !FIRST_CLASS_STATES.includes(st) && busy(st));
      if (first.length === 0 && others.length === 0) break;
      const round = billRound(first, others);
      for (const state of round) {
        if (!busy(state)) continue;
        if (run.outOfTime() || client.budget.exhausted) return cursor;
        const done = await billPage(run, store, client, cursor, state, now());
        pages.set(state, (pages.get(state) ?? 0) + 1);
        if (done) caughtUp.add(state);
      }
    }
  } catch (error) {
    // Refused before our own budget was spent: said as a failure, or the sync only looks slow.
    if (error instanceof RateLimitedError) {
      throw new Error(`Open States refused more requests (429) after ${client.budget.used} this run`, { cause: error });
    }
    if (error instanceof BudgetExhaustedError) {
      run.log('Open States budget used up; will continue next run');
      return cursor;
    }
    if (error instanceof HttpError && error.status === 401) {
      throw new Error('Open States rejected the API key (401).', { cause: error });
    }
    throw error;
  }
  return cursor;
}
