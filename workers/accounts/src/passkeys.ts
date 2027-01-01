import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { base64url, fromBase64url, randomToken, recoveryCode, recoveryHash, sha256 } from './crypto.ts';
import { Refusal, type Env } from './http.ts';
import { newSession, now, requireTrust, type Session } from './sessions.ts';

const CHALLENGE_SECONDS = 5 * 60;
export const MAX_PASSKEYS = 10;
/** New accounts a day, all together: a brake on scripts. The database holds to it (new_accounts). */
export const MAX_NEW_A_DAY = 1000;

export interface Outcome {
  body: Record<string, unknown>;
  setCookie: string;
}

type Purpose = 'signup' | 'signin' | 'add';
const today = () => new Date().toISOString().slice(0, 10);
const refused = () => new Refusal(400, 'passkey_refused', 'That passkey couldn’t be checked. Please try again.');

async function keepChallenge(env: Env, challenge: string, purpose: Purpose, accountId: string | null) {
  await env.DB.prepare('insert into challenges (hash, purpose, account_id, expires_at) values (?, ?, ?, ?)')
    .bind(await sha256(challenge), purpose, accountId, now() + CHALLENGE_SECONDS)
    .run();
}

/**
 * Take back the challenge an answer was made for: once only, for the purpose it was given
 * out for. The answer names it, and the library then checks that the passkey signed it.
 */
async function takeChallenge(env: Env, response: { response: { clientDataJSON: string } }, purpose: Purpose) {
  let challenge: unknown;
  try {
    const data: unknown = JSON.parse(new TextDecoder().decode(fromBase64url(response.response.clientDataJSON)));
    challenge = (data as { challenge?: unknown }).challenge;
  } catch {
    throw refused();
  }
  if (typeof challenge !== 'string' || challenge.length > 200) throw refused();
  const row = await env.DB.prepare(
    'delete from challenges where hash = ? and purpose = ? and expires_at > ? returning account_id',
  )
    .bind(await sha256(challenge), purpose, now())
    .first<{ account_id: string | null }>();
  if (!row) throw new Refusal(400, 'expired', 'That took too long. Please try again.');
  return { challenge, accountId: row.account_id };
}

const isText = (v: unknown): v is string => typeof v === 'string';

/** The parts of a passkey's answer read before the library checks the rest. */
function answer<T>(value: unknown): T {
  const v = value as { id?: unknown; response?: { clientDataJSON?: unknown } } | null | undefined;
  if (!v || !isText(v.id) || v.id.length > 1400 || !isText(v.response?.clientDataJSON)) throw refused();
  return value as T;
}

