/**
 * The scheduled jobs that run on Cloudflare (workers/sync), as this Worker needs them: which
 * there are, how one is taken over from Supabase, and how they are doing (docs/decisions.md
 * §157). The rules for "overdue" and the rest are private.health_rows()' in Supabase.
 */
import type { D1Database } from './d1.ts';
import { IngestError } from './ingest.ts';

export interface SyncJob {
  label: string;
  /** How often it runs, in seconds. */
  every: number;
  /** Tables it writes itself, which Supabase's copy must leave alone from then on. */
  tables: string[];
}

/** Every job here: the health check and /status/ see what this list names (CLAUDE.md rule 6). */
export const JOBS = {
  state: { label: 'State bills', every: 3600, tables: ['state_sessions', 'state_bill_counts'] },
} satisfies Record<string, SyncJob>;

export type JobName = keyof typeof JOBS;
const jobNamed = (name: string): SyncJob | undefined => (Object.hasOwn(JOBS, name) ? JOBS[name as JobName] : undefined);

/** Feed events written here have ids from this one on; Supabase's copies keep theirs, far below. */
export const FIRST_OWN_EVENT = 1_000_000_000_000;

const HOUR = 3600;
const seconds = () => Math.floor(Date.now() / 1000);

/** A dataset's newest record, and after how many days without a newer one something is wrong. */
export interface ReportedData {
  name: string;
  label: string;
  /** YYYY-MM-DD. */
  newest: string | null;
  maxAgeDays: number;
}

/** Records held against the source's own count. */
export interface ReportedCount {
  source: string;
  held: number;
  expected: number;
  counted_at: string;
  /** The newest change among them, YYYY-MM-DD. */
  newest: string | null;
}

export interface Report {
  data?: ReportedData[];
  coverage?: ReportedCount[];
}

interface JobRow {
  job: string;
  handed_over_at: number;
  started_at: number | null;
  succeeded_at: number | null;
  failed_at: number | null;
  error: string | null;
  report: string;
}

/** A row as public.data_status gives it in Supabase. */
export interface StatusRow {
  kind: 'job' | 'data';
  name: string;
  label: string;
  last_ok: string | null;
  newest: string | null;
  problem: string | null;
  error?: string | null;
}

function problem(row: JobRow, every: number, now: number): string | null {
  const ok = row.succeeded_at ?? 0;
  const failed = row.failed_at ?? 0;
  const late = now - (2 * every + HOUR);
  // A run that succeeds clears the error.
  if (row.error !== null) return 'last run failed';
  if ((row.started_at ?? 0) > Math.max(ok, failed) && row.started_at! < now - HOUR)
    return 'last run stopped without finishing';
  if (ok === 0) return row.handed_over_at < late ? 'has never succeeded' : null;
  return ok < late ? 'overdue' : null;
}

/** How each job taken over is doing. Errors are only for the health check, never public. */
export async function jobStatus(
  db: D1Database,
  withErrors = false,
  now = seconds(),
): Promise<{ status: StatusRow[]; coverage: ReportedCount[] }> {
  const { results } = await db
    .prepare(
      `select job, handed_over_at, started_at, succeeded_at, failed_at, error, report
         from sync_jobs where handed_over_at is not null order by job`,
    )
    .all<JobRow>();
  const status: StatusRow[] = [];
  const coverage: ReportedCount[] = [];
  for (const row of results) {
    const job = jobNamed(row.job);
    if (!job) continue;
    const wrong = problem(row, job.every, now);
    status.push({
      kind: 'job',
      name: row.job,
      label: job.label,
      last_ok: row.succeeded_at ? new Date(row.succeeded_at * 1000).toISOString() : null,
      newest: null,
      problem: wrong,
      ...(withErrors && { error: wrong ? row.error : null }),
    });
    const report = JSON.parse(row.report) as Report;
    for (const { maxAgeDays, ...d } of report.data ?? []) {
      const oldest = new Date((now - maxAgeDays * 86_400) * 1000).toISOString().slice(0, 10);
      status.push({
        kind: 'data',
        ...d,
        last_ok: null,
        problem: !d.newest ? 'empty' : d.newest < oldest ? `nothing new since ${d.newest}` : null,
        ...(withErrors && { error: null }),
      });
    }
    coverage.push(...(report.coverage ?? []));
  }
  return { status, coverage };
}

/** How recently the sync Worker must have said it is ready: it says so every run. */
const READY_FOR = 3 * HOUR;

/**
 * Supabase offers a job with its cursor and what it has asked of each API today. Taken once,
 * and only while the sync Worker is ready to run it, so the job always runs in one place.
 * `moved` is false when Supabase should go on running it.
 */
export async function handOver(db: D1Database, body: Record<string, unknown>): Promise<{ moved: boolean }> {
  const { job, cursor, used = {} } = body as { job?: unknown; cursor?: unknown; used?: unknown };
  const object = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (typeof job !== 'string' || !jobNamed(job)) throw new IngestError('unknown job');
  if (!object(cursor) || !object(used)) throw new IngestError('cursor and used must be objects');
  const now = seconds();
  const counts = Object.entries(used as Record<string, unknown>);
  if (counts.some(([, n]) => !Number.isInteger(n) || (n as number) < 0))
    throw new IngestError('used must give whole numbers');
  // One transaction: the counts are only added by the offer that is taken, which is still unmarked then.
  const open = 'job = ? and handed_over_at is null and ready_at > ?';
  const day = new Date(now * 1000).toISOString().slice(0, 10);
  await db.batch([
    ...counts.map(([api, n]) =>
      db
        .prepare(
          `insert into api_usage (api, day, requests) select ?, ?, ? from sync_jobs where ${open}
           on conflict (api, day) do update set requests = requests + excluded.requests`,
        )
        .bind(api, day, n, job, now - READY_FOR),
    ),
    db
      .prepare(`update sync_jobs set cursor = ?, handed_over_at = ? where ${open}`)
      .bind(JSON.stringify(cursor), now, job, now - READY_FOR),
  ]);
  const row = await db.prepare('select handed_over_at from sync_jobs where job = ?').bind(job).first<{
    handed_over_at: number | null;
  }>();
  return { moved: Boolean(row?.handed_over_at) };
}

/** The tables jobs here have taken over, among those named. */
export async function movedTables(db: D1Database, among: string[]): Promise<Set<string>> {
  const jobs = Object.entries<SyncJob>(JOBS).filter(([, j]) => j.tables.some((t) => among.includes(t)));
  if (jobs.length === 0) return new Set();
  const { results } = await db
    .prepare('select job from sync_jobs where handed_over_at is not null and job in (select value from json_each(?))')
    .bind(JSON.stringify(jobs.map(([name]) => name)))
    .all<{ job: string }>();
  return new Set(results.flatMap((r) => jobNamed(r.job)!.tables));
}
