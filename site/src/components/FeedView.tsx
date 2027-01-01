import { useEffect, useRef, useState } from 'preact/hooks';
import { parseBillId } from '@civic/congress-client/ids';
import { hasStoredSession } from '../lib/auth';
import { lastSeen, loadFeed, markSeen, newEntries, type Seen, type Show } from '../lib/feed';
import { formatDate } from '../lib/format';
import {
  billHref,
  discussionHref,
  executiveOrderHref,
  href,
  localMatterHref,
  localOfficialHref,
  memberHref,
  capitalProjectHref,
  scotusCaseHref,
  stateBillFallbackHref,
  stateLegislatorHref,
  voteHref,
} from '../lib/paths';
import { inList, select } from '../lib/rest';
import { LEVELS, type Level } from '../lib/feed-filters';
import { addPage, feedDate, type FeedEntry } from '../lib/feed-page';
import { latestOnly } from '../lib/latest';
import { shortQuestion, voteSubject } from '../lib/vote-subject';
import FollowPitch from './FollowPitch';
import Loader from './Loader';
import MemberPhoto from './MemberPhoto';

interface Person {
  name: string;
  photo_url: string | null;
  bioguideId?: string;
}

export interface FeedItem extends FeedEntry {
  target_type:
    | 'bill'
    | 'member'
    | 'state_bill'
    | 'state_legislator'
    | 'local_matter'
    | 'local_official'
    | 'discussion'
    | 'executive_order'
    | 'scotus_case'
    | 'capital_project';
  kind: 'action' | 'vote' | 'cosponsor' | 'new_bill' | 'new_item' | 'discussion_opened';
}

const KIND_LABELS: Record<FeedItem['kind'], string> = {
  action: 'Action',
  vote: 'Vote',
  cosponsor: 'Cosponsor',
  new_bill: 'New bill',
  new_item: 'New item',
  discussion_opened: 'Discussion',
};

const PAGE = 30;

/** What the entry is about, for the card's kicker. */
const TARGET_LABELS: Partial<Record<FeedItem['target_type'], string>> = {
  bill: 'Bill',
  state_bill: 'State bill',
  local_matter: 'Council item',
  executive_order: 'Executive order',
  scotus_case: 'Supreme Court',
  capital_project: 'Capital project',
  discussion: 'Discussion',
};

const POSITION: Record<string, string> = {
  yea: 'Voted yes',
  nay: 'Voted no',
  present: 'Voted present',
  not_voting: 'Did not vote',
};

/** A vote's question without the "Name voted no:" lead the summary carries. */
const question = (item: FeedItem) =>
  shortQuestion(
    typeof item.payload.question === 'string' && item.payload.question
      ? item.payload.question
      : item.summary.replace(/^.*? voted [a-z ]+?: /, ''),
  );

export function targetLink(item: Pick<FeedItem, 'target_type' | 'target_id' | 'payload'>): string | null {
  if (typeof item.payload.discussion_id === 'string') return discussionHref(item.payload.discussion_id);
  // A vote opens the roll call, not the legislator or bill it came through.
  if (typeof item.payload.vote_id === 'string') return voteHref(item.payload.vote_id);
  if (item.target_type === 'bill') {
    const ref = parseBillId(item.target_id);
    return ref ? billHref(ref.congress, ref.type, ref.number) : null;
  }
  if (item.target_type === 'member') return memberHref(item.target_id);
  if (item.target_type === 'state_bill') return stateBillFallbackHref(item.target_id);
  if (item.target_type === 'state_legislator') return stateLegislatorHref(item.target_id);
  if (item.target_type === 'local_matter') return localMatterHref(item.target_id);
  if (item.target_type === 'local_official') return localOfficialHref(item.target_id);
  if (item.target_type === 'discussion') return discussionHref(item.target_id);
  if (item.target_type === 'executive_order') return executiveOrderHref(item.target_id);
  if (item.target_type === 'scotus_case') return scotusCaseHref(item.target_id);
  if (item.target_type === 'capital_project') return capitalProjectHref(item.target_id);
  return null;
}

interface Props {
  /** Compact list for the home page. */
  compact?: boolean;
}

