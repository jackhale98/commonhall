/**
 * CommonHall's data Worker (docs/decisions.md §133, §148, §149): the site's public data in
 * Cloudflare D1. Bills, histories and roll calls have reads of their own; the smaller tables
 * share one (public-read.ts).
 *
 * - GET /v1/...: public, read-only JSON for the site and its build, cached at the edge
 *   (on a custom domain; workers.dev has no cache) and rate-limited per client IP
 *   (CLAUDE.md rule 7).
 * - POST /v1/ingest/...: writes from Supabase's syncs, only with the INGEST_TOKEN secret
 *   as a bearer token. The token lives in this Worker's secrets and the sync's, never
 *   in the site (rule 2).
 * - POST /v1/feed and /v1/discussion-requests: from the site's own pages (§150). The feed
 *   answers a list of follows and keeps none of it.
 * - main.ts adds the private calls for maintainers' discussions.
 */
import { clientKey, readText } from './client.ts';
import type { D1Database } from './d1.ts';
import { ingestCongress, type CongressBatch } from './congress-ingest.ts';
import { CONGRESS_PARAMS, congressCoverage, readCongress } from './congress-read.ts';
import { cleanUp, cleanUpRuns, discussionState, item, keptTargets, request as askFor } from './discussions.ts';
import { feed } from './feed.ts';
import { IngestError, ingestBills, type BillBatchItem } from './ingest.ts';
import { handOver, jobStatus } from './jobs.ts';
import { ingestPublic, publicCounts, type PublicBatch } from './public-ingest.ts';
import { MATTER_PARAMS, QueryError, localMatters, readTable, tableParams } from './public-read.ts';
import {
  MAX_IDS,
  MAX_PAGE,
  billDetail,
  billsByIdentifier,
  billsByIds,
  coverage,
  legislator,
  listBills,
  notableBills,
  votePositions,
} from './read.ts';

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  DB: D1Database;
  INGEST_TOKEN?: string;
  READ_LIMITER?: RateLimiter;
  /** Asking for a discussion: the one thing anyone may write. */
  ASK_LIMITER?: RateLimiter;
  /** The one origin whose pages may send the POSTs above. */
  SITE_ORIGIN?: string;
}

interface Ctx {
  waitUntil(promise: Promise<unknown>): void;
}

interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

const STATE = /^[A-Z]{2}$/;
/** Open States' session identifiers ("194th", "2025-2026", "58th-1st-regular"). */
const SESSION = /^[\w .-]{1,60}$/;
const OCD_BILL = /^ocd-bill\/[0-9a-f-]{36}$/;
const OCD_VOTE = /^ocd-vote\/[0-9a-f-]{36}$/;
const OCD_PERSON = /^ocd-person\/[0-9a-f-]{36}$/;

/** Seconds a response may be served from cache: lists change hourly at most. */
const MAX_AGE = 300;
/** What each session holds and the notable bills: read whole, once per build. */
const BUILD_MAX_AGE = 3600;
/** Discussions: a maintainer who opens or closes one expects to see it. */
const LIVE_MAX_AGE = 30;
/** How the jobs are doing: the pages say "4 minutes ago". */
const STATUS_MAX_AGE = 60;
/** 500 follows fit in about 35 kB. */
const MAX_BODY = 64 * 1024;

function json(body: unknown, status = 200, maxAge = 0): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'cache-control': maxAge > 0 ? `public, max-age=${maxAge}` : 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

/** The parameters each read uses. */
const PARAMS: Record<string, string[]> = {
  ...CONGRESS_PARAMS,
  '/v1/discussion-state': ['type', 'id'],
  '/v1/local-matters': MATTER_PARAMS,
  '/v1/state-bills': ['ids', 'state', 'session', 'identifiers', 'q', 'limit', 'offset'],
  '/v1/state-bill': ['id'],
  '/v1/state-vote': ['id'],
  '/v1/state-legislator': ['id'],
};

/** "/v1/t/nominations" → "nominations". */
const tablePath = (url: URL): string | null => /^\/v1\/t\/(\w+)$/.exec(url.pathname)?.[1] ?? null;

/**
 * The address a response is cached under: known parameters only, in a fixed order, so
 * made-up ones ("?x=1", "?x=2") can't turn every request into a database read.
 */
