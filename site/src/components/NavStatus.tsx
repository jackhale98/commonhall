import { useEffect, useState } from 'preact/hooks';
import { forgetOldSession, hasStoredSession } from '../lib/auth';
import { unreadCount } from '../lib/feed';

/** How much is new next to "Feed" for signed-in visitors; renders nothing otherwise. */
export default function NavStatus() {
  const [count, setCount] = useState(0);
  useEffect(() => {
    forgetOldSession();
    if (hasStoredSession())
      unreadCount()
        .then(setCount)
        .catch(() => undefined);
  }, []);
  if (count === 0) return null;
  return (
    <span class="badge" aria-label={`${count} new`}>
      {count >= 30 ? '30+' : count}
    </span>
  );
}
