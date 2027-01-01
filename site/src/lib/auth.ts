/**
 * The signed-in visitor: a session with the accounts Worker (workers/accounts,
 * docs/accounts-security.md). The session is a cookie no script can read, so this file keeps
 * only a note in the browser that there may be one; without it, pages ask nothing.
 */
import { safeNext as checkNext } from '@civic/congress-client/safe-url';
import { ACCOUNTS_URL, hasAccounts } from './config';
import { deviceArea, type MyArea } from './my-area';
import { href } from './paths';

const SIGNED_IN_KEY = 'commonhall-signed-in';
const PENDING_KEY = 'commonhall-pending-follow';
/** What the earlier, emailed sign-in left in the browser: an email address and a token. */
const OLD_KEYS = ['civic-auth', 'civic-pending-follow', 'civic.request-client'];

function storage(kind: 'localStorage' | 'sessionStorage' = 'localStorage'): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window[kind];
  } catch {
    return null;
  }
}

/** True if a session might exist (cheap check, no network). */
export function hasStoredSession(): boolean {
  return hasAccounts && storage()?.getItem(SIGNED_IN_KEY) === '1';
}

/** Remove what the emailed sign-in kept here. Called once per page (NavStatus). */
export function forgetOldSession(): void {
  for (const key of OLD_KEYS) storage()?.removeItem(key);
}

/** Refused by the accounts Worker. `code` is for the page to act on, `message` for the reader. */
export class AccountError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AccountError';
  }
}

