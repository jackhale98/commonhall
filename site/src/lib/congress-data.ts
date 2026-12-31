/**
 * Bills in Congress, roll calls and members' votes, read from the data Worker
 * (docs/decisions.md §148). Members' own details, committees' rosters and hearings are
 * plain tables (rest.ts).
 */
import type { BillCommittee } from './committees';
import { get, hasDataWorker, rows } from './data-worker';
import type { Bill, BillAction, BillListItem, Cosponsor, Member } from './types';

export type BillRow = BillListItem & { law_number: string | null };
export type MemberRef = Pick<Member, 'bioguide_id' | 'name' | 'party' | 'state' | 'district' | 'chamber'>;
export type Position = 'yea' | 'nay' | 'present' | 'not_voting';

export interface VoteRow {
  id: string;
  chamber: 'house' | 'senate';
  congress: number;
  session: number;
  roll_number: number;
  date: string | null;
  question: string | null;
  title: string | null;
  vote_type: string | null;
  majority_requirement: string | null;
  result: string | null;
  bill_id: string | null;
  amendment: string | null;
  yea_total: number;
  nay_total: number;
  present_total: number;
  not_voting_total: number;
  source_url: string | null;
  nomination_id: string | null;
}

export interface BillQuery {
  congress?: number;
  chamber?: 'house' | 'senate' | '';
  status?: string[];
  policy?: string;
  /** Bioguide id. */
  sponsor?: string;
  party?: 'D' | 'R' | 'I' | '';
  ids?: string[];
  sort?: 'latest' | 'introduced';
  /** Words, or a bill number. */
  q?: string;
  limit: number;
  offset?: number;
}

const BILL_ID = /^\d{2,3}-[a-z]+-\d{1,6}$/;
/** Ids per request. */
const IDS = 90;

/** A page of bills and how many there are in all. A search looks at its 200 best matches. */
export async function findBills(o: BillQuery): Promise<{ rows: BillRow[]; total: number }> {
  const { status, ids, offset, ...rest } = o;
  // An empty list asks for nothing, not for everything.
  if (!hasDataWorker || ids?.length === 0) return { rows: [], total: 0 };
  return (
    (await get<{ rows: BillRow[]; total: number }>('/v1/bills', {
      ...rest,
      q: o.q?.trim(),
      status: status?.join(','),
      ids: ids && [...ids].sort().join(','),
      offset: offset || undefined,
    })) ?? { rows: [], total: 0 }
  );
}

/** Bills by id, most recently active first. */
export async function billsByIds(ids: string[]): Promise<BillRow[]> {
  const wanted = [...new Set(ids)].filter((id) => BILL_ID.test(id)).sort();
  const out: BillRow[] = [];
  for (let i = 0; i < wanted.length; i += IDS)
    out.push(...(await findBills({ ids: wanted.slice(i, i + IDS), limit: IDS })).rows);
  return out.sort((a, b) => (b.latest_action_date ?? '').localeCompare(a.latest_action_date ?? ''));
}

export interface BillRecord {
  bill: Bill;
  sponsor: MemberRef | null;
  actions: Pick<BillAction, 'seq' | 'action_date' | 'text' | 'chamber' | 'source_system'>[];
  cosponsors: { member_id: string; withdrawn_date: string | null; is_original: boolean; member: MemberRef | null }[];
  subjects: string[];
  committees: BillCommittee[];
  votes: VoteRow[];
}

const records = new Map<string, Promise<BillRecord | null>>();

/** A bill with everything its page shows; asked for once per page. Null if it isn't stored. */
export function wholeBill(id: string): Promise<BillRecord | null> {
  if (!hasDataWorker) return Promise.resolve(null);
  if (!records.has(id)) {
    const asked = get<BillRecord>('/v1/bill', { id });
    records.set(id, asked);
    // A failed request isn't remembered, so a later one can succeed.
    asked.catch(() => records.delete(id));
  }
  return records.get(id)!;
}