export function cacheKey(url: URL): string {
  const key = new URL(url.pathname, url.origin);
  const table = tablePath(url);
  if (table !== null) {
    // An unknown filter is refused, never ignored, so it must not share the plain read's address.
    const known = tableParams(table);
    if ([...url.searchParams.keys()].some((name) => !known.includes(name))) key.searchParams.set('unknown', '1');
    for (const name of known) for (const v of url.searchParams.getAll(name)) key.searchParams.append(name, v);
    return key.toString();
  }
  for (const name of PARAMS[url.pathname] ?? []) {
    const value = url.searchParams.get(name);
    if (value !== null) key.searchParams.set(name, value);
  }
  return key.toString();
}

const bad = (message: string) => json({ error: message }, 400);

function intParam(url: URL, name: string, fallback: number, max: number): number {
  const raw = url.searchParams.get(name);
  const n = raw === null ? fallback : Number(raw);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
}

function listParam(url: URL, name: string): string[] {
  return (url.searchParams.get(name) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Compare the bearer token with the secret by their SHA-256 digests (no early exit). */
async function authorized(request: Request, secret: string | undefined): Promise<boolean> {
  if (!secret || secret.length < 32) return false;
  const given = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '');
  const digest = async (s: string) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([digest(given), digest(secret)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** The public reads. Returns null for an unknown path. */
export async function read(env: Env, url: URL): Promise<Response | null> {
  const db = env.DB;
  switch (url.pathname) {
    case '/v1/state-bills': {
      const ids = listParam(url, 'ids');
      const state = url.searchParams.get('state') ?? '';
      if (state && !STATE.test(state)) return bad('state must be two capital letters');
      if (ids.length > 0) {
        if (ids.length > MAX_IDS || !ids.every((id) => OCD_BILL.test(id))) return bad('ids: up to 200 bill ids');
        return json({ rows: await billsByIds(db, ids, state || undefined) }, 200, MAX_AGE);
      }
      if (!state) return bad('state is required');
      const identifiers = listParam(url, 'identifiers');
      if (identifiers.length > 0) {
        if (identifiers.some((i) => i.length > 40)) return bad('identifiers are too long');
        return json({ rows: await billsByIdentifier(db, state, identifiers) }, 200, MAX_AGE);
      }
      const session = url.searchParams.get('session') ?? '';
      if (!SESSION.test(session)) return bad('session is required');
      const q = (url.searchParams.get('q') ?? '').slice(0, 100);
      const limit = intParam(url, 'limit', 10, MAX_PAGE);
      const offset = intParam(url, 'offset', 0, 100_000);
      return json(await listBills(db, { state, session, q, limit, offset }), 200, MAX_AGE);
    }
    case '/v1/state-bill': {
      const id = url.searchParams.get('id') ?? '';
      if (!OCD_BILL.test(id)) return bad('id must be an Open States bill id');
      const detail = await billDetail(db, id);
      return detail ? json(detail, 200, MAX_AGE) : json({ error: 'not found' }, 404, 60);
    }
    case '/v1/state-vote': {
      const id = url.searchParams.get('id') ?? '';
      if (!OCD_VOTE.test(id)) return bad('id must be an Open States vote id');
      return json({ rows: await votePositions(db, id) }, 200, MAX_AGE);
    }
    case '/v1/state-legislator': {
      const id = url.searchParams.get('id') ?? '';
      if (!OCD_PERSON.test(id)) return bad('id must be an Open States person id');
      return json(await legislator(db, id), 200, MAX_AGE);
    }
    case '/v1/state-bills/notable':
      return json({ rows: await notableBills(db) }, 200, BUILD_MAX_AGE);
    case '/v1/status':
      return json(await jobStatus(db), 200, STATUS_MAX_AGE);
    case '/v1/coverage':
      return json(await coverage(db), 200, BUILD_MAX_AGE);
    case '/health': {
      const ok = await cleanUpRuns(db);
      return json({ ok, cleanUp: ok }, ok ? 200 : 503);
    }
    case '/v1/discussion-state':
      return json(
        await discussionState(db, item(url.searchParams.get('type'), url.searchParams.get('id'))),
        200,
        LIVE_MAX_AGE,
      );
    case '/v1/local-matters':
      return json(await localMatters(db, url), 200, MAX_AGE);
    default: {
      const table = tablePath(url);
      if (table !== null) {
        const answer = await readTable(db, table, url);
        return answer ? json(answer, 200, table === 'published_discussions' ? LIVE_MAX_AGE : MAX_AGE) : null;
      }
      const answer = await readCongress(db, url);
      if (!answer) return null;
      const age = answer.for === 'build' ? BUILD_MAX_AGE : MAX_AGE;
      return json(answer.body, answer.status, answer.status === 200 ? age : answer.status === 404 ? 60 : 0);
    }
  }
}

async function ingest(env: Env, url: URL, request: Request): Promise<Response> {
  if (!(await authorized(request, env.INGEST_TOKEN))) return json({ error: 'unauthorized' }, 401);
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return bad('body must be JSON');
  }
  try {
    switch (url.pathname) {
      case '/v1/ingest/bills': {
        const items = body.items;
        if (!Array.isArray(items)) return bad('items must be a list');
        return json(await ingestBills(env.DB, items as BillBatchItem[]));
      }
      case '/v1/ingest/congress':
        return json(await ingestCongress(env.DB, body as CongressBatch));
      case '/v1/ingest/congress-coverage':
        return json({ rows: await congressCoverage(env.DB) });
      case '/v1/ingest/public':
        return json(await ingestPublic(env.DB, body as PublicBatch));
      case '/v1/ingest/public-counts':
        return json(await publicCounts(env.DB));
      case '/v1/ingest/hand-over':
        return json(await handOver(env.DB, body));
      case '/v1/ingest/status':
        // For the health check: with each job's error.
        return json(await jobStatus(env.DB, true));
      case '/v1/ingest/kept':
        // What the syncs must not delete (CLAUDE.md rule 5).
        return json({ targets: await keptTargets(env.DB) });
      case '/v1/ingest/coverage':
        // The sync's own read of what is stored, uncached (data_coverage in Supabase).
        return json(await coverage(env.DB));
      default:
        return json({ error: 'not found' }, 404);
    }
  } catch (error) {
    if (error instanceof IngestError) return bad(error.message);
    throw error;
  }
}

const tooMany = () => {
  const refused = json({ error: 'too many requests' }, 429);
  refused.headers.set('retry-after', '60');
  return refused;
};

/** The two POSTs the site's pages make. */
async function fromPage(env: Env, url: URL, request: Request): Promise<Response> {
  const asking = url.pathname === '/v1/discussion-requests';
  if (!asking && url.pathname !== '/v1/feed') return json({ error: 'not found' }, 404);
  // Another site's page must not ask for discussions in its visitors' names.
  if (env.SITE_ORIGIN && request.headers.get('origin') !== env.SITE_ORIGIN)
    return json({ error: 'this only answers the CommonHall site' }, 403);
  const limiter = asking ? env.ASK_LIMITER : env.READ_LIMITER;
  if (limiter && !(await limiter.limit({ key: clientKey(request) })).success) return tooMany();
  const text = await readText(request, MAX_BODY);
  if (text === null) return json({ error: 'too large' }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('body must be a JSON object');
  if (!asking) return json(await feed(env.DB, body as Record<string, unknown>));
  const asked = await askFor(env.DB, body as Record<string, unknown>);
  if (asked === 'unknown') return json({ error: 'not found' }, 404);
  return asked === 'ok' ? json({ ok: true }) : tooMany();
}

export default {
  async scheduled(_event: unknown, env: Env): Promise<void> {
    await cleanUp(env.DB);
  },

  async fetch(request: Request, env: Env, ctx: Ctx): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/v1/ingest/')) {
        if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
        return await ingest(env, url, request);
      }
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET, POST',
            'access-control-allow-headers': 'content-type',
            'access-control-max-age': '86400',
          },
        });
      }
      if (request.method === 'POST') return await fromPage(env, url, request);
      if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);

      const cache = (globalThis as unknown as { caches?: { default?: EdgeCache } }).caches?.default;
      const key = new Request(cacheKey(url), { method: 'GET' });
      const hit = await cache?.match(key);
      if (hit) return hit;

      if (env.READ_LIMITER) {
        const { success } = await env.READ_LIMITER.limit({ key: clientKey(request) });
        if (!success) return tooMany();
      }
      const response = (await read(env, url)) ?? json({ error: 'not found' }, 404, 60);
      if (cache && response.status < 500 && response.headers.get('cache-control')?.startsWith('public')) {
        ctx.waitUntil(cache.put(key, response.clone()));
      }
      return response;
    } catch (error) {
      if (error instanceof QueryError) return bad(error.message);
      console.error('data worker error', url.pathname, error instanceof Error ? error.message : error);
      return json({ error: 'internal error' }, 500);
    }
  },
};
