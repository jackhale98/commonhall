/**
 * Runs a job against D1, as packages/sync/src/job.ts does against Postgres: a lease so two runs
 * never overlap, a cursor saved as it goes so a crash is safe to rerun (CLAUDE.md rule 4), and
 * every outcome recorded where the health check looks (rule 6). A job runs here only once
 * Supabase has handed it over (workers/data/src/jobs.ts); until then each run says it is ready.
 */
import { RequestBudget } from '@civic/congress-client';
import type { JobRun } from '../../../packages/sync/src/job.ts';
import type { D1Database } from '../../data/src/d1.ts';
import type { Report } from '../../data/src/jobs.ts';

type Cursor = Record<string, unknown>;
export type D1Run<C extends Cursor> = Pick<
  JobRun<C>,
  'job' | 'cursor' | 'rowsWritten' | 'log' | 'outOfTime' | 'checkpoint'
> & { budget: RequestBudget };

export interface Job<C extends Cursor> {
  /** What is missing for it to run ("OPENSTATES_API_KEY"), if anything. */
  missing: string | null;
  /** The upstream API it asks, and how many requests it may make a day and a run. */
  api: string;
  daily: number;
  perRun: number;
  timeLimitMs: number;
  run(run: D1Run<C>): Promise<C>;
  /** What the run leaves: newest records and counts, for the status page. */
  report(): Promise<Report>;
}

export type Outcome = 'ok' | 'error' | 'waiting' | 'locked' | 'missing';

const seconds = () => Math.floor(Date.now() / 1000);
const today = () => new Date().toISOString().slice(0, 10);
/** A run that died keeps its lease this much longer than it may run. */
const LEASE_EXTRA = 300;
const KEEP_USAGE_DAYS = 40;

export async function runJob<C extends Cursor>(db: D1Database, name: string, job: Job<C>): Promise<Outcome> {
  const log: JobRun['log'] = (message, data) => console.log(JSON.stringify({ job: name, message, ...data }));
  const started = Date.now();
  const holder = crypto.randomUUID();
  const until = Math.ceil((started + job.timeLimitMs) / 1000) + LEASE_EXTRA;

  const taken = await db
    .prepare(
      `update sync_jobs set locked_by = ?, locked_until = ?, started_at = ?
        where job = ? and handed_over_at is not null and locked_until <= ? returning cursor`,
    )
    .bind(holder, until, seconds(), name, seconds())
    .first<{ cursor: string }>();
  if (!taken) {
    const row = await db.prepare('select handed_over_at from sync_jobs where job = ?').bind(name).first<{
      handed_over_at: number | null;
    }>();
    if (row?.handed_over_at) {
      log('skipped: another run holds the lease');
      return 'locked';
    }
    if (job.missing) {
      // Supabase goes on running the job: nothing is late, so nothing is recorded.
      console.error(JSON.stringify({ job: name, message: `not ready: ${job.missing} is not set` }));
      return 'missing';
    }
    await db
      .prepare(
        'insert into sync_jobs (job, ready_at) values (?, ?) on conflict (job) do update set ready_at = excluded.ready_at',
      )
      .bind(name, seconds())
      .run();
    log('ready; waiting for Supabase to hand the job over');
    return 'waiting';
  }

  let budget = new RequestBudget(0, job.api);
  let charged = 0;
  const charge = async () => {
    const more = budget.used - charged;
    if (more <= 0) return;
    await db
      .prepare(
        `insert into api_usage (api, day, requests) values (?, ?, ?)
         on conflict (api, day) do update set requests = requests + excluded.requests`,
      )
      .bind(job.api, today(), more)
      .run();
    charged += more;
  };
  const save = (cursor: C) =>
    db
      .prepare('update sync_jobs set cursor = ? where job = ? and locked_by = ?')
      .bind(JSON.stringify(cursor), name, holder)
      .run();

  let rowsWritten = 0;
  try {
    if (job.missing) throw new Error(`${job.missing} is not set`);
    const used = await db
      .prepare('select requests from api_usage where api = ? and day = ?')
      .bind(job.api, today())
      .first<{ requests: number }>();
    budget = new RequestBudget(Math.max(0, Math.min(job.perRun, job.daily - (used?.requests ?? 0))), job.api);
    const run: D1Run<C> = {
      job: name,
      cursor: JSON.parse(taken.cursor) as C,
      budget,
      get rowsWritten() {
        return rowsWritten;
      },
      set rowsWritten(n) {
        rowsWritten = n;
      },
      log,
      outOfTime: () => Date.now() >= started + job.timeLimitMs,
      checkpoint: async (cursor) => {
        await save(cursor);
        await charge();
      },
    };
    await save(await job.run(run));
    const report = await job.report();
    await db.batch([
      db
        .prepare(
          `update sync_jobs set succeeded_at = ?, error = null, requests = ?, rows_written = ?, report = ?
            where job = ? and locked_by = ?`,
        )
        .bind(seconds(), budget.used, rowsWritten, JSON.stringify(report), name, holder),
      db
        .prepare('delete from api_usage where day < ?')
        .bind(new Date(started - KEEP_USAGE_DAYS * 86_400_000).toISOString().slice(0, 10)),
    ]);
    log('done', { rowsWritten, requests: budget.used, ms: Date.now() - started });
    return 'ok';
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    console.error(JSON.stringify({ job: name, message: 'failed', error: message }));
    await db
      .prepare(
        'update sync_jobs set failed_at = ?, error = ?, requests = ?, rows_written = ? where job = ? and locked_by = ?',
      )
      .bind(seconds(), message.slice(0, 2000), budget.used, rowsWritten, name, holder)
      .run();
    return 'error';
  } finally {
    await charge();
    await db
      .prepare('update sync_jobs set locked_by = null, locked_until = 0 where job = ? and locked_by = ?')
      .bind(name, holder)
      .run();
  }
}
