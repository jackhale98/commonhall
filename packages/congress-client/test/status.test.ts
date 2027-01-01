import { describe, expect, it } from 'vitest';
import { deriveStatus, rejectedChanges, statusStepIndex, statusSteps, type StatusAction } from '../src/status.ts';
import { fixtureJson } from './helpers.ts';

const a = (text: string, type?: string): StatusAction => ({ text, type, actionDate: '2026-01-01' });

describe('deriveStatus', () => {
  it('recognises H.R. 1 (119th) as law from recorded actions', () => {
    const { actions } = fixtureJson<{ actions: StatusAction[] }>('congress/bill-hr1-actions.json');
    expect(deriveStatus('hr', actions)).toBe('law');
  });

  it('treats H.R. 1 minus its final actions as having passed both chambers', () => {
    const { actions } = fixtureJson<{ actions: StatusAction[] }>('congress/bill-hr1-actions.json');
    const beforePresident = actions.filter((x) => !/President|Public Law/.test(x.text ?? ''));
    expect(deriveStatus('hr', beforePresident)).toBe('passed_both');
  });

  it.each([
    [[], 'introduced'],
    [[a('Introduced in House', 'IntroReferral')], 'introduced'],
    [[a('Referred to the House Committee on Ways and Means.', 'IntroReferral')], 'in_committee'],
    [[a('Read twice and referred to the Committee on Finance.', 'IntroReferral')], 'in_committee'],
    [[a('Passed/agreed to in House: On passage Passed by the Yeas and Nays: 215 - 214.', 'Floor')], 'passed_house'],
    [
      [a('Failed of passage/not agreed to in House: On passage Failed by the Yeas and Nays: 200 - 230.', 'Floor')],
      'introduced',
    ],
    [
      [a('Passed/agreed to in Senate: Passed Senate without amendment by Unanimous Consent.', 'Floor')],
      'passed_senate',
    ],
    [
      [
        a('Passed/agreed to in Senate: Passed Senate without amendment by Unanimous Consent.', 'Floor'),
        a(
          'Passed/agreed to in House: On motion to suspend the rules and pass the bill Agreed to by voice vote.',
          'Floor',
        ),
      ],
      'passed_both',
    ],
    [[a('Presented to President.', 'President')], 'to_president'],
    [[a('Presented to President.'), a('Signed by President.', 'President')], 'law'],
    [[a('Presented to President.'), a('Vetoed by President.', 'Veto')], 'vetoed'],
    [[a('Vetoed by President.', 'Veto'), a('Became Public Law No: 119-99.', 'BecameLaw')], 'law'],
    [[a('Pocket Vetoed by President.')], 'vetoed'],
  ] as [StatusAction[], string][])('%#: %j → %s', (actions, expected) => {
    expect(deriveStatus('hr', actions)).toBe(expected);
  });

  it('marks simple resolutions as agreed once their chamber agrees', () => {
    expect(
      deriveStatus('hres', [a('Passed/agreed to in House: On agreeing to the resolution Agreed to by voice vote.')]),
    ).toBe('agreed');
    expect(
      deriveStatus('sres', [
        a(
          'Submitted in the Senate, considered, and agreed to without amendment and with a preamble by Unanimous Consent.',
        ),
        a('Passed/agreed to in Senate: Submitted in the Senate, considered, and agreed to.'),
      ]),
    ).toBe('agreed');
  });

  it('ignores a rejected motion to concur', () => {
    expect(
      deriveStatus('hr', [
        a('Passed/agreed to in House: On passage Passed by recorded vote: 220 - 210.'),
        a('On motion that the House agree to the Senate amendment Failed by recorded vote: 200 - 230.'),
      ]),
    ).toBe('passed_house');
  });

  // Lines recorded from Congress.gov.
  const PASSED_HOUSE = a(
    'Passed House: On motion to suspend the rules and pass the bill, as amended Agreed to by the Yeas and Nays: (2/3 required): 345 - 45 (Roll no. 15). (text: CR H642)',
  );
  const SENATE_CHANGED = a(
    'Passed/agreed to in Senate: Passed Senate with an amendment and an amendment to the Title by Unanimous Consent.',
  );
  const HOUSE_REJECTED = a(
    'Resolving differences -- House actions: On motion that the House suspend the rules and agree to the Senate amendments Failed by the Yeas and Nays: (2/3 required): 182 - 150 (Roll no. 383).',
  );

  it('does not call a bill passed by Congress when the chambers passed different texts (H.R. 6504)', () => {
    expect(deriveStatus('hr', [PASSED_HOUSE, SENATE_CHANGED])).toBe('resolving_differences');
    expect(deriveStatus('hr', [PASSED_HOUSE, SENATE_CHANGED, HOUSE_REJECTED])).toBe('resolving_differences');
  });

  it.each([
    'Resolving differences -- House actions: On motion that the House suspend the rules and agree to the Senate amendment Agreed to by voice vote. (text: CR H1)',
    'Resolving differences -- House actions: On motion that the House agree to the Senate amendment Agreed to by the Yeas and Nays: 216 - 214 (Roll no. 100).',
  ])('calls it passed once the first chamber takes the changes: %s', (text) => {
    expect(deriveStatus('hr', [PASSED_HOUSE, SENATE_CHANGED, HOUSE_REJECTED, a(text)])).toBe('passed_both');
  });

  it('keeps it open when the changes come back changed again, or go to a conference', () => {
    for (const text of [
      'Resolving differences -- House actions: House agreed to Senate amendment with amendment pursuant to H. Res. 1',
      'Resolving differences -- House actions: On motion that the House disagree to the Senate amendment, and request a conference Agreed to by voice vote.',
      'Conference report agreed to in House: On agreeing to the conference report Agreed to by recorded vote: 220 - 210.',
    ])
      expect(deriveStatus('hr', [PASSED_HOUSE, SENATE_CHANGED, a(text)])).toBe('resolving_differences');
    expect(
      deriveStatus('hr', [
        PASSED_HOUSE,
        SENATE_CHANGED,
        a('Conference report agreed to in House: Agreed to by recorded vote: 220 - 210.'),
        a('Conference report agreed to in Senate: Senate agreed to conference report by Yea-Nay Vote. 60 - 40.'),
      ]),
    ).toBe('passed_both');
  });

  it('sees a Senate bill the House changed without saying "as amended" (S. 1318, S. 1383)', () => {
    const senate = a('Passed/agreed to in Senate: Passed Senate without amendment by Unanimous Consent.');
    const house = a('Passed/agreed to in House: On passage Passed by the Yeas and Nays: 235 - 191 (Roll no. 142).');
    expect(deriveStatus('s', [senate, house])).toBe('passed_both');
    for (const text of [
      'Message on House action received in Senate and at desk: House amendment to Senate bill.',
      'Considered by Senate (Message from the House considered). (consideration: CR S1461)',
    ])
      expect(deriveStatus('s', [senate, house, a(text)])).toBe('resolving_differences');
    // A rule for debate can name other bills' amendments.
    const rule = a(
      'Rule provides for consideration of S. 1. The resolution provides for consideration of the Senate amendments to H.R. 7148.',
    );
    expect(deriveStatus('s', [senate, house, rule])).toBe('passed_both');
  });

  it('names the chamber whose latest vote rejected the changes', () => {
    expect(rejectedChanges(HOUSE_REJECTED.text)).toBe('House');
    expect(
      rejectedChanges('On motion that the House agree to the Senate amendment Agreed to by voice vote.'),
    ).toBeNull();
    expect(rejectedChanges(null)).toBeNull();
  });
});

describe('status steps', () => {
  it('orders steps by origin chamber', () => {
    expect(statusSteps('s').map((s) => s.label)).toEqual([
      'Introduced',
      'Committee',
      'Passed Senate',
      'Passed House',
      'To President',
      'Law',
    ]);
    expect(statusSteps('hres')).toHaveLength(3);
    expect(statusSteps('hconres')).toHaveLength(4);
  });

  it('maps statuses onto step indexes', () => {
    expect(statusStepIndex('hr', 'introduced')).toBe(0);
    expect(statusStepIndex('hr', 'passed_house')).toBe(2);
    expect(statusStepIndex('hr', 'passed_senate')).toBe(1);
    expect(statusStepIndex('hr', 'law')).toBe(5);
    expect(statusStepIndex('hr', 'vetoed')).toBe(4);
    expect(statusStepIndex('hres', 'agreed')).toBe(2);
    expect(statusStepIndex('hr', 'resolving_differences')).toBe(3);
    expect(statusSteps('hr', 'resolving_differences').map((s) => s.label)).toEqual([
      'Introduced',
      'Committee',
      'Passed House',
      'Passed Senate, with changes',
      'Both agree on one text',
      'To President',
      'Law',
    ]);
  });
});
