/**
 * CommonHall's accounts Worker (docs/accounts-security.md): passkey sign-in and what each
 * account follows. There is no email address, password or name to steal.
 *
 * Every route but /health answers only pages of the site itself, counts requests per
 * client, and acts on the account in the session cookie. No route takes an account id.
 */
import { clientKey, networkKey } from '../../data/src/client.ts';
import { clearRequests, deleteDiscussion, listDiscussions, saveDiscussion } from './admin.ts';
import { polisId } from './crypto.ts';
import { follow, listFollows, shareFollowed, targets, unfollow } from './follows.ts';
import { Refusal, headers, readBody, type Env } from './http.ts';
import {
  addPasskey,
  addPasskeyOptions,
  dayIsFull,
  newRecoveryCode,
  recover,
  removePasskey,
  savedRecoveryCode,
  signIn,
  signInOptions,
  signUp,
  signUpOptions,
  type Outcome,
} from './passkeys.ts';
import { cleanUp, clearCookie, markUpkeep, now, readSession, requireTrust, type Session } from './sessions.ts';

type Body = Record<string, unknown>;
interface Reply {
  body: unknown;
  setCookie?: string;
}

/** Routes anyone may call. They are counted against the stricter limit. */
const OPEN: Record<string, (env: Env, body: Body, session: Session | null) => Promise<Reply>> = {
  'POST /v1/sign-up/options': async (env) => ({ body: await signUpOptions(env) }),
  'POST /v1/sign-up': (env, body): Promise<Outcome> => signUp(env, body),
  'POST /v1/sign-in/options': async (env) => ({ body: await signInOptions(env) }),
  'POST /v1/sign-in': (env, body, session): Promise<Outcome> => signIn(env, body, session),
  'POST /v1/recover': (env, body): Promise<Outcome> => recover(env, body),
};

/** Routes that need a session. */
const SIGNED_IN: Record<string, (env: Env, session: Session, body: Body) => Promise<Reply>> = {
  // What is held about the account, so the site can show it (a maintainer's saves are in the log).
  'GET /v1/account': async (env, session) => {
    const { results: passkeys } = await env.DB.prepare(
      'select id, added_on as addedOn from passkeys where account_id = ? order by added_on, id',
    )
      .bind(session.accountId)
      .all();
    const code = await env.DB.prepare('select recovery_hash is not null as saved from accounts where id = ?')
      .bind(session.accountId)
      .first<{ saved: number }>();
    return {
      body: {
        // Shown to its owner, who needs it to be made a maintainer.
        id: session.accountId,
        maintainer: session.maintainer,
        trusted: session.trusted,
        recovering: session.recovering,
        // Whether its owner ever said they saved a recovery code.
        codeSaved: code?.saved === 1,
        passkeys,
        follows: await listFollows(env.DB, session.accountId),
      },
    };
  },
  'POST /v1/account/delete': async (env, session) => {
    requireTrust(session);
    // Passkeys, sessions and follows go with it (on delete cascade).
    await env.DB.prepare('delete from accounts where id = ?').bind(session.accountId).run();
    return { body: {}, setCookie: clearCookie };
  },
  'POST /v1/polis-id': async (env, session, body) => {
    const discussion = body.discussion;
    if (typeof discussion !== 'string' || !/^[a-z0-9-]{1,100}$/.test(discussion))
      throw new Refusal(400, 'bad_request', 'Which discussion?');
    return { body: { id: await polisId(env.POLIS_KEY, session.accountId, discussion) } };
  },
  'POST /v1/passkeys/options': async (env, session) => ({ body: await addPasskeyOptions(env, session) }),
  'POST /v1/passkeys': async (env, session, body) => ({ body: await addPasskey(env, session, body) }),
  'POST /v1/passkeys/remove': async (env, session, body) => ({
    body: await removePasskey(env, session, String(body.id ?? '')),
  }),
  'POST /v1/recovery-code': async (env, session) => ({ body: await newRecoveryCode(env, session) }),
  'POST /v1/recovery-code/saved': async (env, session, body) => ({
    body: await savedRecoveryCode(env, session, body),
  }),
  'POST /v1/sign-out': async (env, session) => {
    await env.DB.prepare('delete from sessions where token_hash = ?').bind(session.tokenHash).run();
    return { body: {}, setCookie: clearCookie };
  },
  'POST /v1/sign-out/everywhere': async (env, session) => {
    await env.DB.prepare('delete from sessions where account_id = ?').bind(session.accountId).run();
    return { body: {}, setCookie: clearCookie };
  },
  'POST /v1/follows': async (env, session, body) => {
    const list = targets(body.targets);
    try {
      await follow(env.DB, session.accountId, list);
    } finally {
      // At once, so nothing new is deleted before the hourly list, and also when only some of
      // it fitted. The hourly list catches a failure here.
      const synced = list.filter((t) => t.type !== 'discussion');
      if (synced.length) await env.DISCUSSIONS.addFollowed(synced).catch(() => undefined);
    }
    return { body: {} };
  },
  'POST /v1/follows/remove': async (env, session, body) => {
    await unfollow(env.DB, session.accountId, targets(body.targets));
    return { body: {} };
  },
  'GET /v1/admin/discussions': async (env, session) => ({ body: await listDiscussions(env, session) }),
  'POST /v1/admin/discussions': async (env, session, body) => ({ body: await saveDiscussion(env, session, body) }),
  'POST /v1/admin/discussions/delete': async (env, session, body) => ({
    body: await deleteDiscussion(env, session, body),
  }),
  'POST /v1/admin/requests/clear': async (env, session, body) => ({ body: await clearRequests(env, session, body) }),
};

