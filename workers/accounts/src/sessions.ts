import type { D1Database, D1PreparedStatement } from '../../data/src/d1.ts';
import { randomToken, sha256 } from './crypto.ts';
import { Refusal } from './http.ts';

/**
 * The __Host- prefix makes the browser refuse this cookie unless it is Secure, for the
 * whole path and for this exact host, so no other commonhall.org site can set or read it.
 * A sister site can still set one whose name only looks the same, such as one that starts
 * with a no-break space, so the name must follow a real separator. Never trim() here.
 */
const COOKIE = '__Host-session';
const FIND_COOKIE = /(?:^|; ?)__Host-session=([\w-]{43})(?=;|$)/;
const SESSION_SECONDS = 30 * 86_400;
/** How long after using a passkey someone may change how the account is reached. */
const TRUST_SECONDS = 10 * 60;

export interface Session {
  tokenHash: string;
  accountId: string;
  maintainer: boolean;
  trusted: boolean;
  /** The recovery code was used and no new one has been saved since. */
  recovering: boolean;
}

export const now = () => Math.floor(Date.now() / 1000);

const cookie = (value: string, maxAge: number) =>
  `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`;

export const clearCookie = cookie('', 0);

/** The end of the day it falls on, so a stored time doesn't say when someone signed in. */
const endOfDay = (at: number) => Math.ceil(at / 86_400) * 86_400;

/**
 * A new session: the statement that stores it, to run with whatever earned it, and its
 * cookie. Given the passkey that was used, it is stored only if that passkey is still on
 * the account with the same count, so one removed or copied meanwhile earns nothing.
 */
export async function newSession(
  db: D1Database,
  accountId: string,
  passkey?: { id: string; counter: number },
): Promise<{ insert: D1PreparedStatement; setCookie: string }> {
  const token = randomToken(32);
  const at = now();
  return {
    insert: db
      .prepare(
        `insert into sessions (token_hash, account_id, expires_at, trusted_until)
         select ?1, ?2, ?3, ?4
          where ?5 is null or exists (select 1 from passkeys where id = ?5 and counter = ?6)`,
      )
      .bind(
        await sha256(token),
        accountId,
        endOfDay(at + SESSION_SECONDS),
        at + TRUST_SECONDS,
        passkey?.id ?? null,
        passkey?.counter ?? null,
      ),
    setCookie: cookie(token, SESSION_SECONDS),
  };
}

export async function readSession(db: D1Database, request: Request): Promise<Session | null> {
  const token = FIND_COOKIE.exec(request.headers.get('cookie') ?? '')?.[1];
  if (!token) return null;
  const tokenHash = await sha256(token);
  const at = now();
  const row = await db
    .prepare(
      `select s.account_id, s.trusted_until, a.recovery_used, a.maintainer
         from sessions s join accounts a on a.id = s.account_id
        where s.token_hash = ? and s.expires_at > ?`,
    )
    .bind(tokenHash, at)
    .first<{ account_id: string; trusted_until: number; recovery_used: number; maintainer: number }>();
  if (!row) return null;
  return {
    tokenHash,
    accountId: row.account_id,
    maintainer: row.maintainer === 1,
    trusted: row.trusted_until > at,
    recovering: row.recovery_used === 1,
  };
}

export function requireTrust(session: Session): void {
  if (!session.trusted) throw new Refusal(403, 'confirm', 'Use your passkey again to confirm it’s you.');
}

/** Hourly: drop what has expired. */
export async function cleanUp(db: D1Database): Promise<void> {
  const at = now();
  await db.batch([
    db.prepare('delete from sessions where expires_at <= ?').bind(at),
    // Once it has passed, all it says is when someone signed in.
    db.prepare('update sessions set trusted_until = 0 where trusted_until between 1 and ?').bind(at),
    db.prepare('delete from challenges where expires_at <= ?').bind(at),
    db.prepare('delete from new_accounts where day < ?').bind(new Date(at * 1000).toISOString().slice(0, 10)),
    db.prepare('delete from maintainer_log where at <= ?').bind(at - 365 * 86_400),
  ]);
}

export async function markUpkeep(db: D1Database): Promise<void> {
  await db
    .prepare(
      `insert into upkeep (job, finished_at) values ('clean-up', ?)
       on conflict (job) do update set finished_at = excluded.finished_at`,
    )
    .bind(now())
    .run();
}