export interface VoteRecord {
  vote: VoteRow;
  bill: { id: string; short_title: string | null; title: string } | null;
  positions: { member_id: string; position: Position; party: string | null; member: MemberRef | null }[];
}

/** One roll call with every position. Null if it isn't stored. */
export const voteRecord = async (id: string): Promise<VoteRecord | null> =>
  hasDataWorker ? get<VoteRecord>('/v1/vote', { id }) : null;

/** How members voted on every roll call on a bill. */
export const positionsOnBill = (bill: string, members: string[]) =>
  members.length
    ? rows<{ vote_id: string; member_id: string; position: Position }>('/v1/bill-positions', {
        id: bill,
        members: [...members].sort().join(','),
      })
    : Promise.resolve([]);

export type MemberVoteRow = Pick<
  VoteRow,
  'chamber' | 'roll_number' | 'date' | 'question' | 'title' | 'bill_id' | 'result' | 'yea_total' | 'nay_total'
> & { member_id: string; vote_id: string; position: Position; bill_title: string | null };

/** Members' votes, newest roll call first. */
export const memberVotes = (members: string[], limit: number, offset = 0) =>
  rows<MemberVoteRow>('/v1/member-votes', {
    members: [...members].sort().join(','),
    limit,
    offset: offset || undefined,
  });

// ---- For the build --------------------------------------------------------------

/** Every page of a list that is read in id order. */
async function every<T extends { id: string }>(path: string, congress: number): Promise<T[]> {
  if (!hasDataWorker) return [];
  const out: T[] = [];
  for (;;) {
    const answer = await get<{ rows: T[]; page: number }>(path, { congress, after: out.at(-1)?.id });
    out.push(...(answer?.rows ?? []));
    if (!answer || answer.rows.length < answer.page) return out;
  }
}

/** Every bill of a Congress, list columns, most recently active first. */
export const allBills = async (congress: number) =>
  (await every<BillRow>('/v1/congress/bills', congress)).sort(
    (a, b) =>
      (b.latest_action_date ?? '').localeCompare(a.latest_action_date ?? '') ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

export type WholeBill = Bill & {
  actions: BillRecord['actions'];
  cosponsors: Omit<Cosponsor, 'bill_id'>[];
  subjects: string[];
};

/** A Congress's bills that moved, whole: the ones with a prebuilt page. */
export const movingBills = (congress: number) => every<WholeBill>('/v1/congress/whole-bills', congress);

/** Whole bills by id. */
export async function wholeBills(ids: string[]): Promise<WholeBill[]> {
  const out: WholeBill[] = [];
  for (let i = 0; i < ids.length; i += IDS)
    out.push(...(await rows<WholeBill>('/v1/congress/whole-bills', { ids: ids.slice(i, i + IDS).join(',') })));
  return out;
}

/** The committees each bill of a Congress went to. */
export const billReferrals = async (congress: number) =>
  (await every<{ id: string; committees: BillCommittee[] }>('/v1/congress/referrals', congress)).flatMap(
    (b) => b.committees,
  );

/** Every roll call of a Congress, newest first. */
export const allVotes = (congress: number) => rows<VoteRow>('/v1/votes', { congress });

export interface MemberStats {
  votes: {
    member_id: string;
    total_votes: number;
    votes_cast: number;
    missed: number;
    with_party: number;
    party_line_votes: number;
  }[];
  unity: {
    member_id: string;
    congress: number;
    chamber: 'house' | 'senate';
    party: 'D' | 'R';
    party_votes: number;
    with_party: number;
  }[];
  cosponsored: { member_id: string; cosponsored: number }[];
}

export const memberStats = async (congress: number): Promise<MemberStats> =>
  (hasDataWorker ? await get<MemberStats>('/v1/congress/member-stats', { congress }) : null) ?? {
    votes: [],
    unity: [],
    cosponsored: [],
  };
