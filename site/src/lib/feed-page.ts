/** Reading the feed (public.feed) page by page. */

export const FEED_COLUMNS =
  'id,target_type,target_id,kind,member_type,member_id,occurred_at,summary,payload,reason,unread';

interface Entry {
  id: number | null;
  target_type: string;
  target_id: string;
  kind: string;
  occurred_at: string;
  payload: Record<string, unknown>;
}

/** Roll calls come from a view with no id of their own: the person and the vote name the row. */
const entryKey = (e: Entry) =>
  e.id !== null
    ? String(e.id)
    : [e.kind, e.target_type, e.target_id, e.payload.vote_id ?? e.payload.local_vote_id ?? e.occurred_at].join('|');

/** Add a page, leaving out entries already shown: new events shift the pages while someone reads. */
export function addPage<T extends Entry>(shown: T[], page: T[]): T[] {
  const seen = new Set(shown.map(entryKey));
  return [...shown, ...page.filter((e) => !seen.has(entryKey(e)) && seen.add(entryKey(e)))];
}

/**
 * The date to show. Council roll calls have only a meeting date, which the feed gives as
 * midnight UTC: keep that date, rather than reading it as the evening before in Eastern time.
 */
export const feedDate = (e: Entry): string =>
  typeof e.payload.local_vote_id === 'string' ? e.occurred_at.slice(0, 10) : e.occurred_at;
