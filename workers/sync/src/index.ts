/**
 * CommonHall's sync Worker (docs/decisions.md §157): reads the sources on a schedule and writes
 * what changed to D1. Each job keeps its place, its errors and its upstream requests in D1
 * (jobs.ts), where the data Worker's /v1/status and the health check read them.
 */
import type { D1Database } from '../../data/src/d1.ts';
import type { JobName } from '../../data/src/jobs.ts';
import { runJob, type Outcome } from './jobs.ts';
import { stateJob } from './state.ts';

export interface Env {
  DB: D1Database;
  OPENSTATES_API_KEY?: string;
}

/** When each job runs (wrangler.toml's crons). One that JOBS lists and this doesn't is a type error. */
export const SCHEDULE: Record<JobName, { cron: string; run: (env: Env) => Promise<Outcome> }> = {
  state: { cron: '22 * * * *', run: (env) => runJob(env.DB, 'state', stateJob(env)) },
};

export default {
  async scheduled(event: { cron: string }, env: Env): Promise<void> {
    await Promise.all(
      Object.values(SCHEDULE)
        .filter((job) => job.cron === event.cron)
        .map((job) => job.run(env)),
    );
  },
};
