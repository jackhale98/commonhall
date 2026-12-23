import { dots, voteSeats, type Seat, type VoteTotals } from '../../lib/seats';

interface Props {
  vote: VoteTotals;
  /** What screen readers hear before the totals: "Senate roll call 12". */
  label: string;
  /** The visitor's own members, by position and place in that position's list: their seats turn amber. */
  yours?: { position: 'yea' | 'nay' | 'present' | 'not_voting'; index: number }[];
  /** An amber seat facing the chamber, as in the logo. */
  gallery?: boolean;
}

/**
 * A roll call as the chamber: a solid seat for each yea, an open one for each nay, a small
 * one for each member who didn't vote. Shape carries the meaning, so it reads without colour.
 */
export default function VoteSeats({ vote, label, yours = [], gallery = false }: Props) {
  const s = voteSeats(vote);
  const r = s.radius * 1000;
  const totals = [
    `${vote.yea_total} yea`,
    `${vote.nay_total} nay`,
    vote.present_total ? `${vote.present_total} present` : '',
    vote.not_voting_total ? `${vote.not_voting_total} not voting` : '',
  ].filter(Boolean);
  const mine = yours.flatMap(({ position, index }) => {
    const seat: Seat | undefined = s[position === 'not_voting' ? 'absent' : position][index];
    return seat ? [{ seat, position }] : [];
  });
  return (
    <svg class="vote-seats" viewBox="-1055 -1055 2110 1110" role="img" aria-label={`${label}: ${totals.join(', ')}`}>
      <path class="seat-yea" d={dots(s.yea)} stroke-width={2 * r} />
      <path class="seat-present" d={dots(s.present)} stroke-width={2 * r} />
      <path class="seat-absent" d={dots(s.absent)} stroke-width={r} />
      <path class="seat-yea" d={dots(s.nay)} stroke-width={2 * r} />
      <path class="seat-inside" d={dots(s.nay)} stroke-width={1.45 * r} />
      {mine.map(({ seat, position }) => (
        <>
          <circle
            class="seat-you"
            cx={seat.x * 1000}
            cy={seat.y * 1000}
            r={position === 'not_voting' ? r * 0.8 : r * 1.25}
          />
          {position === 'nay' && <circle class="seat-hole" cx={seat.x * 1000} cy={seat.y * 1000} r={r * 0.65} />}
        </>
      ))}
      {gallery && <circle class="seat-you" cx="0" cy="-8" r="42" />}
    </svg>
  );
}

/** What the seats mean. */
export function SeatKey({ vote, yours }: { vote: VoteTotals; yours?: string | false }) {
  return (
    <ul class="seat-key" aria-hidden="true">
      <li>
        <i class="yea" />
        Yea
      </li>
      <li>
        <i class="nay" />
        Nay
      </li>
      {(vote.present_total ?? 0) > 0 && (
        <li>
          <i class="present" />
          Present
        </li>
      )}
      {(vote.not_voting_total ?? 0) > 0 && (
        <li>
          <i class="absent" />
          Not voting
        </li>
      )}
      {yours && (
        <li>
          <i class="you" />
          {yours}
        </li>
      )}
    </ul>
  );
}
