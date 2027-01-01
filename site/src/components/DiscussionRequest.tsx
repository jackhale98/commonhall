import { useEffect, useState } from 'preact/hooks';
import { askedToken, keepToken, newToken } from '../lib/asked';
import { DataWorkerError, get, hasDataWorker, post } from '../lib/data-worker';
import { discussionHref } from '../lib/paths';
import type { Discussion, DiscussionTargetType } from '../lib/types';

interface Props {
  targetType: DiscussionTargetType;
  targetId: string;
  /** The item's discussion as of the last site build. */
  built?: Known;
}
type Known = Pick<Discussion, 'id' | 'title' | 'status'>;

/**
 * "Ask for a discussion" on an item, with a public count (never who asked). It needs no
 * account, and isn't tied to one when there is one (lib/asked.ts).
 */
export default function DiscussionRequest({ targetType, targetId, built }: Props) {
  const item = `${targetType}:${targetId}`;
  const [count, setCount] = useState<number | null>(null);
  const [mine, setMine] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // The discussion now: one can be opened, closed or deleted after the site was built.
  const [live, setLive] = useState<Known | null>(built ?? null);

  useEffect(() => {
    if (!hasDataWorker) return;
    setMine(askedToken(item) !== null);
    // Any discussion opened since the build, and the count.
    get<{ count: number; discussion: Known | null }>('/v1/discussion-state', { type: targetType, id: targetId })
      .then((state) => {
        if (!state) return;
        setLive(state.discussion);
        setCount(state.count);
      })
      .catch(() => undefined);
  }, [targetType, targetId]);

  if (!hasDataWorker && !live) return null;

  const toggle = async () => {
    setBusy(true);
    setError('');
    try {
      const token = askedToken(item) ?? newToken();
      // Kept before asking, so a request that goes through can always be taken back.
      if (!mine) keepToken(item, token);
      await post('/v1/discussion-requests', { type: targetType, id: targetId, token, on: !mine });
      if (mine) keepToken(item, null);
      setCount((c) => Math.max(0, (c ?? 0) + (mine ? -1 : 1)));
      setMine(!mine);
    } catch (e) {
      const status = e instanceof DataWorkerError ? e.status : 0;
      // Refused, so there is nothing to take back.
      if (!mine && status)
        try {
          keepToken(item, null);
        } catch {
          // Nothing was kept.
        }
      setError(
        e instanceof DOMException
          ? 'This browser keeps nothing for this site, so it can’t ask.'
          : status === 429 || status === 503
            ? 'Too many requests just now. Please try again in a few minutes.'
            : status === 404
              ? 'We only just added this item. Please try again in an hour.'
              : 'Couldn’t save that; please try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  if (live) {
    return (
      <p class="notice discussion-callout">
        <strong>{live.status === 'open' ? 'Discussion open:' : 'Discussion (closed):'}</strong>{' '}
        <a href={discussionHref(live.id)}>{live.title}</a>
      </p>
    );
  }

  return (
    <div class="discussion-request cluster small">
      <button type="button" aria-pressed={mine ?? undefined} disabled={busy} onClick={toggle}>
        {mine ? '✓ You asked for a discussion' : 'Ask for a public discussion of this'}
      </button>
      {count !== null && count > 0 && (
        <span class="muted">
          {count} {count === 1 ? 'person has' : 'people have'} asked
        </span>
      )}
      {error && (
        <span class="error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