export default function FeedView({ compact = false }: Props) {
  const [state, setState] = useState<'loading' | 'signed-out' | 'ready' | 'error'>('loading');
  const [items, setItems] = useState<FeedItem[]>([]);
  // People named in the feed (members of Congress, state legislators, councilors), keyed by their id.
  const [people, setPeople] = useState<Map<string, Person>>(new Map());
  const [filter, setFilter] = useState<Show>('');
  // Within Legislators: members of Congress, state legislators or city councilors.
  const [level, setLevel] = useState<Level>('');
  const [more, setMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState<'' | 'busy' | 'failed'>('');
  // Rows read so far, which differs from the rows shown once a repeat is dropped.
  const offset = useRef(0);
  const requests = useRef(latestOnly()).current;
  const [follows, setFollows] = useState<number | null>(null);

  // What was there at the last visit: the "New" markers stay until the page is left.
  const seen = useRef<Seen | null>(null);

  async function load(from: number) {
    const page = await loadFeed({ show: filter, level, offset: from, limit: compact ? 6 : PAGE });
    if (!page) return null;
    const rows = page.items as FeedItem[];
    // Names and photos for the people the entries mention: one small query per kind.
    const want = (type: string) => [
      ...new Set(
        rows
          .flatMap((r) => [r.member_type === type ? r.member_id : null, r.target_type === type ? r.target_id : null])
          .filter((id): id is string => !!id && !people.has(id)),
      ),
    ];
    const named = async (type: string, table: string, key: 'id' | 'bioguide_id'): Promise<[string, Person][]> => {
      const ids = want(type);
      if (!ids.length) return [];
      const rows = await select<{ id: string; bioguide_id: string; name: string; photo_url: string | null }>(table, {
        select: `${key},name,photo_url`,
        [key]: inList(ids),
      });
      return rows.map((p) => [
        p[key],
        { name: p.name, photo_url: p.photo_url, ...(key === 'bioguide_id' && { bioguideId: p.bioguide_id }) },
      ]);
    };
    // The entries read without names, so a failure here leaves the feed standing.
    const found = (
      await Promise.all([
        named('member', 'members', 'bioguide_id'),
        named('state_legislator', 'state_legislators', 'id'),
        named('local_official', 'local_officials', 'id'),
      ]).catch(() => [])
    ).flat();
    if (found.length) setPeople((prev) => new Map([...prev, ...found]));
    return { ...page, rows };
  }

  useEffect(() => {
    if (!hasStoredSession()) {
      setState('signed-out');
      return;
    }
    const isLatest = requests.next();
    setLoadingMore('');
    (async () => {
      const page = await load(0);
      if (!isLatest()) return;
      if (!page) return setState('signed-out');
      seen.current ??= lastSeen();
      offset.current = page.rows.length;
      setItems(page.rows);
      setMore(!compact && page.more);
      setFollows(page.follows);
      setState('ready');
      if (!compact && filter === '') markSeen(page.rows);
    })().catch(() => isLatest() && setState('error'));
  }, [filter, level]);

  async function loadMore() {
    if (loadingMore === 'busy') return;
    const isLatest = requests.next();
    setLoadingMore('busy');
    try {
      const page = await load(offset.current);
      // Another filter was chosen meanwhile: these rows aren't for it.
      if (!isLatest()) return;
      if (!page) return setState('signed-out');
      offset.current += page.rows.length;
      setItems((prev) => addPage(prev, page.rows));
      setMore(page.more);
      setLoadingMore('');
    } catch {
      if (isLatest()) setLoadingMore('failed');
    }
  }

  if (state === 'loading') return compact ? null : <Loader label="Loading your feed" />;
  if (state === 'signed-out') {
    return compact ? null : <FollowPitch returnTo={href('feed/')} />;
  }
  if (state === 'error') return <p class="notice error">Couldn’t load your feed. Please try again.</p>;

  const fresh = new Set(newEntries(items, seen.current).map((i) => i.key));
  const unread = fresh.size;

  return (
    <section aria-labelledby="feed-h" class={compact ? 'home-feed' : undefined}>
      {compact ? (
        <h2 id="feed-h">Your feed {unread > 0 && <span class="badge">{unread} new</span>}</h2>
      ) : (
        <div class="type-chips feed-filters" role="group" aria-label="Show">
          {(
            [
              ['', 'Everything'],
              ['member', 'Legislators'],
              ['bill', 'Bills'],
              ['state', 'State bills'],
              ['local', 'Local matters'],
            ] as const
          ).map(([value, label]) => (
            <button
              type="button"
              class="chip-button"
              aria-pressed={filter === value}
              onClick={() => {
                setFilter(value);
                setLevel('');
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {!compact && filter === 'member' && (
        <div class="type-chips feed-levels" role="group" aria-label="Level of government">
          {LEVELS.map(([value, label]) => (
            <button type="button" class="chip-button" aria-pressed={level === value} onClick={() => setLevel(value)}>
              {label}
            </button>
          ))}
        </div>
      )}

      {items.length === 0 ? (
        <p class="muted">
          {follows === 0 ? (
            <>
              You aren’t following anything yet. Use the Follow button on any <a href={href('bills/')}>bill</a> or{' '}
              <a href={href('members/')}>member</a>.
            </>
          ) : (
            'Nothing yet. Updates appear here within about an hour of an action or vote.'
          )}
        </p>
      ) : (
        <ol class="feed-cards">
          {items.map((item) => {
            const link = targetLink(item);
            const personId =
              item.member_id ??
              (['member', 'state_legislator', 'local_official'].includes(item.target_type) ? item.target_id : null);
            const person = personId ? people.get(personId) : undefined;
            const position = typeof item.payload.position === 'string' ? item.payload.position : null;
            const isVote = item.kind === 'vote' && position !== null;
            const chamber =
              item.payload.chamber === 'house' ? 'House' : item.payload.chamber === 'senate' ? 'Senate' : null;
            const result = typeof item.payload.result === 'string' ? item.payload.result : null;
            // What the vote was about (the bill, the nominee), so the question isn't all there is.
            const subject = isVote ? voteSubject(item.payload) : null;
            const voteBill =
              typeof item.payload.vote_id === 'string' &&
              typeof item.payload.bill_id === 'string' &&
              item.target_type !== 'bill'
                ? parseBillId(item.payload.bill_id)
                : null;
            return (
              <li class={`feed-card${fresh.has(item.key) ? ' unread' : ''}`}>
                <div class="feed-avatar">
                  {person ? (
                    <MemberPhoto name={person.name} url={person.photo_url} bioguideId={person.bioguideId} size={44} />
                  ) : (
                    <span class={`feed-kind-badge kind-${item.kind}`} aria-hidden="true">
                      {KIND_LABELS[item.kind].charAt(0)}
                    </span>
                  )}
                </div>
                <div class="feed-body">
                  <p class="feed-kicker">
                    <span class={`feed-kind kind-${item.kind}`}>{KIND_LABELS[item.kind]}</span>
                    {!isVote && item.kind !== 'discussion_opened' && TARGET_LABELS[item.target_type] && (
                      <span>{TARGET_LABELS[item.target_type]}</span>
                    )}
                    {chamber && <span>{chamber}</span>}
                    <time datetime={item.occurred_at}>{formatDate(feedDate(item))}</time>
                    {fresh.has(item.key) && <span class="badge">New</span>}
                  </p>
                  {isVote ? (
                    <>
                      <p class="feed-who">
                        <strong>{person?.name ?? item.summary.split(' voted ')[0]}</strong>
                        <span class={`feed-position position-chip-${position}`}>{POSITION[position!] ?? position}</span>
                      </p>
                      <p class="feed-title">
                        {link ? (
                          <a class="stretched" href={link}>
                            {subject ?? question(item)}
                          </a>
                        ) : (
                          (subject ?? question(item))
                        )}
                      </p>
                      {(subject || result) && (
                        <p class="feed-meta">{[subject && question(item), result].filter(Boolean).join(' · ')}</p>
                      )}
                    </>
                  ) : (
                    <>
                      <p class="feed-title">
                        {link ? (
                          <a class="stretched" href={link}>
                            {item.summary}
                          </a>
                        ) : (
                          item.summary
                        )}
                      </p>
                      {(item.reason === 'legislator' || item.kind === 'cosponsor') && person && (
                        <p class="feed-meta">
                          {item.kind === 'cosponsor' ? `Cosponsor: ${person.name}` : `Via ${person.name}`}
                        </p>
                      )}
                    </>
                  )}
                  {voteBill && (
                    <p class="feed-sub">
                      <a href={billHref(voteBill.congress, voteBill.type, voteBill.number)}>See the bill</a>
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {compact && items.length > 0 && (
        <p>
          <a href={href('feed/')}>See your full feed</a>
        </p>
      )}
      {more && (
        <p>
          <button type="button" onClick={loadMore} disabled={loadingMore === 'busy'}>
            {loadingMore === 'busy' ? 'Loading…' : loadingMore === 'failed' ? 'Try again' : 'Load more'}
          </button>
          {loadingMore === 'failed' && (
            <span class="small muted" role="alert">
              {' '}
              Couldn’t load more.
            </span>
          )}
        </p>
      )}
    </section>
  );
}
