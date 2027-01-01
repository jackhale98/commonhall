import type { D1Database } from '../../data/src/d1.ts';
import { readText } from '../../data/src/client.ts';
import type { Discussion, Item, Saved } from '../../data/src/discussions.ts';

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  DB: D1Database;
  /** The one origin whose pages may call this Worker, e.g. https://commonhall.org. */
  SITE_ORIGIN: string;
  /** The domain passkeys belong to. Changing it makes every passkey useless. */
  RP_ID: string;
  /** Secret: makes each person's Pol.is id. Changing it changes everyone's. */
  POLIS_KEY: string;
  /** The data Worker's Maintenance entrypoint. */
  DISCUSSIONS: {
    save(input: unknown, create: boolean): Promise<Saved>;
    remove(id: string): Promise<boolean>;
    list(): Promise<(Discussion & { created_at: string })[]>;
    requested(): Promise<{ target_type: string; target_id: string; requests: number; latest: number }[]>;
    clearRequests(type: string, id: string, until: number): Promise<number>;
    /** What at least one account follows, never whose. */
    addFollowed(list: Item[]): Promise<void>;
    /** Once all of it was added again: drop the rest. */
    dropUnfollowed(since: number): Promise<void>;
  };
  SIGN_IN_LIMITER: RateLimiter;
  SIGN_UP_LIMITER: RateLimiter;
  API_LIMITER: RateLimiter;
  FOLLOW_LIMITER: RateLimiter;
}

/** An answer to send as it is. `code` is for the site to act on, `message` for the reader. */
export class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const MAX_BODY = 64 * 1024;

/** The JSON object in a request's body, read no further than 64 KB. */
export async function readBody(request: Request): Promise<Record<string, unknown>> {
  // Anything but JSON could come from a plain form on another site, without a CORS check.
  if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? ''))
    throw new Refusal(415, 'bad_request', 'Send JSON.');
  const text = await readText(request, MAX_BODY);
  if (text === null) throw new Refusal(413, 'bad_request', 'That request is too large.');
  try {
    const body: unknown = JSON.parse(text || '{}');
    if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // Not JSON: refused below.
  }
  throw new Refusal(400, 'bad_request', 'Send a JSON object.');
}

export function headers(env: Env): Headers {
  return new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    'cross-origin-resource-policy': 'same-site',
    'referrer-policy': 'no-referrer',
    'strict-transport-security': 'max-age=31536000',
    // Always the one site, whoever asks: the browser compares it with the page's origin.
    'access-control-allow-origin': env.SITE_ORIGIN,
    'access-control-allow-credentials': 'true',
    vary: 'origin',
  });
}
