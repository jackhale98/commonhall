import { describe, expect, it } from 'vitest';
import { billJourney, type JourneyAction } from '../src/journey.ts';

/** The steps in short: "house Passed 345–45". */
const path = (type: string, status: Parameters<typeof billJourney>[1], lines: [string, string][]) =>
  billJourney(
    type,
    status,
    lines.map(([action_date, text]): JourneyAction => ({ action_date, text })),
  ).map(
    (s) =>
      `${s.place} ${s.label}${s.detail ? ` ${s.detail}` : ''}${s.state === 'done' ? '' : s.state === 'no' ? ' ✕' : ' …'}`,
  );

// Actions recorded from Congress.gov.
const HR6504: [string, string][] = [
  ['2025-12-09', 'Introduced in House'],
  ['2025-12-09', 'Introduced in House'],
  ['2025-12-09', 'Referred to the House Committee on Ways and Means.'],
  ['2025-12-30', 'Reported (Amended) by the Committee on Ways and Means. H. Rept. 119-418.'],
  ['2025-12-30', 'Reported (Amended) by the Committee on Ways and Means. H. Rept. 119-418.'],
  ['2026-01-12', 'DEBATE - The House proceeded with forty minutes of debate on H.R. 6504.'],
  [
    '2026-01-12',
    'Passed House: On motion to suspend the rules and pass the bill, as amended Agreed to by the Yeas and Nays: (2/3 required): 345 - 45 (Roll no. 15). (text: CR H642)',
  ],
  ['2026-12-11', 'Senate Committee on Finance discharged by Unanimous Consent.'],
  [
    '2026-12-11',
    'Passed/agreed to in Senate: Passed Senate with an amendment and an amendment to the Title by Unanimous Consent.',
  ],
  [
    '2026-12-21',
    'Resolving differences -- House actions: On motion that the House suspend the rules and agree to the Senate amendments Failed by the Yeas and Nays: (2/3 required): 182 - 150 (Roll no. 383).',
  ],
  [
    '2026-12-21',
    'On motion that the House suspend the rules and agree to the Senate amendments Failed by the Yeas and Nays: (2/3 required): 182 - 150 (Roll no. 383).',
  ],
];

describe('billJourney', () => {
  it('follows H.R. 6504 to the Senate and back, with what is still to come', () => {
    expect(path('hr', 'resolving_differences', HR6504)).toEqual([
      'house Introduced',
      'house Out of committee',
      'house Passed 345–45',
      'senate Passed with changes no objection',
      'house Rejected changes 182–150 ✕',
      'house Agree on one text …',
      'president Sign or veto …',
    ]);
  });

  it('shows a Senate bill the House changed, though its line doesn’t say so (S. 1071)', () => {
    expect(
      path('s', 'law', [
        ['2025-03-14', 'Introduced in Senate'],
        ['2025-08-01', 'Passed/agreed to in Senate: Passed Senate without amendment by Unanimous Consent.'],
        [
          '2025-12-10',
          'Passed/agreed to in House: On passage Passed by the Yeas and Nays: 312 - 112 (Roll no. 320). (text of amendment in the nature of a substitute: CR H1)',
        ],
        [
          '2025-12-17',
          'Resolving differences -- Senate actions: Senate agreed to the House amendment to S. 1071 by Yea-Nay Vote. 77 - 20. Record Vote Number: 648.',
        ],
        ['2025-12-18', 'Presented to President.'],
        ['2025-12-18', 'Signed by President.'],
        ['2025-12-18', 'Became Public Law No: 119-60.'],
      ]),
    ).toEqual([
      'senate Introduced',
      'senate Passed no objection',
      'house Passed with changes 312–112',
      'senate Agreed to changes 77–20',
      'president Law 119-60',
    ]);
  });

  it('says a signed bill was signed, until its law number arrives', () => {
    expect(
      path('hr', 'law', [
        ['2025-03-31', 'Introduced in House'],
        ['2026-12-01', 'Passed/agreed to in House: On passage Passed by voice vote.'],
        ['2026-12-10', 'Passed/agreed to in Senate: Passed Senate without amendment by Unanimous Consent.'],
        ['2026-12-20', 'Presented to President.'],
        ['2026-12-30', 'Signed by President.'],
      ]).at(-1),
    ).toBe('president Signed');
  });

  it('shows a veto and the vote to override it', () => {
    expect(
      path('hr', 'vetoed', [
        ['2025-01-16', 'Introduced in House'],
        [
          '2025-07-14',
          'Passed/agreed to in House: On motion to suspend the rules and pass the bill Agreed to by voice vote.',
        ],
        ['2025-12-11', 'Passed/agreed to in Senate: Passed Senate without amendment by Unanimous Consent.'],
        ['2025-12-18', 'Presented to President.'],
        ['2025-12-29', 'Vetoed by President.'],
        [
          '2026-01-08',
          'Failed of passage in House over veto On passage, the objections of the President to the contrary notwithstanding Failed by the Yeas and Nays: (2/3 required): 236 - 188 (Roll no. 10).',
        ],
      ]),
    ).toEqual([
      'house Introduced',
      'house Passed voice vote',
      'senate Passed no objection',
      'president Vetoed ✕',
      'house Override failed 236–188 ✕',
    ]);
  });

  it('says what comes next, and stops short of the President for a concurrent resolution', () => {
    const passed: [string, string][] = [
      ['2026-01-03', 'Submitted in House'],
      ['2026-01-04', 'Passed/agreed to in House: On agreeing to the resolution Agreed to without objection.'],
    ];
    expect(path('hconres', 'passed_house', passed)).toEqual([
      'house Introduced',
      'house Passed no objection',
      'senate Vote …',
    ]);
    expect(path('hjres', 'passed_house', passed).slice(2)).toEqual(['senate Vote …', 'president Sign or veto …']);
  });

  it('is empty for a bill still in committee, which a plain line shows', () => {
    expect(path('hr', 'in_committee', HR6504.slice(0, 3))).toEqual([]);
    expect(path('hres', 'agreed', HR6504)).toEqual([]);
  });
});