async function registrationOptions(env: Env, purpose: 'signup' | 'add', accountId: string, existing: string[]) {
  const label = `CommonHall account (made ${today()})`;
  const options = await generateRegistrationOptions({
    rpName: 'CommonHall',
    rpID: env.RP_ID,
    userID: new TextEncoder().encode(accountId),
    userName: label,
    userDisplayName: label,
    // Don't ask what make of device it is: we have no use for the answer.
    attestationType: 'none',
    excludeCredentials: existing.map((id) => ({ id })),
    // Found without typing a name, and only after the device checks it is its owner.
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  await keepChallenge(env, options.challenge, purpose, accountId);
  return options;
}

async function checkRegistration(env: Env, body: Record<string, unknown>, purpose: 'signup' | 'add') {
  const response = answer<RegistrationResponseJSON>(body.response);
  const { challenge, accountId } = await takeChallenge(env, response, purpose);
  const result = await verifyRegistrationResponse({
    response,
    expectedChallenge: challenge,
    expectedOrigin: env.SITE_ORIGIN,
    expectedRPID: env.RP_ID,
    requireUserVerification: true,
  }).catch(() => null);
  if (!result?.verified || !accountId) throw refused();
  const { credential } = result.registrationInfo;
  const taken = await env.DB.prepare('select 1 as x from passkeys where id = ?').bind(credential.id).first();
  if (taken) throw new Refusal(409, 'passkey_exists', 'That passkey already belongs to an account.');
  return { accountId, credential };
}

type Credential = Awaited<ReturnType<typeof checkRegistration>>['credential'];

/** Holds the limit per account in the statement itself, so two at once can't pass it. */
const insertPasskey = (env: Env, accountId: string, c: Credential) =>
  env.DB.prepare(
    `insert into passkeys (id, account_id, public_key, counter, added_on)
     select ?1, ?2, ?3, ?4, ?5
      where (select count(*) from passkeys where account_id = ?2) < ?6`,
  ).bind(c.id, accountId, base64url(c.publicKey), c.counter, today(), MAX_PASSKEYS);

/** Whether as many accounts as a day allows were made today. /health reports it: nobody can join then. */
export async function dayIsFull(env: Env): Promise<boolean> {
  const row = await env.DB.prepare('select n from new_accounts where day = ?').bind(today()).first<{ n: number }>();
  return (row?.n ?? 0) >= MAX_NEW_A_DAY;
}

async function checkDailyLimit(env: Env) {
  if (await dayIsFull(env)) throw new Refusal(503, 'busy', 'Too many new accounts today. Please try again tomorrow.');
}

export async function signUpOptions(env: Env) {
  await checkDailyLimit(env);
  return registrationOptions(env, 'signup', randomToken(16), []);
}

/** Nothing is stored about someone until their passkey checks out; then all of it at once. */
export async function signUp(env: Env, body: Record<string, unknown>): Promise<Outcome> {
  const { accountId, credential } = await checkRegistration(env, body, 'signup');
  await checkDailyLimit(env);
  const code = recoveryCode();
  const session = await newSession(env.DB, accountId);
  await env.DB.batch([
    env.DB.prepare('insert into new_accounts (day, n) values (?, 1) on conflict (day) do update set n = n + 1').bind(
      today(),
    ),
    env.DB.prepare('insert into accounts (id, new_recovery_hash) values (?, ?)').bind(
      accountId,
      await recoveryHash(code),
    ),
    insertPasskey(env, accountId, credential),
    session.insert,
  ]).catch(async (error: unknown) => {
    // Another sign-up may have taken the day's last place meanwhile.
    await checkDailyLimit(env);
    throw error;
  });
  return { body: { recoveryCode: code }, setCookie: session.setCookie };
}

export async function signInOptions(env: Env) {
  // No list of passkeys: the device offers its own, and we say nothing about who has one.
  const options = await generateAuthenticationOptions({ rpID: env.RP_ID, userVerification: 'required' });
  await keepChallenge(env, options.challenge, 'signin', null);
  return options;
}

/**
 * Sign in. With `confirm`, the person is already signed in and is only proving it's them:
 * a passkey of another account is refused, so what they confirmed isn't done to that one.
 */
export async function signIn(env: Env, body: Record<string, unknown>, current: Session | null): Promise<Outcome> {
  const response = answer<AuthenticationResponseJSON>(body.response);
  const { challenge } = await takeChallenge(env, response, 'signin');
  const stored = await env.DB.prepare('select account_id, public_key, counter from passkeys where id = ?')
    .bind(response.id)
    .first<{ account_id: string; public_key: string; counter: number }>();
  if (!stored) throw new Refusal(400, 'unknown_passkey', 'That passkey isn’t connected to an account here any more.');
  const result = await verifyAuthenticationResponse({
    response,
    expectedChallenge: challenge,
    expectedOrigin: env.SITE_ORIGIN,
    expectedRPID: env.RP_ID,
    credential: { id: response.id, publicKey: fromBase64url(stored.public_key), counter: stored.counter },
    requireUserVerification: true,
  }).catch(() => null);
  if (!result?.verified) throw refused();
  if (body.confirm === true && current?.accountId !== stored.account_id)
    throw new Refusal(409, 'other_account', 'That passkey is for a different account. Use one of this account’s.');
  const session = await newSession(env.DB, stored.account_id, { id: response.id, counter: stored.counter });
  const [opened] = await env.DB.batch([
    session.insert,
    env.DB.prepare('update passkeys set counter = ? where id = ?').bind(
      result.authenticationInfo.newCounter,
      response.id,
    ),
    // The session this browser had is replaced, not left behind.
    env.DB.prepare('delete from sessions where token_hash = ?').bind(current?.tokenHash ?? ''),
  ]);
  if (!opened?.meta?.changes) throw refused();
  return { body: {}, setCookie: session.setCookie };
}

/**
 * Get back in with the recovery code. Signs out everywhere else. The code keeps working
 * until a new one is saved, so losing the connection here doesn't lose the account.
 * It ends maintainer rights: a code found on paper must not be able to publish.
 */
export async function recover(env: Env, body: Record<string, unknown>): Promise<Outcome> {
  const hash = isText(body.code) && body.code.length <= 100 ? await recoveryHash(body.code) : null;
  const account =
    hash &&
    (await env.DB.prepare('select id from accounts where recovery_hash = ?1 or new_recovery_hash = ?1')
      .bind(hash)
      .first<{ id: string }>());
  if (!account) throw new Refusal(400, 'wrong_code', 'That recovery code isn’t right.');
  const session = await newSession(env.DB, account.id);
  await env.DB.batch([
    env.DB.prepare('delete from sessions where account_id = ?').bind(account.id),
    env.DB.prepare('update accounts set maintainer = 0, recovery_used = 1 where id = ?').bind(account.id),
    session.insert,
  ]);
  return { body: {}, setCookie: session.setCookie };
}

export async function addPasskeyOptions(env: Env, session: Session) {
  requireTrust(session);
  const { results } = await env.DB.prepare('select id from passkeys where account_id = ?')
    .bind(session.accountId)
    .all<{ id: string }>();
  if (results.length >= MAX_PASSKEYS) throw tooMany();
  return registrationOptions(
    env,
    'add',
    session.accountId,
    results.map((r) => r.id),
  );
}

const tooMany = () => new Refusal(409, 'too_many', `You can have ${MAX_PASSKEYS} passkeys. Remove one first.`);

/** Add a passkey. After a recovery it also gives a new recovery code for the one that was used. */
export async function addPasskey(env: Env, session: Session, body: Record<string, unknown>) {
  requireTrust(session);
  const { accountId, credential } = await checkRegistration(env, body, 'add');
  if (accountId !== session.accountId) throw refused();
  const added = await insertPasskey(env, accountId, credential).run();
  if (!added.meta?.changes) throw tooMany();
  return session.recovering ? newRecoveryCode(env, session) : {};
}

/** Make a recovery code. The one before works until this one is known to be saved. */
export async function newRecoveryCode(env: Env, session: Session) {
  requireTrust(session);
  const code = recoveryCode();
  await env.DB.prepare('update accounts set new_recovery_hash = ? where id = ?')
    .bind(await recoveryHash(code), session.accountId)
    .run();
  return { recoveryCode: code };
}

/**
 * Its owner says they saved the new code, and shows it: the one before stops working, and
 * every other session ends, in case the old code opened it.
 */
export async function savedRecoveryCode(env: Env, session: Session, body: Record<string, unknown>) {
  const hash = isText(body.code) && body.code.length <= 100 ? await recoveryHash(body.code) : null;
  const [saved] = await env.DB.batch([
    env.DB.prepare(
      `update accounts set recovery_hash = new_recovery_hash, new_recovery_hash = null, recovery_used = 0
        where id = ? and new_recovery_hash = ?`,
    ).bind(session.accountId, hash),
    env.DB.prepare(
      `delete from sessions where account_id = ?1 and token_hash <> ?2
          and exists (select 1 from accounts where id = ?1 and recovery_hash = ?3)`,
    ).bind(session.accountId, session.tokenHash, hash),
  ]);
  if (!saved?.meta?.changes)
    throw new Refusal(409, 'wrong_code', 'A newer code has been made since. Please make another one.');
  return {};
}

/** Remove a passkey, but never the last one. Every other session ends, in case it was stolen. */
export async function removePasskey(env: Env, session: Session, id: string) {
  requireTrust(session);
  const [removed] = await env.DB.batch([
    env.DB.prepare(
      `delete from passkeys where id = ?1 and account_id = ?2
          and (select count(*) from passkeys where account_id = ?2) > 1`,
    ).bind(id, session.accountId),
    env.DB.prepare(
      `delete from sessions where account_id = ?1 and token_hash <> ?2
          and not exists (select 1 from passkeys where id = ?3)`,
    ).bind(session.accountId, session.tokenHash, id),
  ]);
  if (!removed?.meta?.changes)
    throw new Refusal(409, 'last_passkey', 'Add another passkey before you remove this one.');
  return {};
}
