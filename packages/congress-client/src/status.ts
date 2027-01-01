/**
 * Derive a bill's status from its actions. Pure and deterministic so the sync
 * jobs, the backfill and the site all agree.
 *
 * Congress.gov action `type` values: IntroReferral, Committee, Calendars, Floor,
 * ResolvingDifferences, President, BecameLaw, Veto, Discharge. The text is the
 * most reliable signal, so both are checked.
 */

export const BILL_STATUSES = [
  'introduced',
  'in_committee',
  'passed_house',
  'passed_senate',
  'resolving_differences',
  'passed_both',
  'agreed',
  'to_president',
  'vetoed',
  'law',
] as const;

export type BillStatus = (typeof BILL_STATUSES)[number];

export interface StatusAction {
  actionDate?: string | null;
  text?: string | null;
  type?: string | null;
  actionCode?: string | null;
}

export const STATUS_LABELS: Record<BillStatus, string> = {
  introduced: 'Introduced',
  in_committee: 'In committee',
  passed_house: 'Passed House',
  passed_senate: 'Passed Senate',
  resolving_differences: 'Passed in two versions',
  passed_both: 'Passed Congress',
  agreed: 'Agreed to',
  to_president: 'To President',
  vetoed: 'Vetoed',
  law: 'Became law',
};

