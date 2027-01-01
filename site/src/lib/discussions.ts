import { billLabel, parseBillId } from '@civic/congress-client/ids';
import type { SavedDistricts } from './auth';
import { CITIES, cityOf, districtName, idWithinCity } from './cities';
import { congressLabel, stateName } from './format';
import {
  billFallbackHref,
  billHref,
  capitalProjectHref,
  executiveOrderHref,
  localMatterHref,
  scotusCaseHref,
  stateBillFallbackHref,
  stateCourtCaseHref,
  stateOrderHref,
} from './paths';
import type { Discussion } from './types';

export const DISCUSSION_COLUMNS =
  'id,title,prompt,jurisdiction,district,target_type,target_id,status,residency_required,opens_at,closes_at,created_at';

export function jurisdictionLabel(d: Pick<Discussion, 'jurisdiction' | 'district'>): string {
  if (d.jurisdiction === 'federal') return 'United States';
  if (/^[a-z]{2}$/.test(d.jurisdiction)) return stateName(d.jurisdiction.toUpperCase());
  const city = CITIES[d.jurisdiction]?.name ?? d.jurisdiction;
  return d.district ? `${city}, ${districtName(CITIES[d.jurisdiction], d.district)}` : city;
}

/** Is the discussion accepting votes and comments right now? */
export function isAcceptingInput(d: Pick<Discussion, 'status' | 'opens_at' | 'closes_at'>, now = new Date()): boolean {
  if (d.status !== 'open') return false;
  if (d.opens_at && new Date(d.opens_at) > now) return false;
  if (d.closes_at && new Date(d.closes_at) <= now) return false;
  return true;
}

/** Closed by a maintainer, or past its last day. */
export function hasEnded(d: Pick<Discussion, 'status' | 'closes_at'>, now = new Date()): boolean {
  return d.status === 'closed' || Boolean(d.closes_at && new Date(d.closes_at) <= now);
}

/**
 * Residency (honor system): the place the visitor remembered under Find my reps must be
 * in the discussion's jurisdiction, and in its council district if it has one.
 */
export function meetsResidency(
  d: Pick<Discussion, 'jurisdiction' | 'district' | 'residency_required'>,
  p: Pick<SavedDistricts, 'state' | 'city' | 'council_district'> | null,
): boolean {
  if (!d.residency_required) return true;
  if (!p?.state) return false;
  if (d.jurisdiction === 'federal') return true;
  if (/^[a-z]{2}$/.test(d.jurisdiction)) return p.state === d.jurisdiction.toUpperCase();
  if (p.city !== d.jurisdiction) return false;
  return d.district === null || p.council_district === d.district;
}

/** Link to the bill or council matter a discussion is about. */
export function targetHref(type: Discussion['target_type'], id: string | null): string | null {
  if (!type || !id) return null;
  if (type === 'bill') {
    const ref = parseBillId(id);
    return ref ? billHref(ref.congress, ref.type, ref.number) : billFallbackHref(id);
  }
  if (type === 'state_bill') return stateBillFallbackHref(id);
  if (type === 'executive_order') return executiveOrderHref(id);
  if (type === 'scotus_case') return scotusCaseHref(id);
  if (type === 'capital_project') return capitalProjectHref(id);
  if (type === 'state_order') return stateOrderHref(id);
  if (type === 'state_court_case') return stateCourtCaseHref(id);
  return localMatterHref(id);
}

export function targetLabel(type: Discussion['target_type'], id: string | null): string | null {
  if (!type || !id) return null;
  if (type === 'bill') {
    const ref = parseBillId(id);
    return ref ? `${billLabel(ref.type, ref.number)}, ${congressLabel(ref.congress)}` : id;
  }
  if (type === 'state_bill') return 'the state bill';
  if (type === 'executive_order') return 'the executive order';
  if (type === 'scotus_case') return 'the Supreme Court decision';
  if (type === 'capital_project') return `the ${cityOf(id)?.name ?? 'city'} capital project`;
  if (type === 'state_order')
    return `the governor's executive order No. ${id.slice(id.indexOf('-') + 1).toUpperCase()}`;
  if (type === 'state_court_case') return 'the state high court decision';
  return `${cityOf(id)?.name ?? 'City'} council matter ${idWithinCity(id)}`;
}

const EASTERN = 'America/New_York';
const easternParts = new Intl.DateTimeFormat('en-US', {
  timeZone: EASTERN,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** A clock time in Washington on a calendar date, as the moment it names (no DST-gap times). */
function easternInstant(day: string, time: string): string {
  const wall = Date.parse(`${day}T${time}Z`);
  const p = Object.fromEntries(easternParts.formatToParts(wall).map((x) => [x.type, Number(x.value)]));
  const shown = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  const guess = wall + (wall - shown);
  // Near a clock change the offset at the guess can differ from the one just used.
  const q = Object.fromEntries(easternParts.formatToParts(guess).map((x) => [x.type, Number(x.value)]));
  const again = Date.UTC(q.year!, q.month! - 1, q.day!, q.hour!, q.minute!, q.second!);
  return new Date(guess + (wall - again)).toISOString();
}

/** A discussion opens as its opening day starts, Eastern. */
export const opensAt = (day: string): string => easternInstant(day, '00:00:00');
/** A discussion that "closes Dec 31" takes votes through the end of that day, Eastern. */
export const closesAt = (day: string): string => easternInstant(day, '23:59:59');
/** The Eastern calendar date of a stored opening or closing time, for a date input. */
export function easternDay(iso: string | null | undefined): string {
  const d = new Date(iso ?? '');
  if (Number.isNaN(d.getTime())) return '';
  const p = Object.fromEntries(easternParts.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
