import { describe, expect, it } from 'vitest';
import { dots, seatLayout, voteSeats } from './seats';

describe('seatLayout', () => {
  it('places every seat, for chambers of any size', () => {
    for (const n of [1, 9, 100, 151, 435]) expect(seatLayout(n).seats).toHaveLength(n);
    expect(seatLayout(0).seats).toHaveLength(0);
  });

  it('keeps neighbours in a row apart', () => {
    const { seats, radius } = seatLayout(435);
    for (let i = 0; i < seats.length; i++)
      for (let j = i + 1; j < seats.length; j++)
        expect(Math.hypot(seats[i]!.x - seats[j]!.x, seats[i]!.y - seats[j]!.y)).toBeGreaterThan(radius * 2);
  });
});

describe('voteSeats', () => {
  it('gives each member one seat, yea left and nay right', () => {
    const s = voteSeats({ yea_total: 182, nay_total: 150, present_total: 1, not_voting_total: 99 });
    expect([s.yea.length, s.present.length, s.absent.length, s.nay.length]).toEqual([182, 1, 99, 150]);
    expect(s.yea[0]!.x).toBeLessThan(0);
    expect(s.nay.at(-1)!.x).toBeGreaterThan(0);
  });

  it('draws one dot per seat', () => {
    const { yea } = voteSeats({ yea_total: 51, nay_total: 49 });
    expect(dots(yea).match(/M/g)).toHaveLength(51);
  });
});
