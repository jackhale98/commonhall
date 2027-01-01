import { useEffect, useState } from 'preact/hooks';
import { hasAccounts } from '../lib/config';
import { accountUrl, follow, hasStoredSession, isFollowing, savePendingFollow, unfollow } from '../lib/auth';

interface Props {
  targetType: 'bill' | 'member' | 'state_bill' | 'state_legislator' | 'local_matter' | 'local_official' | 'discussion';
  targetId: string;
  /** Used in the accessible name, e.g. "H.R. 1". */
  label: string;
}

type State = 'unknown' | 'signed-out' | 'following' | 'not-following' | 'busy' | 'error';

/**
 * One button for every followable thing. Signed out, it remembers the intended
 * follow and sends the visitor to sign in; the account page completes it.
 */
export default function FollowButton({ targetType, targetId, label }: Props) {
  const [state, setState] = useState<State>('unknown');
  // What the database last said, kept through an error so "Try again" repeats the same
  // action (a failed unfollow used to be retried as a follow). Null: the check itself failed.
  const [known, setKnown] = useState<boolean | null>(null);

  const settle = (following: boolean) => {
    setKnown(following);
    setState(following ? 'following' : 'not-following');
  };

  useEffect(() => {
    if (!hasStoredSession()) {
      setState('signed-out');
      return;
    }
    (async () => {
      try {
        const following = await isFollowing(targetType, targetId);
        if (following === null) return setState('signed-out');
        settle(following);
      } catch {
        setState('error');
      }
    })();
  }, [targetType, targetId]);

  const onClick = async () => {
    if (state === 'signed-out' || state === 'unknown') {
      const here = window.location.pathname + window.location.search;
      savePendingFollow(targetType, targetId, here);
      window.location.href = accountUrl(here);
      return;
    }
    setState('busy');
    try {
      if (known === null) {
        // We never learned whether they follow it: check first, and let them decide.
        const following = await isFollowing(targetType, targetId);
        if (following === null) setState('signed-out');
        else settle(following);
        return;
      }
      if (known) await unfollow(targetType, targetId);
      else await follow(targetType, targetId);
      settle(!known);
    } catch {
      // Signed out meanwhile: the next press leads to signing in.
      setState(hasStoredSession() ? 'error' : 'signed-out');
    }
  };

  // A copy of the site without accounts, such as the demo.
  if (!hasAccounts) return null;
  const following = state === 'following';
  // While saving or after an error, the name still says what a press will do.
  const action = known ? `Unfollow ${label}` : `Follow ${label}`;
  return (
    <button
      type="button"
      class={following ? 'follow-button following' : 'follow-button primary'}
      aria-pressed={state === 'following' || state === 'not-following' ? following : undefined}
      aria-label={state === 'error' ? `Try again: ${known === null ? `check ${label}` : action}` : action}
      disabled={state === 'busy'}
      onClick={onClick}
    >
      {state === 'busy' ? 'Saving…' : following ? '✓ Following' : state === 'error' ? 'Try again' : 'Follow'}
    </button>
  );
}
