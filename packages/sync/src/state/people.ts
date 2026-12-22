/**
 * State legislators' contact details and state committees from Open States' people
 * repository (github.com/openstates/people, CC0): one YAML file per legislator under
 * data/{state}/legislature and one per committee under data/{state}/committees. The
 * "Load state people and committees" workflow downloads the repository weekly, parses
 * the files (scripts/load-state-people.ts) and hands them here. It uses none of the
 * Open States API allowance, which the state bill sync needs.
 *
 * The hourly API sync reads bills only, so this load is what keeps legislators right:
 * their name, party, chamber and district (a House member who moves to the Senate, a
 * renumbered district), who serves now, offices and links; it fills a missing email or
 * photo and replaces each state's committees. A role counts from its start date, so
 * members-elect join, and their predecessors leave, on the day the term begins.
 */
import { safeUrl } from '@civic/congress-client';
import type { Sql } from '../db.ts';

/** A legislator file, as far as we use it. */
export interface PeoplePerson {
  id: string;
  name: string;
  email?: string;
  image?: string;
  party?: { name: string; start_date?: string; end_date?: string }[];
  roles?: { type: string; district?: string | number; start_date?: string; end_date?: string; jurisdiction?: string }[];
  offices?: { classification?: string; address?: string; voice?: string; fax?: string }[];
  links?: { url: string; note?: string }[];
}

/** A committee file, as far as we use it. */
export interface PeopleCommittee {
  id: string;
  name: string;
  chamber?: string;
  classification?: string;
  parent?: string;
  links?: { url: string }[];
  sources?: { url: string }[];
  members?: { name: string; role?: string; person_id?: string }[];
}

const CHAMBERS = new Set(['upper', 'lower', 'legislature']);
interface Dated {
  start_date?: string;
  end_date?: string;
}
/** Under way on `today`. Dates may be partial ("2027"), which compare as their first day. */
const current = (r: Dated, today: string) =>
  (!r.start_date || r.start_date <= today) && (!r.end_date || r.end_date >= today);

/** The current one of several terms or party memberships: the latest to have started (terms overlap on their last day). */
function latest<T extends Dated>(list: T[] | undefined, today: string): T | undefined {
  return (list ?? [])
    .filter((x) => current(x, today))
    .sort((a, b) => (a.start_date ?? '').localeCompare(b.start_date ?? ''))
    .at(-1);
}

/** Links once each: the repository lists some pages under several spellings. */
function uniqueUrls(urls: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of urls) {
    // Only http(s) links (CLAUDE.md rule 3): a repository entry could hold any string.
    const url = safeUrl(raw);
    if (!url) continue;
    let key: string;
    try {
      key = decodeURI(url).replace(/\s+/g, ' ').replace(/\/$/, '').toLowerCase();
    } catch {
      key = url.toLowerCase();
    }
    if (!url || seen.has(key)) continue;
    seen.add(key);
    out.push(url);
  }
  return out;
}

export function peopleLegislatorRow(p: PeoplePerson, state: string, today: string): Record<string, unknown> | null {
  if (!p.id?.startsWith('ocd-person/') || !p.name) return null;
  const role = latest(
    p.roles?.filter((r) => CHAMBERS.has(r.type)),
    today,
  );
  if (!role) return null;
  const party = latest(p.party, today) ?? p.party?.[0];
  return {
    id: p.id,
    name: p.name,
    party: party?.name ?? null,
    state,
    chamber: role.type,
    district: role.district !== undefined && role.district !== null ? String(role.district) : null,
    photo_url: safeUrl(p.image),
    email: p.email || null,
    offices: (p.offices ?? [])
      .filter((o) => o.address || o.voice)
      .map((o) => ({
        classification: o.classification ?? null,
        address: o.address ?? null,
        voice: o.voice ?? null,
        fax: o.fax ?? null,
      })),
    links: uniqueUrls((p.links ?? []).map((l) => l.url)).slice(0, 6),
  };
}

export function peopleCommitteeRows(
  c: PeopleCommittee,
  state: string,
): { committee: Record<string, unknown>; members: Record<string, unknown>[] } | null {
  if (!c.id?.startsWith('ocd-organization/') || !c.name) return null;
  const members = (c.members ?? [])
    .filter((m) => m.name)
    .map((m, i) => ({
      committee_id: c.id,
      seq: i,
      person_id: m.person_id?.startsWith('ocd-person/') ? m.person_id : null,
      name: m.name,
      role: m.role ?? null,
    }));
  return {
    committee: {
      id: c.id,
      state,
      name: c.name,
      chamber: c.chamber && CHAMBERS.has(c.chamber) ? c.chamber : null,
      classification: c.classification === 'subcommittee' ? 'subcommittee' : 'committee',
      parent_id: c.parent ?? null,
      url: safeUrl(c.links?.[0]?.url) ?? safeUrl(c.sources?.[0]?.url),
      member_count: members.length,
    },
    members,
  };
}

/** Statewide office titles, in the order state pages list them. */
export const EXECUTIVE_ROLES: [string, string][] = [
  ['governor', 'Governor'],
  ['lt_governor', 'Lieutenant Governor'],
  ['attorney general', 'Attorney General'],
  ['secretary of state', 'Secretary of State'],
  ['treasurer', 'Treasurer'],
  ['auditor', 'Auditor'],
  ['chief election officer', 'Chief Election Officer'],
];

