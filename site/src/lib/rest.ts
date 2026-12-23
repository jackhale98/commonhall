/**
 * Minimal read-only PostgREST client used at build time and by public islands.
 * Public pages avoid supabase-js to stay small; it is loaded only for auth.
 */
import { SUPABASE_ANON_KEY, SUPABASE_URL, hasSupabase } from './config';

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

/** GET rows from a table or view. Pass PostgREST filters as params, e.g. `{ id: 'eq.119-hr-1' }`. */
export async function select<T>(table: string, params: Params = {}, init: RequestInit = {}): Promise<T[]> {
  if (!hasSupabase) return [];
  const response = await check(await fetchRows(url(table, params), { ...init, headers: headers() }));
  return (await response.json()) as T[];
}

/** PostgREST counts exactly up to its row limit (1,000) and estimates from the planner above it. */
export const EXACT_COUNT_LIMIT = 1000;

/**
 * Like select, plus the total count (for pagination UIs). In the browser the count is
 * estimated (`count=estimated`: exact up to EXACT_COUNT_LIMIT rows, the planner's
 * estimate above), so a search never makes the database count every match; at build
 * time it is exact. Retries like select at build time.
 */
export async function selectWithCount<T>(
  table: string,
  params: Params = {},
  count: 'exact' | 'estimated' = import.meta.env.SSR ? 'exact' : 'estimated',
): Promise<{ rows: T[]; count: number }> {
  if (!hasSupabase) return { rows: [], count: 0 };
  const response = await check(await fetchRows(url(table, params), { headers: headers({ prefer: `count=${count}` }) }));
  const range = response.headers.get('content-range') ?? '';
  const total = Number(range.split('/')[1]);
  const rows = (await response.json()) as T[];
  return { rows, count: Number.isFinite(total) ? total : rows.length };
}

export async function selectOne<T>(table: string, params: Params = {}): Promise<T | null> {
  const rows = await select<T>(table, { ...params, limit: 1 });
  return rows[0] ?? null;
}

/** Fetch every row, page by page (Supabase caps responses at 1,000 rows). */
export async function selectAll<T>(table: string, params: Params = {}, pageSize = 1000): Promise<T[]> {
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

/** Quote a value for a PostgREST `in.(…)` filter. */
export function inList(values: (string | number)[]): string {
  return `in.(${values.map((v) => `"${String(v).replace(/["\\]/g, '\\$&')}"`).join(',')})`;
}
