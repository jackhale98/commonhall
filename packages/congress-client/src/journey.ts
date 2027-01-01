/**
 * A bill's path between the House, the Senate and the President, from its actions: only
 * the steps that changed where it stood, so a law with 60 actions has about seven.
 * Pure, like deriveStatus, and used for the tracker on bill pages.
 */
import type { BillStatus } from './status.ts';

export type Place = 'house' | 'senate' | 'president';

export interface JourneyStep {
  place: Place;
  label: string;
  /** The vote, as "345–45", "voice vote" or "no objection". */
  detail?: string;
  /** Null for a step that hasn't happened. */
  date: string | null;
  /** 'no': a vote that failed. 'next': still to come. */
  state: 'done' | 'no' | 'next';
}

export interface JourneyAction {
  action_date: string | null;
  text: string | null;
}

const vote = (text: string): string | undefined => {
  const counted =
    /(?:yeas and nays|recorded vote|yea-nay vote)[:.]?\s*(?:pursuant[^:]*:)?\s*(?:\(2\/3 required\):\s*)?(\d+)\s*-\s*(\d+)/i.exec(
      text,
    );
  if (counted) return `${counted[1]}–${counted[2]}`;
  if (/voice vote/i.test(text)) return 'voice vote';
  if (/unanimous consent|without objection/i.test(text)) return 'no objection';
  return undefined;
};

const other = (c: 'house' | 'senate') => (c === 'house' ? 'senate' : 'house');
const chamber = (s: string) => s.toLowerCase() as 'house' | 'senate';
const CHANGED = /\bwith (an )?amendments?\b|, as amended\b/i;

/** The step one action makes, if it is one that counts. */
function stepOf(text: string, origin: 'house' | 'senate', passed: Set<Place>): Omit<JourneyStep, 'date'> | null {
  let m: RegExpExecArray | null;
  if ((m = /^(?:introduced|submitted) in (?:the )?(house|senate)\b/i.exec(text)))
    return { place: chamber(m[1]!), label: 'Introduced', state: 'done' };
  if (/^reported (by|\(amended\) by) |^the house committee on .* reported an original measure/i.test(text))
    return { place: 'house', label: 'Out of committee', state: 'done' };
  if (/^committee on .*\breported by senator\b|^committee on .*\boriginal measure reported to senate/i.test(text))
    return { place: 'senate', label: 'Out of committee', state: 'done' };
  if ((m = /^passed (house|senate) over veto/i.exec(text)))
    return { place: chamber(m[1]!), label: 'Overrode the veto', detail: vote(text), state: 'done' };
  if ((m = /^failed of passage in (house|senate) over veto/i.exec(text)))
    return { place: chamber(m[1]!), label: 'Override failed', detail: vote(text), state: 'no' };
  if ((m = /^(?:passed\/agreed to in|passed) (house|senate):/i.exec(text))) {
    const place = chamber(m[1]!);
    const changes = place !== origin && CHANGED.test(text);
    return { place, label: changes ? 'Passed with changes' : 'Passed', detail: vote(text), state: 'done' };
  }
  if ((m = /^failed of passage\/not agreed to in (house|senate)/i.exec(text)))
    return { place: chamber(m[1]!), label: 'Voted down', detail: vote(text), state: 'no' };
  if ((m = /^conference report agreed to in (house|senate)/i.exec(text)))
    return { place: chamber(m[1]!), label: 'Agreed to final text', detail: vote(text), state: 'done' };
  if ((m = /^resolving differences -- (house|senate) actions: (.*)/i.exec(text)) && passed.size === 2) {
    const place = chamber(m[1]!);
    const rest = m[2]!;
    if (/\binstruct\b/i.test(rest)) return null;
    if (/\bfailed by\b|\brejected\b|\bnot agreed to\b/i.test(rest))
      return { place, label: 'Rejected changes', detail: vote(rest), state: 'no' };
    if (/\bdisagree\b/i.test(rest)) return { place, label: 'Asked to negotiate', detail: vote(rest), state: 'done' };
    if (/\b(agreed|agree|concurred|concur|recede)\b/i.test(rest))
      return {
        place,
        label: CHANGED.test(rest) ? 'Changed it again' : 'Agreed to changes',
        detail: vote(rest),
        state: 'done',
      };
    return null;
  }
  if (/^presented to president/i.test(text)) return { place: 'president', label: 'Sent', state: 'done' };
  if (/^signed by president/i.test(text)) return { place: 'president', label: 'Signed', state: 'done' };
  if (/^(pocket )?vetoed by president/i.test(text)) return { place: 'president', label: 'Vetoed', state: 'no' };
  if ((m = /^became (?:public|private) law no: (\S+?)\.?$/i.exec(text)))
    return { place: 'president', label: `Law ${m[1]}`, state: 'done' };
  if (/^became law without/i.test(text)) return { place: 'president', label: 'Law, unsigned', state: 'done' };
  return null;
}

