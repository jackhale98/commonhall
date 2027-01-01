/**
 * The visitor's feed: what they follow comes from their account, what happened from the data
 * Worker, which is sent the list and keeps none of it. What is new since last time is
 * remembered in this browser.
 */
import { UNREAD_KEY, account } from './auth';
import { post } from './data-worker';
import type { Level } from './feed-filters';
import type { FeedEntry } from './feed-page';

const SEEN_KEY = 'commonhall-feed-seen';
const PAGE = 30;

export type Show = '' | 'bill' | 'member' | 'state' | 'local';

export interface FeedPage {
  items: FeedEntry[];
  more: boolean;
  /** How many things the visitor follows. */
  follows: number;
}

/** A page of the feed; null when signed out. */
export async function loadFeed(
  options: { show?: Show; level?: Level; offset?: number; limit?: number } = {},
): Promise<FeedPage | null> {
  const who = await account();
  if (!who) return null;
  if (!who.follows.length) return { items: [], more: false, follows: 0 };
  const page = await post<{ items: FeedEntry[]; more: boolean }>('/v1/feed', {
    targets: who.follows,
    limit: PAGE,
    ...options,
  });
  return { ...page, follows: who.follows.length };
}

/** The newest entries at the last visit, and when the oldest of them happened. */
export interface Seen {
  keys: string[];
  from: string;
}

/**
 * Entries that weren't there last time. One that arrives late counts too, as long as it isn't
 * older than everything shown then (that is a new follow's history). On a first visit, none.
 */
export function newEntries<T extends Pick<FeedEntry, 'key' | 'occurred_at'>>(items: T[], seen: Seen | null): T[] {
  if (!seen) return [];
  const known = new Set(seen.keys);
  return items.filter((e) => !known.has(e.key) && Date.parse(e.occurred_at) >= Date.parse(seen.from));
}

export function seenNow(items: Pick<FeedEntry, 'key' | 'occurred_at'>[], now = new Date()): Seen {
  const last = items.at(-1);
  return {
    keys: items.map((e) => e.key),
    // With nothing to show yet, anything from today on is new.
    from: last?.occurred_at ?? new Date(now.getTime() - 86_400_000).toISOString(),
  };
}

export function lastSeen(): Seen | null {
  try {
    const value = JSON.parse(localStorage.getItem(SEEN_KEY) ?? 'null') as Seen | null;
    return value && Array.isArray(value.keys) && typeof value.from === 'string' ? value : null;
  } catch {
    return null;
  }
}

export function markSeen(items: FeedEntry[]): void {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(seenNow(items)));
    sessionStorage.setItem(UNREAD_KEY, JSON.stringify({ at: Date.now(), n: 0 }));
  } catch {
    // No storage: nothing is ever marked new.
  }
}

/** How many entries are new, for the badge beside "Feed". Asked at most every ten minutes. */
export async function unreadCount(): Promise<number> {
  const seen = lastSeen();
  if (!seen) return 0;
  try {
    const kept = JSON.parse(sessionStorage.getItem(UNREAD_KEY) ?? 'null') as { at: number; n: number } | null;
    if (kept && Date.now() - kept.at < 600_000) return kept.n;
  } catch {
    // Ask.
  }
  const n = newEntries((await loadFeed())?.items ?? [], seen).length;
  try {
    sessionStorage.setItem(UNREAD_KEY, JSON.stringify({ at: Date.now(), n }));
  } catch {
    // Ask again on the next page.
  }
  return n;
}
