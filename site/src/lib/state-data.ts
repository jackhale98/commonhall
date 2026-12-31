/**
 * State bills, their histories and roll calls, read from CommonHall's data Worker
 * (workers/data, docs/decisions.md §133 and §147) at build time and by the islands.
 * Everything else about a state (legislators, committees, budgets) is a plain
 * table (rest.ts).
 */
import { get, hasDataWorker, rows } from './data-worker';
import type { StateBill } from './types';

export interface StateBillPage {
  rows: StateBill[];
  total: number;
}

/** One page of a session's bills, most recently active first; with `q`, those matching it. */
export async function listStateBills(o: {
  state: string;
  session: string;
  q?: string;
  limit: number;
  offset?: number;
}): Promise<StateBillPage> {
  if (!hasDataWorker) return { rows: [], total: 0 };
  const { state, session, q, limit, offset } = o;
  return (
    (await get<StateBillPage>('/v1/state-bills', {
      state,
      session,
      q: q?.trim(),
      limit,
      offset: offset || undefined,
    })) ?? {
      rows: [],
      total: 0,
    }
  );
}

/** Ids per request: keeps the address well under Cloudflare's limit. */
const IDS = 100;

/** Bills by id, whatever their session, most recently active first. */
export async function stateBillsByIds(ids: string[], state?: string): Promise<StateBill[]> {
  const wanted = [...new Set(ids)].filter((id) => /^ocd-bill\/[0-9a-f-]{36}$/.test(id)).sort();
  const out: StateBill[] = [];
  for (let i = 0; i < wanted.length; i += IDS)
    out.push(...(await rows<StateBill>('/v1/state-bills', { ids: wanted.slice(i, i + IDS).join(','), state })));
  return out.sort((a, b) => (b.latest_action_date ?? '').localeCompare(a.latest_action_date ?? ''));
}

/** A state's bills with one of these numbers, from every session held, most recent first. */
export const stateBillsByNumber = (state: string, identifiers: string[]) =>
  rows<StateBill>('/v1/state-bills', { state, identifiers: identifiers.join(',') });

export interface StateBillSponsor {
  seq: number;
  person_id: string | null;
  name: string;
  is_primary: boolean;
}

export interface StateBillAction {
  seq: number;
  action_date: string | null;
  description: string;
  chamber: string | null;
}

export interface StateVote {
  id: string;
  vote_date: string | null;
  motion: string | null;
  result: string | null;
  chamber: string | null;
  yes: number;
  no: number;
  other: number;
}

export interface StateBillRecord {
  bill: StateBill & { abstract: string | null; subjects: string[] };
  sponsors: StateBillSponsor[];
  actions: StateBillAction[];
  votes: StateVote[];
}

const details = new Map<string, Promise<StateBillRecord | null>>();

/** One bill with its summary, sponsors, history and roll calls. Asked once per page view: two islands use it. */
export function stateBillRecord(id: string): Promise<StateBillRecord | null> {
  if (!hasDataWorker) return Promise.resolve(null);
  let detail = details.get(id);
  if (!detail) {
    detail = get<StateBillRecord>('/v1/state-bill', { id });
    details.set(id, detail);
    detail.catch(() => details.delete(id));
  }
  return detail;
}

export interface StateVotePosition {
  person_id: string | null;
  name: string;
  option: string;
}

/** How each legislator voted on a roll call, by name. */
export const stateVotePositions = (voteId: string) => rows<StateVotePosition>('/v1/state-vote', { id: voteId });

type RecordBill = Pick<
  StateBill,
  'id' | 'session' | 'identifier' | 'title' | 'latest_action_date' | 'latest_action_text'
>;

/** The most votes or bills the Worker returns for one legislator, newest first (LEGISLATOR_LIMIT there). */
export const LEGISLATOR_CAP = 500;

export interface StateLegislatorRecord {
  sponsored: (RecordBill & { is_primary: boolean })[];
  /** Bills naming them as main sponsor: some were stored before every sponsor was kept. */
  primary: RecordBill[];
  votes: {
    option: string;
    vote_id: string;
    vote_date: string | null;
    motion: string | null;
    result: string | null;
    bill_id: string;
    identifier: string;
    title: string;
  }[];
  unity: { party_votes: number; with_party: number } | null;
}

/** A legislator's sponsored bills, votes and party-line record, from every session held. */
export async function stateLegislatorRecord(personId: string): Promise<StateLegislatorRecord> {
  const record = hasDataWorker ? await get<StateLegislatorRecord>('/v1/state-legislator', { id: personId }) : null;
  return record ?? { sponsored: [], primary: [], votes: [], unity: null };
}

/** Massachusetts and Connecticut bills worth a prebuilt page, from every session held. */
export const notableStateBills = () => rows<StateBill>('/v1/state-bills/notable');

export interface StateSessionCount {
  state: string;
  session: string;
  loaded: number;
}

/** How many bills are held for each state and session. */
export const stateSessionCounts = () => rows<StateSessionCount>('/v1/coverage');
