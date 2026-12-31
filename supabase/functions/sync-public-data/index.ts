/**
 * Every 10 minutes (pg_cron): sends changed committees, courts, state and city data to the
 * data Worker (Cloudflare D1, docs/decisions.md §149). Does nothing until STATE_DATA_URL and
 * STATE_DATA_TOKEN are set.
 */
import { PUBLIC_DATA_JOB, PublicDataClient, runJob, sendPublicData, type PublicDataCursor } from '@civic/sync';
import { serveJob, timeLimitMs } from '../_shared/runtime.ts';

serveJob('sync-public-data', ({ sql, log }) => {
  const baseUrl = Deno.env.get('STATE_DATA_URL');
  const token = Deno.env.get('STATE_DATA_TOKEN');
  const client = baseUrl && token ? new PublicDataClient({ baseUrl, token }) : undefined;
  return runJob<PublicDataCursor>({
    sql,
    job: PUBLIC_DATA_JOB,
    timeLimitMs: Math.min(timeLimitMs(), 90_000),
    log,
    run: (ctx) => sendPublicData(ctx, client),
  });
});
