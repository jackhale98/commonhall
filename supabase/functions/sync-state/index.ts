/**
 * Nightly (pg_cron, several short runs): Open States bills for each state's
 * current session. Spends at most OPENSTATES_DAILY_BUDGET requests per UTC day
 * (default 450) less the share kept for address lookups (GEO_DAILY_SHARE), and spaces
 * them OPENSTATES_MIN_INTERVAL_MS apart (default 7000 ms). With STATE_DATA_URL and
 * STATE_DATA_TOKEN set, each page is also written to the data Worker (D1), until the sync
 * Worker (workers/sync) takes the job over; from then on a run does nothing (decisions §157).
 */
import { OPENSTATES_SPACING_MS, OpenStatesClient } from '@civic/congress-client';
import {
  OPENSTATES_API,
  STATE_JOB,
  StateDataClient,
  openStatesSyncBudget,
  runJob,
  syncStates,
  type StateCursor,
} from '@civic/sync';
import { env, envNumber, serveJob, timeLimitMs } from '../_shared/runtime.ts';

serveJob('sync-state', async ({ sql, log }) => {
  // With nothing left today the run still happens and stops at its first request, so
  // the job is recorded as having run (CLAUDE.md rule 6).
  const budget = await openStatesSyncBudget(sql, envNumber('OPENSTATES_DAILY_BUDGET', 450), 200);
  const client = new OpenStatesClient({
    apiKey: env('OPENSTATES_API_KEY'),
    budget,
    minIntervalMs: envNumber('OPENSTATES_MIN_INTERVAL_MS', OPENSTATES_SPACING_MS),
    maxAttempts: 3,
  });
  // The data Worker (Cloudflare D1, docs/decisions.md §133), once its URL and token are set.
  const dataUrl = Deno.env.get('STATE_DATA_URL');
  const dataToken = Deno.env.get('STATE_DATA_TOKEN');
  const stateData = dataUrl && dataToken ? new StateDataClient({ baseUrl: dataUrl, token: dataToken }) : undefined;
  return runJob<StateCursor>({
    sql,
    job: STATE_JOB,
    timeLimitMs: timeLimitMs(),
    budgets: { [OPENSTATES_API]: budget },
    log,
    run: (ctx) => syncStates(ctx, { client, stateData }),
  });
});
