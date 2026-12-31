/**
 * Minimal read-only client for the site's tables, used at build time and by public islands:
 * public data from the data Worker, discussions from Supabase. Public pages avoid
 * supabase-js to stay small; it is loaded only for auth.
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
 * At build time, retry a request the database timed out or briefly failed (a 5xx,
 * e.g. a statement timeout while the syncs are busy) twice before failing the build.
 * In the browser a failed request fails at once; the page shows its fallback.
 */
async function fetchRows(input: string, init: RequestInit): Promise<Response> {
  const attempts = import.meta.env.SSR ? 3 : 1;
  for (let i = 1; ; i++) {
    const response = await fetch(input, init);
    if (response.status < 500 || i >= attempts) return response;
    await new Promise((r) => setTimeout(r, 2000 * i));
  }
}

/** Tables still read from Supabase: what people write, and lists made from it. */
const IN_SUPABASE = new Set(['discussions', 'followed_targets', 'local_matters_prerender']);

/**
 * GET rows from a table or view. Public data comes from the data Worker, which takes the
 * same filters (docs/decisions.md §149). Pass filters as params, e.g. `{ id: 'eq.119-hr-1' }`.
 */
export async function select<T>(table: string, params: Params = {}): Promise<T[]> {
  if (!IN_SUPABASE.has(table)) {
    if (!hasDataWorker) return [];
    const answer = await get<{ rows: T[] }>(`/v1/t/${table}`, params);
    if (!answer) throw new Error(`The data Worker has no table ${table}`);
    return answer.rows;
  }
  if (!hasSupabase) return [];
  const response = await check(await fetchRows(url(table, params), { headers: headers() }));
  return (await response.json()) as T[];
}

/** Fetch every row, page by page (Supabase caps responses at 1,000 rows, the data Worker at 5,000). */
export async function selectAll<T>(table: string, params: Params = {}): Promise<T[]> {
  const pageSize = IN_SUPABASE.has(table) ? 1000 : 5000;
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
