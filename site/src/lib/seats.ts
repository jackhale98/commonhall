/** Seat charts: where each seat goes in the half ring, and compact paths to draw them. */

export interface Seat {
  x: number;
  y: number;
  angle: number;
}

/** Seat positions for a parliament chart: concentric half-rings, seats spread by angle. */
export function seatLayout(total: number): { seats: Seat[]; radius: number } {
  if (total <= 0) return { seats: [], radius: 0 };
  const rows = Math.max(2, Math.round(Math.sqrt(total / 3.5)));
  const inner = 0.42;
  const radii = Array.from({ length: rows }, (_, i) => inner + ((1 - inner) * i) / (rows - 1));
  const sum = radii.reduce((a, b) => a + b, 0);
  const counts = radii.map((r) => Math.max(1, Math.round((total * r) / sum)));
  counts[rows - 1]! += total - counts.reduce((a, b) => a + b, 0);
  const seats: Seat[] = [];
  radii.forEach((r, i) => {
    const n = counts[i]!;
    for (let j = 0; j < n; j++) {
      const angle = n === 1 ? Math.PI / 2 : Math.PI - (Math.PI * j) / (n - 1);
      seats.push({ x: Math.cos(angle) * r, y: -Math.sin(angle) * r, angle });
    }
  });
  seats.sort((a, b) => b.angle - a.angle);
  return { seats, radius: Math.min(0.42 * ((1 - inner) / (rows - 1)), 0.05) };
}

/**
 * Seats as one path of dots: each is a zero-length line that a round line cap turns into a
 * circle. 435 seats take about 5 KB this way, against 25 KB as circles.
 */
export function dots(seats: Seat[]): string {
  return seats.map((s) => `M${Math.round(s.x * 1000)} ${Math.round(s.y * 1000)}h.01`).join('');
}

export interface VoteTotals {
  yea_total: number;
  nay_total: number;
  present_total?: number;
  not_voting_total?: number;
}

/** A vote's seats: yea from the left, nay from the right, and those who did neither between. */
export function voteSeats(v: VoteTotals): Record<'yea' | 'present' | 'absent' | 'nay', Seat[]> & { radius: number } {
  const present = v.present_total ?? 0;
  const absent = v.not_voting_total ?? 0;
  const { seats, radius } = seatLayout(v.yea_total + present + absent + v.nay_total);
  const at = [0, v.yea_total, v.yea_total + present, v.yea_total + present + absent, seats.length];
  const part = (i: number) => seats.slice(at[i], at[i + 1]);
  return { yea: part(0), present: part(1), absent: part(2), nay: part(3), radius };
}
