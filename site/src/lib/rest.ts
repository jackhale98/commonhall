/**
 * Reads for the site's build and its islands: tables from the data Worker, and the few
 * functions still in Supabase (data status and coverage), which stay until the syncs move.
 */
import { SUPABASE_ANON_KEY, SUPABASE_URL, hasSupabase } from './config';
import { get, hasDataWorker } from './data-worker';

export class RestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'RestError';
  }
}

export type Params = Record<string, string | number | undefined>;

function headers(extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { apikey: SUPABASE_ANON_KEY, accept: 'application/json', ...extra };
  // Legacy anon keys are JWTs and go in Authorization too; publishable keys must not.
  if (SUPABASE_ANON_KEY.startsWith('eyJ')) h.authorization = `Bearer ${SUPABASE_ANON_KEY}`;
  return h;
}

function url(path: string, params: Params = {}): string {
  const u = new URL(`${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/${path}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, String(v));
  return u.toString();
}

async function check(response: Response): Promise<Response> {
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    // Name the table or function: a failed build is otherwise hard to trace.
    const source = new URL(response.url || 'http://-/').pathname.split('/rest/v1/')[1];
    throw new RestError(
      response.status,
      `Supabase ${response.status}${source ? ` (${source})` : ''}: ${text.slice(0, 200)}`,
    );
  }
  return response;
}

/**
 * GET rows from a table or view of the data Worker (docs/decisions.md §149). Pass filters as
 * params, e.g. `{ id: 'eq.119-hr-1' }`.
 */
export async function select<T>(table: string, params: Params = {}): Promise<T[]> {
  if (!hasDataWorker) return [];
  const answer = await get<{ rows: T[] }>(`/v1/t/${table}`, params);
  if (!answer) throw new Error(`The data Worker has no table ${table}`);
  return answer.rows;
}

/** Fetch every row, page by page (an answer holds at most 5,000). */
export async function selectAll<T>(table: string, params: Params = {}): Promise<T[]> {
  const pageSize = 5000;
  const out: T[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = await select<T>(table, { ...params, limit: pageSize, offset });
    out.push(...page);
    if (page.length < pageSize) return out;
  }
}

/** Call a Postgres function exposed through PostgREST. */
export async function rpc<T>(fn: string, args: Record<string, unknown>, params: Params = {}): Promise<T> {
  if (!hasSupabase) return [] as unknown as T;
  const response = await check(
    await fetch(url(`rpc/${fn}`, params), {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify(args),
    }),
  );
  // Functions returning void answer 204 with no body.
  const text = await response.text();
  return (text ? JSON.parse(text) : null) as T;
}

/** Quote values for an `in.(…)` filter (at most 200). */
export function inList(values: (string | number)[]): string {
  return `in.(${values.map((v) => `"${String(v).replace(/["\\]/g, '\\$&')}"`).join(',')})`;
}
