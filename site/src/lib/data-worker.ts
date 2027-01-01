/**
 * Requests to CommonHall's data Worker (workers/data, Cloudflare D1), by the build and by
 * the islands. With no Worker configured every read is empty.
 */
import { STATE_DATA_URL } from './config';

export const hasDataWorker = Boolean(STATE_DATA_URL);

export class DataWorkerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DataWorkerError';
  }
}

export type Query = Record<string, string | number | undefined>;

/**
 * GET JSON from the Worker; null for a 404. A build tries again, waiting as long as
 * the Worker asks when it says there were too many requests (120 a minute per address).
 * In the browser a failed request fails at once and the page shows its fallback.
 */
export async function get<T>(path: string, params: Query = {}): Promise<T | null> {
  const url = new URL(`${STATE_DATA_URL.replace(/\/$/, '')}${path}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
  const attempts = import.meta.env.SSR ? 6 : 1;
  for (let i = 1; ; i++) {
    const response = await fetch(url, { headers: { accept: 'application/json' } });
    if (response.ok) return (await response.json()) as T;
    if (response.status === 404) return null;
    if ((response.status < 500 && response.status !== 429) || i >= attempts) {
      const text = await response.text().catch(() => '');
      throw new DataWorkerError(response.status, `Data Worker ${response.status} (${path}): ${text.slice(0, 200)}`);
    }
    const wait = Number(response.headers.get('retry-after')) || 2 * i;
    await new Promise((r) => setTimeout(r, Math.min(wait, 60) * 1000));
  }
}

/** POST JSON from a page: a question too long or too personal for an address, or something to note. */
export async function post<T>(path: string, body: object): Promise<T> {
  const response = await fetch(`${STATE_DATA_URL.replace(/\/$/, '')}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new DataWorkerError(response.status, `Data Worker ${response.status} (${path})`);
  return (await response.json()) as T;
}

export const rows = async <T>(path: string, params?: Query): Promise<T[]> =>
  hasDataWorker ? ((await get<{ rows: T[] }>(path, params))?.rows ?? []) : [];
