/**
 * Sends the public tables without a sender of their own (committees, courts, state people and
 * budgets, cities; docs/decisions.md §149) to the data Worker (Cloudflare D1). Triggers note
 * each changed group of rows in private.public_data_queue (migration 091); each run sends
 * whole groups and clears only what it sent, so a crash resends and a change made meanwhile
 * stays queued. Tables not copied yet are queued one at a time, to keep the queue small. Each
 * run also fetches what people follow or discuss, which lives there (§150). No upstream requests.
 */
import { DataWorkerClient } from './data-worker-client.ts';
import type { Sql } from './db.ts';
import type { JobRun } from './job.ts';

export const PUBLIC_DATA_JOB = 'public-data';

export interface PublicDataCursor extends Record<string, unknown> {
  /** Groups sent so far. */
  sent?: number;
  /** The day (UTC) the counts were last compared. */
  compared?: string;
}

/** Groups per request: at most about 1 MB (state court cases, 5 kB each). */
const BATCH = 200;
/** A change that waited this long means the job is not keeping up. */
const LATE = '1 day';

export class PublicDataClient extends DataWorkerClient {
  /** Send a batch (JSON text); returns rows written or removed. */
  async ingest(batch: string): Promise<number> {
    return (await this.post<{ written: number }>('/v1/ingest/public', batch)).written;
  }

  /** Rows held per table, and the tables a job there writes itself by now (docs/decisions.md §157). */
  async counts(): Promise<{ counts: Record<string, number>; moved?: string[] }> {
    return this.post('/v1/ingest/public-counts', '{}');
  }

  /** What people follow, discuss or asked to discuss. */
  async kept(): Promise<{ type: string; id: string }[]> {
    return (await this.post<{ targets: { type: string; id: string }[] }>('/v1/ingest/kept', '{}')).targets;
  }
}

interface Queued {
  tab: string;
  key: string;
  mark: string;
}

/** The rows of each queued group as Postgres writes them; only the envelope is put together here. */
async function batchBody(sql: Sql, items: Queued[]): Promise<string> {
  const keys = new Map<string, string[]>();
  for (const { tab, key } of items) keys.set(tab, [...(keys.get(tab) ?? []), key]);
  const parts = await Promise.all(
    [...keys].map(async ([tab, groups]) => {
      const [row] = await sql<
        { rows: string }[]
      >`select private.public_data_rows(${tab}, ${groups}::text[])::text as rows`;
      return `${JSON.stringify(tab)}:{"groups":${JSON.stringify(groups)},"rows":${row!.rows}}`;
    }),
  );
  return `{"tables":{${parts.join(',')}}}`;
}

/** The tables whose row counts differ between Supabase and D1. */
async function differences(sql: Sql, client: PublicDataClient): Promise<string[]> {
  const { counts: theirs, moved = [] } = await client.counts();
  const ours = await sql<{ tab: string; n: number }[]>`select tab, n::int from private.public_data_counts()`;
  return ours
    .filter(({ tab, n }) => !moved.includes(tab) && (theirs[tab] ?? 0) !== n)
    .map(({ tab, n }) => `${tab}: ${n} here, ${theirs[tab] ?? 0} in D1`);
}

/** Replace the list of what the syncs here must not delete (private.kept_items). */
async function fetchKept(sql: Sql, client: PublicDataClient): Promise<void> {
  const list = await client.kept();
  if (!Array.isArray(list)) throw new Error('the data Worker gave no list of what to keep');
  const [types, ids] = [list.map((t) => t.type), list.map((t) => t.id)];
  await sql.begin(async (tx) => {
    await tx`
      delete from private.kept_targets k
       where not exists (select 1 from unnest(${types}::text[], ${ids}::text[]) as s (type, id)
                          where s.type = k.target_type and s.id = k.target_id)`;
    await tx`
      insert into private.kept_targets (target_type, target_id)
      select * from unnest(${types}::text[], ${ids}::text[]) on conflict do nothing`;
  });
}

const waiting = async (sql: Sql): Promise<number> =>
  (
    await sql<{ n: number }[]>`
      select (select count(*) from private.public_data_queue)::int
             + (select count(*) from private.public_data_tables where copied_at is null)::int as n`
  )[0]!.n;

export async function sendPublicData(
  run: JobRun<PublicDataCursor>,
  client: PublicDataClient | undefined,
  now: () => Date = () => new Date(),
): Promise<PublicDataCursor> {
  const { sql } = run;
  let cursor: PublicDataCursor = { ...run.cursor };
  if (!client) {
    // A deployment without a data Worker. Once one has been used, missing settings are a fault.
    if (cursor.sent) throw new Error('STATE_DATA_URL or STATE_DATA_TOKEN is no longer set');
    run.log('no data Worker configured; changes stay queued');
    return cursor;
  }

  // First, so a long queue never delays it. A failure keeps the old list, and is reported once
  // the data has been sent.
  const keptFailed = await fetchKept(sql, client).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );

  let sent = 0;
  while (!run.outOfTime()) {
    const items = await sql<Queued[]>`
      select tab, key, mark::text from private.public_data_queue order by queued_at, tab, key limit ${BATCH}`;
    if (items.length === 0) {
      const [next] = await sql<{ tab: string | null }[]>`select private.queue_next_public_table() as tab`;
      if (!next?.tab) break;
      run.log('queued every row', { table: next.tab });
      continue;
    }
    run.rowsWritten += await client.ingest(await batchBody(sql, items));
    await sql`
      delete from private.public_data_queue q
       using unnest(${items.map((i) => i.tab)}::text[], ${items.map((i) => i.key)}::text[], ${items.map((i) => i.mark)}::bigint[])
             as s (tab, key, mark)
       where q.tab = s.tab and q.key = s.key and q.mark = s.mark`;
    sent += items.length;
    cursor = { ...cursor, sent: (cursor.sent ?? 0) + items.length };
    await run.checkpoint(cursor);
  }
  const left = await waiting(sql);
  run.log('public-data', { sent, left });

  const today = now().toISOString().slice(0, 10);
  if (left === 0 && cursor.compared !== today) {
    const wrong = await differences(sql, client);
    // Something written since the queue was empty explains a difference; the next run looks again.
    if (wrong.length === 0) cursor = { ...cursor, compared: today };
    else if ((await waiting(sql)) === 0)
      throw new Error(`D1 differs (repair: select private.queue_all_public_data()): ${wrong.join('; ')}`);
  }
  const [late] = await sql`
    select 1 from private.public_data_queue where queued_at < now() - ${LATE}::interval limit 1`;
  if (late) throw new Error(`changes to public data have waited over ${LATE} to reach D1 (${left} left)`);
  if (keptFailed) throw new Error(`could not read what people follow: ${keptFailed.message}`, { cause: keptFailed });
  return cursor;
}
