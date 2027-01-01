/** Reading the feed page by page. */

/** An entry as the data Worker gives it (workers/data/src/feed.ts). */
export interface FeedEntry {
  /** Names the entry: a change's number, or the person and the roll call. */
  key: string;
  target_type: string;
  target_id: string;
  kind: string;
  member_type: string | null;
  member_id: string | null;
  occurred_at: string;
  summary: string;
  payload: Record<string, unknown>;
  reason: 'target' | 'legislator';
}

/** Add a page, leaving out entries already shown: new events shift the pages while someone reads. */
export function addPage<T extends Pick<FeedEntry, 'key'>>(shown: T[], page: T[]): T[] {
  const seen = new Set(shown.map((e) => e.key));
  return [...shown, ...page.filter((e) => !seen.has(e.key) && seen.add(e.key))];
}

/**
 * The date to show. Council roll calls have only a meeting date, which the feed gives as
 * midnight UTC: keep that date, rather than reading it as the evening before in Eastern time.
 */
export const feedDate = (e: Pick<FeedEntry, 'occurred_at' | 'payload'>): string =>
  typeof e.payload.local_vote_id === 'string' ? e.occurred_at.slice(0, 10) : e.occurred_at;