/** Ask the accounts Worker. With a body it is a POST. */
export async function call<T = Record<string, never>>(path: string, body?: object): Promise<T> {
  const response = await fetch(`${ACCOUNTS_URL.replace(/\/$/, '')}/v1/${path}`, {
    method: body ? 'POST' : 'GET',
    credentials: 'include',
    ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const answer = (await response.json().catch(() => ({}))) as { error?: string; message?: string };
  if (response.ok) return answer as T;
  if (answer.error === 'signed_out') markSignedOut();
  throw new AccountError(
    response.status,
    answer.error ?? 'failed',
    answer.message ?? 'Something went wrong. Please try again.',
  );
}

export interface PendingTarget {
  targetType: string;
  targetId: string;
}

/** Everything the accounts Worker holds about the visitor. */
export interface Account {
  id: string;
  maintainer: boolean;
  /** A passkey was used in the last few minutes. */
  trusted: boolean;
  /** Got back in with the recovery code and hasn't added a passkey yet. */
  /** The recovery code was used, and no new one has been saved since. */
  recovering: boolean;
  /** Whether they ever said they saved a recovery code. */
  codeSaved: boolean;
  passkeys: { id: string; addedOn: string }[];
  follows: { type: string; id: string }[];
}

let current: Promise<Account | null> | undefined;

/** The signed-in account, asked for once per page; null when signed out. */
export function account(): Promise<Account | null> {
  if (!hasStoredSession()) return Promise.resolve(null);
  current ??= call<Account>('account').catch((error: unknown) => {
    // A failed load isn't kept, so trying again asks again.
    current = undefined;
    if (error instanceof AccountError && error.code === 'signed_out') return null;
    throw error;
  });
  return current;
}

/** Ask again next time: something about the account changed. */
export function accountChanged(): void {
  current = undefined;
}

export function markSignedIn(): void {
  storage()?.setItem(SIGNED_IN_KEY, '1');
  accountChanged();
}

export function markSignedOut(): void {
  storage()?.removeItem(SIGNED_IN_KEY);
  // What was kept for the account: the admin link, and which feed entries were shown (they say
  // whom someone follows, and the next person at this browser may be someone else).
  for (const key of [ADMIN_KEY, UNREAD_KEY]) storage('sessionStorage')?.removeItem(key);
  storage()?.removeItem(SEEN_KEY);
  accountChanged();
}

export const ADMIN_KEY = 'commonhall-admin';
export const UNREAD_KEY = 'commonhall-unread';
export const SEEN_KEY = 'commonhall-feed-seen';

export function accountUrl(next?: string): string {
  return next ? `${href('account/')}?next=${encodeURIComponent(next)}` : href('account/');
}

export interface PendingFollow {
  targets: PendingTarget[];
  returnTo: string;
  at: number;
}

/** Remember follows the visitor asked for while signed out, in this tab, for an hour. */
export function savePendingFollows(targets: PendingTarget[], returnTo: string) {
  storage('sessionStorage')?.setItem(PENDING_KEY, JSON.stringify({ targets, returnTo, at: Date.now() }));
}

export function savePendingFollow(targetType: string, targetId: string, returnTo: string) {
  savePendingFollows([{ targetType, targetId }], returnTo);
}

export function takePendingFollow(): PendingFollow | null {
  const store = storage('sessionStorage');
  const raw = store?.getItem(PENDING_KEY);
  store?.removeItem(PENDING_KEY);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as PendingFollow;
    return Date.now() - value.at < 3_600_000 && Array.isArray(value.targets) ? value : null;
  } catch {
    return null;
  }
}

/** A same-site path to return to after signing in, or null (no open redirects: `/\\evil.com` is refused). */
export function safeNext(next: string | null): string | null {
  return checkNext(next, window.location.origin);
}

/** Change the follows on the account as loaded, so every Follow button on the page agrees. */
async function changeFollows(change: (follows: Account['follows']) => Account['follows']) {
  const loaded = await current?.catch(() => null);
  if (loaded) loaded.follows = change(loaded.follows);
  storage('sessionStorage')?.removeItem(UNREAD_KEY);
}

const same = (a: { type: string; id: string }, b: { type: string; id: string }) => a.type === b.type && a.id === b.id;

export async function followMany(targets: PendingTarget[]): Promise<void> {
  const list = targets.map((t) => ({ type: t.targetType, id: t.targetId }));
  // The Worker takes 50 at a time.
  for (let i = 0; i < list.length; i += 50) await call('follows', { targets: list.slice(i, i + 50) });
  await changeFollows((have) => [...have, ...list.filter((t) => !have.some((h) => same(h, t)))]);
}

export function follow(targetType: string, targetId: string): Promise<void> {
  return followMany([{ targetType, targetId }]);
}

export async function unfollow(targetType: string, targetId: string): Promise<void> {
  const target = { type: targetType, id: targetId };
  await call('follows/remove', { targets: [target] });
  await changeFollows((have) => have.filter((h) => !same(h, target)));
}

/** The ids the visitor follows of one kind ("bill", "state_legislator", …); none when signed out. */
export async function followedIds(targetType: string): Promise<string[]> {
  return ((await account())?.follows ?? []).filter((f) => f.type === targetType).map((f) => f.id);
}

/** Whether the visitor follows it; null when signed out. */
export async function isFollowing(targetType: string, targetId: string): Promise<boolean | null> {
  const who = await account();
  return who ? who.follows.some((f) => same(f, { type: targetType, id: targetId })) : null;
}

export interface SavedDistricts {
  state: string | null;
  congressional_district: number | null;
  state_upper_district: string | null;
  state_lower_district: string | null;
  city: string | null;
  council_district: number | null;
}

/** The visitor's districts and town, remembered on this device (lib/my-area.ts), or null. */
export const savedDistricts = (): MyArea | null => deviceArea();

/** The visitor's id on Pol.is in one discussion, unlike theirs in any other; null when signed out. */
export async function polisId(discussion: string): Promise<string | null> {
  if (!hasStoredSession()) return null;
  try {
    return (await call<{ id: string }>('polis-id', { discussion })).id;
  } catch (error) {
    if (error instanceof AccountError && error.code === 'signed_out') return null;
    throw error;
  }
}

/** Another page could show this one in a frame and trick someone into pressing its buttons. */
export const isFramed = (): boolean => window.top !== window.self;