/** Whether the clean-up still runs and people can still join, for the scheduled health check. */
async function health(env: Env): Promise<Reply & { status: number }> {
  const row = await env.DB.prepare("select finished_at from upkeep where job = 'clean-up'").first<{
    finished_at: number;
  }>();
  const cleanUp = !!row && now() - row.finished_at < 3 * 3600;
  const signUp = !(await dayIsFull(env));
  const ok = cleanUp && signUp;
  return { status: ok ? 200 : 503, body: { ok, cleanUp, signUp } };
}

async function handle(request: Request, env: Env, url: URL): Promise<Reply & { status?: number }> {
  if (request.method === 'GET' && url.pathname === '/health') return health(env);
  // Not just CORS, which only hides the answer: a request from another page is never acted on.
  if (request.headers.get('origin') !== env.SITE_ORIGIN)
    throw new Refusal(403, 'wrong_origin', 'This only answers the CommonHall site.');

  const route = `${request.method} ${url.pathname}`;
  const open = Object.hasOwn(OPEN, route) ? OPEN[route] : undefined;
  const signedIn = Object.hasOwn(SIGNED_IN, route) ? SIGNED_IN[route] : undefined;
  if (!open && !signedIn) throw new Refusal(404, 'not_found', 'Not found.');

  const { success } = await (open ? env.SIGN_IN_LIMITER : env.API_LIMITER).limit({ key: clientKey(request) });
  // New accounts share a limit for the day, which one network then needs hours to use up.
  const mayJoin =
    route !== 'POST /v1/sign-up/options' || (await env.SIGN_UP_LIMITER.limit({ key: networkKey(request) })).success;
  // Each change writes up to 50 rows, and writes are what D1 charges for.
  const mayFollow =
    !url.pathname.startsWith('/v1/follows') ||
    request.method !== 'POST' ||
    (await env.FOLLOW_LIMITER.limit({ key: clientKey(request) })).success;
  if (!success || !mayJoin || !mayFollow)
    throw new Refusal(429, 'slow_down', 'Too many requests. Please wait a minute and try again.');

  const body = request.method === 'POST' ? await readBody(request) : {};
  const session = await readSession(env.DB, request);
  if (open) return open(env, body, session);
  if (!session) throw new Refusal(401, 'signed_out', 'You’re signed out.');
  return signedIn!(env, session, body);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const out = headers(env);
    if (request.method === 'OPTIONS') {
      out.set('access-control-allow-methods', 'GET, POST');
      out.set('access-control-allow-headers', 'content-type');
      out.set('access-control-max-age', '86400');
      return new Response(null, { status: 204, headers: out });
    }
    try {
      const { body, setCookie, status } = await handle(request, env, url);
      if (setCookie) out.set('set-cookie', setCookie);
      return new Response(JSON.stringify(body), { status: status ?? 200, headers: out });
    } catch (error) {
      if (error instanceof Refusal)
        return new Response(JSON.stringify({ error: error.code, message: error.message }), {
          status: error.status,
          headers: out,
        });
      // The route and the kind of error only: a database error's text can quote values.
      console.error(JSON.stringify({ route: url.pathname.slice(0, 40), error: (error as Error)?.name ?? 'unknown' }));
      return new Response(JSON.stringify({ error: 'failed', message: 'Something went wrong. Please try again.' }), {
        status: 500,
        headers: out,
      });
    }
  },

  async scheduled(_event: unknown, env: Env): Promise<void> {
    await cleanUp(env.DB);
    // Marked as done only after both, so /health says when either stops.
    await shareFollowed(env);
    await markUpkeep(env.DB);
  },
};
