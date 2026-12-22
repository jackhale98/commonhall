import { formatDate } from '../lib/format';
import { voteSegments } from '../lib/charts';
import { voteHref } from '../lib/paths';
import { thresholdNote } from '../lib/votes';
import StackedBar from './viz/StackedBar';

export interface VoteListItemData {
  id: string;
  chamber: 'house' | 'senate';
  roll_number: number;
  date: string | null;
  question: string | null;
  result: string | null;
  yea_total: number;
  nay_total: number;
  present_total?: number;
  not_voting_total?: number;
  majority_requirement?: string | null;
  /** A member's position, when listing one member's votes. */
  position?: 'yea' | 'nay' | 'present' | 'not_voting';
  /** What the vote was on (lib/votes.ts); left out where it is obvious (a bill's own page). */
  bill?: string | null;
  subject?: string | null;
}

const POSITION: Record<string, string> = { yea: 'Yea', nay: 'Nay', present: 'Present', not_voting: 'Did not vote' };

/** "Failed, 182–150, two-thirds needed" */
const tally = (v: VoteListItemData) =>
  [v.result ?? '—', `${v.yea_total}–${v.nay_total}`, thresholdNote(v.majority_requirement)].filter(Boolean).join(', ');

export default function VoteList({ votes }: { votes: VoteListItemData[] }) {
  return (
    <ul class="list vote-list">
      {votes.map((v) => (
        <li>
          <p class="meta">
            {v.chamber === 'house' ? 'House' : 'Senate'} roll call {v.roll_number} · {formatDate(v.date)}
          </p>
          {v.bill || v.subject ? (
            <>
              {/* What it was on first ("Keith Sonderling to be Secretary of Labor"), then the formal question. */}
              <p style={{ margin: 0 }}>
                {v.position && (
                  <>
                    <strong class={`position-${v.position}`}>{POSITION[v.position]}</strong> ·{' '}
                  </>
                )}
                <a href={voteHref(v.id)}>{[v.bill, v.subject].filter(Boolean).join(': ')}</a>
              </p>
              <p class="vote-about">
                {v.question ?? 'Roll-call vote'} <span class="muted">({tally(v)})</span>
              </p>
            </>
          ) : (
            <p style={{ margin: 0 }}>
              {v.position && (
                <>
                  <strong class={`position-${v.position}`}>{POSITION[v.position]}</strong> ·{' '}
                </>
              )}
              <a href={voteHref(v.id)}>{v.question ?? 'Roll-call vote'}</a> <span class="muted">({tally(v)})</span>
            </p>
          )}
          <StackedBar size="sm" segments={voteSegments(v)} label={`${v.yea_total} yea, ${v.nay_total} nay`} />
        </li>
      ))}
    </ul>
  );
}
