import { hasEnded, isAcceptingInput } from '../lib/discussions';
import { href } from '../lib/paths';
import type { Discussion } from '../lib/types';
import DiscussionCardView from './DiscussionCardView';
import { useLiveDiscussions } from './LiveDiscussions';

/** The home page's discussions: what is open now, or one short row when nothing is. */
export default function HomeDiscussions({ initial }: { initial: Discussion[] }) {
  const all = useLiveDiscussions(initial);
  const open = all.filter((d) => isAcceptingInput(d));
  return (
    <section class={`discuss-band${open.length === 0 ? ' is-quiet' : ''}`} aria-labelledby="disc-h">
      <div class="discuss-intro">
        <h2 id="disc-h">Have your say</h2>
        <p>
          {open.length > 0
            ? 'Vote on short statements, add your own, and see where people agree.'
            : 'No discussion is open right now. You can ask for one on any bill, executive order, court decision or council item.'}
        </p>
        <a class={`button${open.length > 0 ? ' primary' : ''}`} href={href('discussions/')}>
          {open.length > 0 ? 'All discussions' : all.some((d) => hasEnded(d)) ? 'Past discussions' : 'How it works'}
        </a>
      </div>
      {open.length > 0 && (
        <ul class="list discuss-list">
          {open.slice(0, 3).map((d) => (
            <DiscussionCardView key={d.id} discussion={d} />
          ))}
        </ul>
      )}
    </section>
  );
}
