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
