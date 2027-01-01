import { afterAll, describe, expect, it } from 'vitest';
import { noteDatasets, noteJobs } from '../../site/src/lib/freshness.ts';
import { connect } from './db.ts';

const sql = connect();
afterAll(() => sql.end());

describe('freshness notes', () => {
  it('refer only to jobs the health check knows', async () => {
    const rows = await sql<{ job: string }[]>`select job from private.job_schedule`;
    const known = new Set(rows.map((r) => r.job));
    expect(noteJobs().filter((job) => !known.has(job))).toEqual([]);
  });

  it('refer only to datasets the health check reads', async () => {
    const [row] = await sql<{ source: string }[]>`
      select prosrc as source from pg_proc where oid = 'private.data_freshness()'::regprocedure`;
    // "governor:MA" is built there as 'governor:' || state.
    const known = (name: string) => row!.source.includes(`'${name.includes(':') ? `${name.split(':')[0]}:` : name}'`);
    expect([...noteDatasets(), 'matters:x', '311:x', 'court:x', 'zba'].filter((name) => !known(name))).toEqual([]);
  });

  it('let anyone read the coverage (writes are checked by the RLS test)', async () => {
    await sql.begin(async (tx) => {
      await tx`set local role anon`;
      await tx`select * from public.data_coverage()`;
      await tx`select * from public.source_totals`;
    });
  });
});