const PASSED_HOUSE = [
  /^passed\/agreed to in house/i,
  /^passed house\b/i,
  /^on passage passed\b/i,
  /^resolution agreed to in house/i,
];
const PASSED_SENATE = [/^passed\/agreed to in senate/i, /^passed senate\b/i, /^resolution agreed to in senate/i];
/** Congress.gov's prefix on its own copy of a chamber's action. */
const RESOLVING_PREFIX = /^resolving differences -- (house|senate) actions: /i;
// One chamber taking the other's changes, e.g. "On motion that the House suspend the
// rules and agree to the Senate amendment Agreed to by voice vote" or "Senate agreed to
// the House amendment to S. 1071". A motion to disagree, or one that failed, is not this.
const TOOK_CHANGES = [
  /^(house|senate) (agreed|concurred)\b.*\bamendments?\b/i,
  /^on motion that the (house|senate)\b.*?\b(agree|concur|recede)\b.*\bamendments?\b.*\bagreed to (by|without)\b/i,
];
const CONFERENCE_AGREED = /^conference report agreed to in (house|senate)/i;
/** The second chamber passed the bill with changes, so the two have not passed the same text. */
const WITH_CHANGES = /\bwith (an )?amendments?\b|, as amended\b/i;
// The House's passage line doesn't always say "as amended"; what the Senate then does with
// the bill shows it. Anchored, because a rule for debate can name other bills' amendments.
const SENT_BACK = [
  /^message on (house|senate) action received\b.*\b(house|senate) amendments?\b/i,
  /\bmessage from the (house|senate) considered\b/i,
  /\b(house|senate) message to accompany\b/i,
];
const REFERRED = [/^referred to\b/i, /\breferred to the (house )?(committee|subcommittee)/i];
const PRESENTED = [/^presented to president/i];
// A bill is law once it is signed. Its number ("Became Public Law No: …") follows a day or more later.
const LAW = [/^signed by president/i, /^became (public|private) law/i, /^became law without signature/i];
const VETO = [/^vetoed by president/i, /^pocket vetoed by president/i];
const OVERRIDE = [/passed (house|senate) over veto/i, /over the president'?s veto/i];

const any = (patterns: RegExp[], text: string) => patterns.some((p) => p.test(text));

export function deriveStatus(billType: string, actions: StatusAction[]): BillStatus {
  const type = billType.toLowerCase();
  const simpleResolution = type === 'hres' || type === 'sres';

  let house = false;
  let senate = false;
  let referred = false;
  let presented = false;
  let vetoed = false;
  let law = false;
  let changed = false;
  let settled = false;
  const conference = new Set<string>();
  const secondPassed = type.startsWith('h') ? PASSED_SENATE : PASSED_HOUSE;

  // Order does not matter: each action only sets flags, and the precedence below
  // makes later facts win (a veto followed by an override ends in "law").
  for (const action of actions) {
    const text = (action.text ?? '').trim().replace(RESOLVING_PREFIX, '');
    const kind = (action.type ?? '').toLowerCase();
    if (!text) continue;

    if (kind === 'becamelaw' || any(LAW, text)) {
      law = true;
      continue;
    }
    if (kind === 'veto' || any(VETO, text)) {
      vetoed = true;
      continue;
    }
    if (any(OVERRIDE, text)) {
      // Override votes are followed by a "Became Public Law" action once both chambers succeed.
      continue;
    }
    if (any(PRESENTED, text)) {
      presented = true;
      continue;
    }
    const conferred = CONFERENCE_AGREED.exec(text);
    if (conferred) {
      conference.add(conferred[1]!.toLowerCase());
      house = senate = changed = true;
      continue;
    }
    if (any(TOOK_CHANGES, text) && !/\bdisagree\b/i.test(text)) {
      house = senate = changed = true;
      // "Agreed to the Senate amendment with an amendment" sends it back again.
      if (!WITH_CHANGES.test(text)) settled = true;
      continue;
    }
    if (any(SENT_BACK, text) || (any(secondPassed, text) && WITH_CHANGES.test(text))) changed = true;
    if (any(PASSED_HOUSE, text)) house = true;
    if (any(PASSED_SENATE, text)) senate = true;
    if (any(REFERRED, text) || kind === 'committee') referred = true;
  }

  if (law) return 'law';
  if (vetoed) return 'vetoed';
  if (presented) return 'to_president';
  if (simpleResolution && (house || senate)) return 'agreed';
  if (house && senate) return changed && !settled && conference.size < 2 ? 'resolving_differences' : 'passed_both';
  if (house) return 'passed_house';
  if (senate) return 'passed_senate';
  if (referred) return 'in_committee';
  return 'introduced';
}

/**
 * The chamber that has just voted down the other's changes, from a bill's latest action
 * ("On motion that the House ... agree to the Senate amendments Failed by the Yeas and
 * Nays"), or null. It can still vote again.
 */
export function rejectedChanges(latestAction: string | null | undefined): 'House' | 'Senate' | null {
  const text = (latestAction ?? '').trim().replace(RESOLVING_PREFIX, '');
  const m = /^on motion that the (house|senate)\b.*?\b(agree|concur)\b.*\bamendments?\b.*\bfailed by\b/i.exec(text);
  return m ? (m[1]!.toLowerCase() === 'house' ? 'House' : 'Senate') : null;
}

/**
 * Steps for the status tracker on bill pages. Simple resolutions stop at their own chamber.
 * A bill the second chamber changed gets one more: the two have to agree on one text.
 */
export function statusSteps(billType: string, status?: string): { key: string; label: string }[] {
  const type = billType.toLowerCase();
  if (type === 'hres' || type === 'sres') {
    return [
      { key: 'introduced', label: 'Introduced' },
      { key: 'in_committee', label: 'Committee' },
      { key: 'agreed', label: type === 'hres' ? 'Agreed to in House' : 'Agreed to in Senate' },
    ];
  }
  const first = type.startsWith('h') ? 'House' : 'Senate';
  const second = first === 'House' ? 'Senate' : 'House';
  const steps = [
    { key: 'introduced', label: 'Introduced' },
    { key: 'in_committee', label: 'Committee' },
    { key: `passed_${first.toLowerCase()}`, label: `Passed ${first}` },
    ...(status === 'resolving_differences'
      ? [
          { key: 'resolving_differences', label: `Passed ${second}, with changes` },
          { key: 'same_text', label: 'Both agree on one text' },
        ]
      : [{ key: 'passed_both', label: `Passed ${second}` }]),
  ];
  if (type === 'hconres' || type === 'sconres') return steps;
  return [...steps, { key: 'to_president', label: 'To President' }, { key: 'law', label: 'Law' }];
}

/**
 * Index of the furthest completed step for `status` within `statusSteps(type)`,
 * or -1. A Senate-originated bill that has only passed the House (rare) still
 * shows the first-chamber step as incomplete.
 */
export function statusStepIndex(billType: string, status: BillStatus): number {
  const steps = statusSteps(billType, status).map((s) => s.key);
  const rank: Record<BillStatus, string> = {
    introduced: 'introduced',
    in_committee: 'in_committee',
    passed_house: 'passed_house',
    passed_senate: 'passed_senate',
    resolving_differences: 'resolving_differences',
    passed_both: 'passed_both',
    agreed: 'agreed',
    to_president: 'to_president',
    vetoed: 'to_president',
    law: 'law',
  };
  const idx = steps.indexOf(rank[status]);
  if (idx >= 0) return idx;
  // Passed only the second chamber: count as committee stage done.
  if (status === 'passed_house' || status === 'passed_senate') return steps.indexOf('in_committee');
  return 0;
}