/** What is still to come, from the status: never more than the next chamber and the President. */
function ahead(billType: string, status: BillStatus, last: JourneyStep): JourneyStep[] {
  const next = (place: Place, label: string): JourneyStep => ({ place, label, date: null, state: 'next' });
  const sign = billType.endsWith('conres') ? [] : [next('president', 'Sign or veto')];
  const here = last.place === 'president' ? 'house' : last.place;
  switch (status) {
    case 'passed_house':
      return [next('senate', 'Vote'), ...sign];
    case 'passed_senate':
      return [next('house', 'Vote'), ...sign];
    case 'resolving_differences':
      // A chamber that said no can vote again; otherwise it is the other's turn.
      return [next(last.state === 'no' ? here : other(here), 'Agree on one text'), ...sign];
    case 'passed_both':
    case 'to_president':
      return sign;
    default:
      return [];
  }
}

/** Empty for a bill that hasn't passed a chamber (or a one-chamber resolution): a line shows those. */
export function billJourney(billType: string, status: BillStatus, actions: JourneyAction[]): JourneyStep[] {
  const type = billType.toLowerCase();
  if (type === 'hres' || type === 'sres' || status === 'introduced' || status === 'in_committee') return [];
  const origin = type.startsWith('h') ? 'house' : 'senate';
  const steps: JourneyStep[] = [];
  const passed = new Set<Place>();
  const sorted = [...actions].sort((a, b) => (a.action_date ?? '').localeCompare(b.action_date ?? ''));
  for (const action of sorted) {
    const step = stepOf((action.text ?? '').trim(), origin, passed);
    if (!step) continue;
    // Congress.gov lists many actions twice, and a committee can report more than once.
    if (steps.some((s) => s.place === step.place && s.label === step.label && !isRepeatable(step))) continue;
    if (step.label.startsWith('Passed')) passed.add(step.place);
    steps.push({ ...step, date: action.action_date });
  }
  // "Sent" says nothing once the President has decided.
  const sent = steps.findIndex((s) => s.label === 'Sent');
  if (sent >= 0 && steps.slice(sent + 1).some((s) => s.place === 'president')) steps.splice(sent, 1);
  // "Signed" stands until the law has its number.
  const signed = steps.findIndex((s) => s.label === 'Signed');
  if (signed >= 0 && steps.some((s) => s.label.startsWith('Law '))) steps.splice(signed, 1);
  const last = steps.at(-1);
  if (!last) return [];
  // The House's own line doesn't always say it changed a Senate bill; the answer to it does.
  const answered = steps.some((s) => s.place === origin && s.label === 'Agreed to changes');
  for (const s of steps) {
    if (s.label === 'Passed' && s.place === other(origin) && (answered || status === 'resolving_differences'))
      s.label = 'Passed with changes';
  }
  return [...steps, ...ahead(type, status, last)];
}

/** Steps that can truly happen twice: votes on the other chamber's changes. */
const isRepeatable = (s: { label: string }) => /^(Rejected|Changed it again)/.test(s.label);