/** A statewide official (data/{state}/executive), or null if none of their roles is current. */
export function peopleExecutiveRow(p: PeoplePerson, state: string, today: string): Record<string, unknown> | null {
  if (!p.id?.startsWith('ocd-person/') || !p.name) return null;
  const role = latest(
    p.roles?.filter((r) => !CHAMBERS.has(r.type) && r.type !== 'mayor'),
    today,
  );
  if (!role) return null;
  const known = EXECUTIVE_ROLES.find(([type]) => type === role.type)?.[1];
  const party = latest(p.party, today) ?? p.party?.[0];
  return {
    id: p.id,
    state,
    name: p.name,
    party: party?.name ?? null,
    role: known ?? role.type.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    photo_url: safeUrl(p.image),
    email: p.email || null,
    offices: (p.offices ?? [])
      .filter((o) => o.address || o.voice)
      .map((o) => ({
        classification: o.classification ?? null,
        address: o.address ?? null,
        voice: o.voice ?? null,
        fax: o.fax ?? null,
      })),
    links: uniqueUrls((p.links ?? []).map((l) => l.url)).slice(0, 4),
    start_date: role.start_date ? String(role.start_date).slice(0, 10) : null,
  };
}

export interface PeopleLoadResult {
  legislatorsUpdated: number;
  legislatorsAdded: number;
  legislatorsRetired: number;
  executives: number;
  committees: number;
  members: number;
}

/**
 * Write one state's people and committees in a single transaction. Legislators already
 * held get the file's name, seat, party, offices and links (and an email or photo if
 * theirs is missing), but a party or district the file leaves out never blanks a stored
 * one; others are added as current. The state's committees are replaced.
 */
export async function writeStatePeople(
  sql: Sql,
  state: string,
  people: PeoplePerson[],
  committees: PeopleCommittee[],
  executives: PeoplePerson[] = [],
  today = new Date().toISOString().slice(0, 10),
): Promise<PeopleLoadResult> {
  const rows = people.map((p) => peopleLegislatorRow(p, state, today)).filter((r) => r !== null);
  const groups = committees.map((c) => peopleCommitteeRows(c, state)).filter((g) => g !== null);
  const result: PeopleLoadResult = {
    legislatorsUpdated: 0,
    legislatorsAdded: 0,
    legislatorsRetired: 0,
    executives: 0,
    committees: 0,
    members: 0,
  };
  await sql.begin(async (tx) => {
    for (const r of rows) {
      const [hit] = await tx<{ inserted: boolean }[]>`
        insert into public.state_legislators
          (id, name, party, state, chamber, district, photo_url, email, offices, links, current, people_synced_at)
        values (${r.id as string}, ${r.name as string}, ${r.party as string | null}, ${state},
                ${r.chamber as string}, ${r.district as string | null}, ${r.photo_url as string | null},
                ${r.email as string | null}, ${tx.json(r.offices as never)}, ${tx.json(r.links as never)},
                true, now())
        on conflict (id) do update set
          name = excluded.name,
          state = excluded.state,
          -- "Senator" from an address lookup is wrong once they change chamber: the site
          -- works the title out from the chamber when there is none.
          title = case when public.state_legislators.chamber is distinct from excluded.chamber
            or public.state_legislators.state <> excluded.state
            then null else public.state_legislators.title end,
          -- Missing from the file: keep what is stored, except a district of another chamber.
          district = coalesce(excluded.district,
            case when public.state_legislators.chamber = excluded.chamber
              and public.state_legislators.state = excluded.state then public.state_legislators.district end),
          chamber = excluded.chamber,
          party = coalesce(excluded.party, public.state_legislators.party),
          current = true,
          offices = excluded.offices,
          links = excluded.links,
          email = coalesce(public.state_legislators.email, excluded.email),
          photo_url = coalesce(public.state_legislators.photo_url, excluded.photo_url),
          people_synced_at = now()
        returning (xmax = 0) as inserted`;
      if (hit?.inserted) result.legislatorsAdded++;
      else result.legislatorsUpdated++;
    }
    // Legislators no longer serving moved to the repository's retired folder. Only trust
    // the list when it looks complete, so a partial download can't empty a state.
    if (rows.length > 20) {
      const retired = await tx`
        update public.state_legislators set current = false
         where state = ${state} and current and id <> all(${rows.map((r) => r.id as string)}::text[])
         returning 1`;
      result.legislatorsRetired = retired.length;
    }
    // Statewide officials: replaced each load (a handful per state).
    const execs = executives.map((p) => peopleExecutiveRow(p, state, today)).filter((r) => r !== null);
    if (executives.length > 0) {
      await tx`delete from public.state_executives where state = ${state}`;
      for (const e of execs) {
        await tx`
          insert into public.state_executives ${tx({ ...e, offices: tx.json(e.offices as never), links: tx.json(e.links as never) } as never)}
          on conflict (id) do nothing`;
      }
      result.executives = execs.length;
    }
    const ids = groups.map((g) => g.committee.id as string);
    await tx`delete from public.state_committees where state = ${state} and id <> all(${ids}::text[])`;
    for (const g of groups) {
      await tx`
        insert into public.state_committees ${tx(g.committee as never)}
        on conflict (id) do update set
          state = excluded.state, name = excluded.name, chamber = excluded.chamber,
          classification = excluded.classification, parent_id = excluded.parent_id, url = excluded.url,
          member_count = excluded.member_count, synced_at = now()`;
      await tx`delete from public.state_committee_members where committee_id = ${g.committee.id as string}`;
      if (g.members.length) await tx`insert into public.state_committee_members ${tx(g.members as never)}`;
      result.committees++;
      result.members += g.members.length;
    }
  });
  return result;
}
