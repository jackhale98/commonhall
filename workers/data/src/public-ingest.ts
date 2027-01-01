/**
 * Writes from Supabase's queue of changed public rows (packages/sync/src/public-data.ts,
 * docs/decisions.md §149). Rows travel in groups that share one value ("the members of this
 * committee"); a group is replaced whole, so a row gone there goes here too. Only what
 * differs is written, and each request is one D1 transaction.
 */
import type { D1Database, D1PreparedStatement } from './d1.ts';
import { IngestError } from './ingest.ts';
import { FIRST_OWN_EVENT, movedTables } from './jobs.ts';
import { COPIED, tableOf, type Table } from './tables.ts';

type Row = Record<string, unknown>;

export interface PublicBatch {
  tables?: Record<string, { groups: string[]; rows: Row[] }>;
}

/** Most groups one request may carry. */
export const MAX_GROUPS = 500;
/** One bound value stays under D1's 2 MB. */
const MAX_VALUE = 1_000_000;

/** The rows as JSON lists, each short enough to bind. */
function chunks(rows: Row[]): string[] {
  const out: string[] = [];
  let part: string[] = [];
  let size = 0;
  for (const row of rows) {
    const text = JSON.stringify(row);
    if (size + text.length > MAX_VALUE && part.length > 0) {
      out.push(`[${part.join(',')}]`);
      part = [];
      size = 0;
    }
    part.push(text);
    size += text.length + 1;
  }
  if (part.length > 0) out.push(`[${part.join(',')}]`);
  return out;
}

function replace(db: D1Database, name: string, t: Table, groups: string[], rows: Row[]): D1PreparedStatement[] {
  const columns = [...t.columns.keys()];
  const rest = columns.filter((c) => !t.key.includes(c));
  const differs = `(${rest.map((c) => `t.${c}`).join(', ')}) is not (${rest.map((c) => `excluded.${c}`).join(', ')})`;
  const value = t.columns.get(t.group!) === 'int' ? 'cast(value as integer)' : 'value';
  return [
    // First, so a row that took over another's key can't meet the old one.
    db
      .prepare(
        `delete from ${name} where ${t.group} in (select ${value} from json_each(?1)) ` +
          `and (${t.key.join(', ')}) not in (select ${t.key.map((_, i) => `value ->> ${i}`).join(', ')} from json_each(?2)) returning 1`,
      )
      .bind(JSON.stringify(groups), JSON.stringify(rows.map((r) => t.key.map((c) => r[c])))),
    ...chunks(rows).map((list) =>
      db
        .prepare(
          `insert into ${name} as t (${columns.join(', ')}) ` +
            `select ${columns.map((c) => `value ->> '$.${c}'`).join(', ')} from json_each(?) where true ` +
            `on conflict (${t.key.join(', ')}) do ` +
            (rest.length > 0
              ? `update set ${rest.map((c) => `${c} = excluded.${c}`).join(', ')} where ${differs} `
              : 'nothing ') +
            'returning 1',
        )
        .bind(list),
    ),
  ];
}

export async function ingestPublic(db: D1Database, batch: PublicBatch): Promise<{ written: number }> {
  const statements: D1PreparedStatement[] = [];
  let count = 0;
  const moved = await movedTables(db, Object.keys(batch.tables ?? {}));
  for (const [name, sent] of Object.entries(batch.tables ?? {})) {
    const t = tableOf(name);
    if (!t?.group) throw new IngestError(`${name}: not a copied table`);
    // A job here writes this table now; what Supabase still holds of it is out of date.
    if (moved.has(name)) continue;
    if (!Array.isArray(sent?.groups) || !Array.isArray(sent.rows))
      throw new IngestError(`${name}: needs groups and rows`);
    const groups = new Set(sent.groups);
    for (const row of sent.rows) {
      if (t.key.some((k) => row?.[k] === undefined || row[k] === null) || !groups.has(String(row[t.group])))
        throw new IngestError(`${name}: a row without its key or outside the groups sent`);
      // A column renamed or dropped there would otherwise be stored as empty here.
      const missing = [...t.columns.keys()].filter((c) => row[c] === undefined);
      if (missing.length > 0) throw new IngestError(`${name}: rows lack ${missing.join(', ')}`);
    }
    count += groups.size;
    if (groups.size > 0) statements.push(...replace(db, name, t, [...groups], sent.rows));
  }
  if (count > MAX_GROUPS) throw new IngestError(`at most ${MAX_GROUPS} groups per batch`);
  if (statements.length === 0) return { written: 0 };
  const results = await db.batch(statements);
  return { written: results.reduce((n, r) => n + r.results.length, 0) };
}

/** Rows stored per copied table, for the sender's daily comparison, and the tables a job here has taken over. */
export async function publicCounts(db: D1Database): Promise<{ counts: Record<string, number>; moved: string[] }> {
  const moved = await movedTables(db, COPIED);
  const copied = COPIED.filter((name) => !moved.has(name));
  const own = (name: string) => (name === 'feed_events' ? ` where id < ${FIRST_OWN_EVENT}` : '');
  const results = await db.batch(copied.map((name) => db.prepare(`select count(*) as n from ${name}${own(name)}`)));
  return {
    counts: Object.fromEntries(copied.map((name, i) => [name, (results[i]!.results[0] as { n: number }).n])),
    moved: [...moved],
  };
}
