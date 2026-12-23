import { seatLayout } from '../../lib/seats';

export interface SeatGroup {
  label: string;
  seats: number;
  tone: string;
}

interface Props {
  groups: SeatGroup[];
  title: string;
}

/** Parliament-style chart of a chamber's seats by party (left to right in the order given). */
export default function Hemicycle({ groups, title }: Props) {
  const total = groups.reduce((n, g) => n + g.seats, 0);
  const { seats, radius } = seatLayout(total);
  const tones: string[] = [];
  for (const g of groups) for (let i = 0; i < g.seats; i++) tones.push(g.tone);
  const summary = `${title}: ${groups.map((g) => `${g.label} ${g.seats}`).join(', ')}`;
  return (
    <figure class="hemicycle">
      <svg viewBox="-1.06 -1.06 2.12 1.12" role="img" aria-label={summary}>
        {seats.map((s, i) => (
          <circle cx={s.x.toFixed(4)} cy={s.y.toFixed(4)} r={radius.toFixed(4)} class={tones[i]} />
        ))}
        <text x="0" y="-0.06" text-anchor="middle" class="hemicycle-total">
          {total}
        </text>
      </svg>
      <figcaption>
        <strong>{title}</strong>
        <ul class="legend">
          {groups
            .filter((g) => g.seats > 0)
            .map((g) => (
              <li>
                <span class={`swatch ${g.tone}`} />
                {g.label} <strong>{g.seats}</strong>
              </li>
            ))}
        </ul>
      </figcaption>
    </figure>
  );
}
