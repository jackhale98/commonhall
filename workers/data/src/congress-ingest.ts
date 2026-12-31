/**
 * Writes from Supabase's queue of changed members, bills and roll calls
 * (packages/sync/src/federal/congress-data.ts, docs/decisions.md §148). Each request is one
 * D1 transaction and writes only what differs, so sending something twice costs nothing.
 * Nothing is ever deleted here: D1 keeps past Congresses whole.
 */
import type { D1Database, D1PreparedStatement } from './d1.ts';
import { IngestError } from './ingest.ts';

type Row = Record<string, unknown>;

export interface CongressBatch {
  members?: Row[];
  bills?: (Row & { actions: { text: string }[] })[];
  votes?: { vote: Row; positions: { member_id: string; position: string; party: string | null }[] }[];
}

/** Most items one request may carry, so its transaction stays well under D1's time limit. */
export const MAX_CONGRESS_BATCH = 100;

const MEMBER = [
  'bioguide_id',
  'name',
  'sort_name',
  'party',
  'party_name',
  'state',
  'district',
  'chamber',
  'current',
  'photo_url',
  'website',
  'phone',
  'office',
  'contact_form',
  'social',
];
const BILL = [
  'id',
  'congress',
  'bill_type',
  'number',
  'origin_chamber',
  'title',
  'short_title',
  'introduced_date',
  'sponsor_id',
  'policy_area',
  'latest_action_date',
  'latest_action_text',
  'status',
  'text_url',
  'congress_gov_url',
  'law_number',
  'update_date',
  'cosponsors_count',
  'constitution_refs',
  'moving',
  'summary_text',
  'subjects',
  'committees',
  'cosponsors',
  'actions',
];
const VOTE = [
  'id',
  'chamber',
  'congress',
  'session',
  'roll_number',
  'date',
  'question',
  'title',
  'vote_type',
  'majority_requirement',
  'result',
  'bill_id',
  'amendment',
  'yea_total',
  'nay_total',
  'present_total',
  'not_voting_total',
  'source_url',
  'source_updated_at',
  'nomination_id',
];

/** Reported, or placed on a calendar: the same words as Postgres's bills_prerender. */
const REPORTED =
  /reported by|ordered to be reported|reported (with|without) amendment|reported an original measure|placed on (the )?(union|house) calendar|placed on senate legislative calendar/i;

/** Whether a bill gets its own prebuilt page. Stored bills need marking again if this changes. */
export function isMoving(bill: { status?: unknown; actions?: { text: string }[] }): boolean {
  return (
    !['introduced', 'in_committee'].includes(String(bill.status)) ||
    (bill.actions ?? []).some((a) => REPORTED.test(a.text))
  );
}

/** What D1 stores: lists and objects as JSON, booleans as 0 or 1. */
function stored(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return typeof value === 'object' ? JSON.stringify(value) : value;
}

/** Insert, or update when a column differs. RETURNING tells whether it wrote. */
function upsert(db: D1Database, table: string, columns: string[], row: Row): D1PreparedStatement {
  const [key, ...rest] = columns;
  return db
    .prepare(
      `insert into ${table} as t (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')}) ` +
        `on conflict (${key}) do update set ${rest.map((c) => `${c} = excluded.${c}`).join(', ')} ` +
        `where (${rest.map((c) => `t.${c}`).join(', ')}) is not (${rest.map((c) => `excluded.${c}`).join(', ')}) ` +
        `returning ${key}`,
    )
    .bind(...columns.map((c) => stored(row[c])));
}

const need = (rows: unknown, what: string, ok: (r: Row) => boolean): Row[] => {
  if (rows === undefined) return [];
  if (!Array.isArray(rows) || !rows.every((r) => r && typeof r === 'object' && ok(r as Row)))
    throw new IngestError(`${what}: not a list of complete ${what}`);
  return rows as Row[];
};

export async function ingestCongress(db: D1Database, batch: CongressBatch): Promise<{ written: number }> {
  const members = need(batch.members, 'members', (m) => Boolean(m.bioguide_id && m.name));
  const bills = need(batch.bills, 'bills', (b) =>
    Boolean(
      b.id &&
      b.title &&
      b.status &&
      ['actions', 'cosponsors', 'subjects', 'committees'].every((k) => Array.isArray(b[k])),
    ),
  );
  const votes = need(batch.votes, 'votes', (v) =>
    Boolean((v.vote as Row | undefined)?.id && Array.isArray(v.positions)),
  );
  if (members.length + bills.length + votes.length > MAX_CONGRESS_BATCH)
    throw new IngestError(`at most ${MAX_CONGRESS_BATCH} items per batch`);

  const statements = [
    ...members.map((m) => upsert(db, 'members', MEMBER, m)),
    ...bills.map((b) => upsert(db, 'bills', BILL, { ...b, moving: isMoving(b as never) })),
  ];
  for (const { vote, positions } of votes as unknown as NonNullable<CongressBatch['votes']>) {
    const id = vote.id as string;
    // The whole list as one bound value: a House vote has 435 positions.
    const list = JSON.stringify(positions.map((p) => [p.member_id, p.position, p.party]));
    statements.push(
      upsert(db, 'votes', VOTE, vote),
      db
        .prepare(
          `insert into vote_positions as t (vote_id, member_id, position, party)
           select ?1, value ->> 0, value ->> 1, value ->> 2 from json_each(?2) where true
           on conflict (vote_id, member_id) do update set position = excluded.position, party = excluded.party
           where (t.position, t.party) is not (excluded.position, excluded.party)
           returning member_id`,
        )
        .bind(id, list),
      // A position the chamber withdrew (a corrected roll call).
      db
        .prepare(
          `delete from vote_positions where vote_id = ?1
              and member_id not in (select value ->> 0 from json_each(?2)) returning member_id`,
        )
        .bind(id, list),
    );
  }
  if (statements.length === 0) return { written: 0 };
  const results = await db.batch(statements);
  return { written: results.reduce((n, r) => n + r.results.length, 0) };
}
