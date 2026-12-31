import { hasEnded, jurisdictionLabel } from '../lib/discussions';
import { formatDate } from '../lib/format';
import { discussionHref } from '../lib/paths';
import type { Discussion } from '../lib/types';

/** One discussion in a list. Shared by build-time pages and the live list. */
export default function DiscussionCardView({ discussion: d }: { discussion: Discussion }) {
  const excerpt = d.prompt.length > 220 ? `${d.prompt.slice(0, 217)}…` : d.prompt;
  const ended = hasEnded(d);
  return (
    <li class="bill-item discussion-card">
      <p class="meta">
        <span class="status-chip">{ended ? 'Closed' : 'Open'}</span> · {jurisdictionLabel(d)}
        {d.closes_at && !ended && <> · closes {formatDate(d.closes_at)}</>}
      </p>
      <h3 class="bill-title">
        <a href={discussionHref(d.id)}>{d.title}</a>
      </h3>
      <p class="small">{excerpt}</p>
      <p class="join">{ended ? 'See the results' : 'Add your voice'}</p>
    </li>
  );
}
