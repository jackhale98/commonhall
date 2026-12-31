/**
 * Every 10 minutes (pg_cron): sends changed bills, roll calls and members of Congress to the
 * data Worker (Cloudflare D1, docs/decisions.md §148). Does nothing until STATE_DATA_URL and
 * STATE_DATA_TOKEN are set.
 */
import { CONGRESS_DATA_JOB, CongressDataClient, runJob, sendCongressData, type CongressDataCursor } from '@civic/sync';
import { serveJob, timeLimitMs } from '../_shared/runtime.ts';

serveJob('sync-congress-data', ({ sql, log }) => {
  const baseUrl = Deno.env.get('STATE_DATA_URL');
  const token = Deno.env.get('STATE_DATA_TOKEN');
  const client = baseUrl && token ? new CongressDataClient({ baseUrl, token }) : undefined;
  return runJob<CongressDataCursor>({
    sql,
    job: CONGRESS_DATA_JOB,
    timeLimitMs: Math.min(timeLimitMs(), 90_000),
    log,
    run: (ctx) => sendCongressData(ctx, client),
  });
});
