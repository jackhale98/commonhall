/**
 * The health check's look at the data Worker (workers/data): state bill pages and the
 * nightly build read from it, and its database shares a paid plan with other apps
 * (docs/decisions.md §146 and §147).
 */
import type { FetchLike } from '@civic/congress-client';

/** CommonHall's own ceiling in D1 is 2 GB; the check says so well before. */
export const DATA_SIZE_WARNING_MB = 1500;

export interface DataWorkerProblem {
  problem: string;
  error: string | null;
}

/**
 * A Worker's own /health: whether it answers and its hourly clean-up still runs (and, for
 * accounts, whether people can join). Null when all is well.
 */
export async function workerHealthProblem(
  baseUrl: string,
  fetchImpl: FetchLike = fetch,
): Promise<DataWorkerProblem | null> {
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/health`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await response.json().catch(() => ({}))) as { ok?: boolean; cleanUp?: boolean; signUp?: boolean };
    if (response.ok && body.ok === true) return null;
    if (body.cleanUp === false) return { problem: 'hourly clean-up stopped', error: null };
    if (body.signUp === false) return { problem: 'too many new accounts today: nobody can join', error: null };
    return { problem: 'not answering', error: `HTTP ${response.status}` };
  } catch (error) {
    return { problem: 'not answering', error: error instanceof Error ? error.message : String(error) };
  }
}

/** Asks for the number of bills held, as a build does. Null when all is well. */
export async function dataWorkerProblem(
  baseUrl: string,
  fetchImpl: FetchLike = fetch,
): Promise<DataWorkerProblem | null> {
  const failed = (error: string): DataWorkerProblem => ({ problem: 'not answering', error });
  let body: { rows?: { loaded: number }[]; bytes?: number | null };
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/v1/coverage`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) return failed(`HTTP ${response.status}`);
    body = (await response.json()) as typeof body;
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
  if (!body.rows?.some((r) => r.loaded > 0)) return { problem: 'holds no state bills', error: null };
  const mb = Math.round((body.bytes ?? 0) / 1e6);
  if (mb > DATA_SIZE_WARNING_MB) {
    return {
      problem: `database is ${mb} MB, above the ${DATA_SIZE_WARNING_MB} MB warning (ceiling 2,000 MB)`,
      error: null,
    };
  }
  return null;
}

/** A job or dataset the data Worker reports: one that runs on Cloudflare (docs/decisions.md §157). */
export interface WorkerStatusRow {
  kind: 'job' | 'data';
  name: string;
  label: string;
  problem: string | null;
  /** Only with the token: what the job's last run said. */
  error?: string | null;
}

/**
 * How the jobs on Cloudflare are doing, healthy ones too: Supabase's rows for them are out of
 * date. Empty when the Worker doesn't answer, which dataWorkerProblem() reports.
 */
export async function dataWorkerStatus(
  baseUrl: string,
  token?: string,
  fetchImpl: FetchLike = fetch,
): Promise<WorkerStatusRow[]> {
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}${token ? '/v1/ingest/status' : '/v1/status'}`, {
      ...(token && { method: 'POST', body: '{}' }),
      headers: { accept: 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) return [];
    return ((await response.json()) as { status?: WorkerStatusRow[] }).status ?? [];
  } catch {
    return [];
  }
}
