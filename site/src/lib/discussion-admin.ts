/** What the maintainers' discussions page works out for itself, so nobody has to type an id. */
import type { SupabaseClient } from '@supabase/supabase-js';
import { CITIES, cityOf } from './cities';
import { targetLabel } from './discussions';
import { billDisplayTitle } from './format';
import { slug } from './paths';
import type { Discussion, DiscussionTargetType } from './types';

export interface Target {
  type: DiscussionTargetType;
  id: string;
}

export const targetKey = (t: Target) => `${t.type}:${t.id}`;

/** A state bill's page names its state, session and number, not its id. */
export interface StateBillPage {
  type: 'state_bill_page';
  state: string;
  session: string;
  bill: string;
}

/**
 * The item a page on this site is about, from the page's address: a full link, or just
 * its path. Null for anything else (another site, a list, a member).
 */
export function targetFromLink(link: string, origin = 'https://commonhall.org'): Target | StateBillPage | null {
  let url: URL;
  try {
    url = new URL(link.trim(), origin);
  } catch {
    return null;
  }
  const hosts = [new URL(origin).host, 'commonhall.org', 'www.commonhall.org'];
  if (!/^https?:$/.test(url.protocol) || !hosts.includes(url.host)) return null;
  const path = `${url.pathname.replace(/\/$/, '')}/`;
  const query = url.searchParams.get('id') ?? '';
  const match = (re: RegExp) => re.exec(path)?.slice(1) as string[] | undefined;

  let m = match(/^\/bills\/(\d{2,3})\/([a-z]+)\/(\d+)\/$/);
  if (m) return { type: 'bill', id: m.join('-') };
  if (path === '/bill/' && /^\d{2,3}-[a-z]+-\d+$/.test(query)) return { type: 'bill', id: query };
  if (path === '/state-bill/' && /^ocd-bill\/[0-9a-f-]+$/.test(query)) return { type: 'state_bill', id: query };
  m = match(/^\/states\/([a-z]{2})\/bills\/([a-z0-9-]+)\/([a-z0-9-]+)\/$/);
  if (m) return { type: 'state_bill_page', state: m[0]!.toUpperCase(), session: m[1]!, bill: m[2]! };
  m = match(/^\/executive\/orders\/([0-9A-Za-z-]+)\/$/);
  if (m) return { type: 'executive_order', id: m[0]! };
  m = match(/^\/court\/cases\/(\d+)\/$/);
  if (m) return { type: 'scotus_case', id: m[0]! };
  m = match(/^\/states\/([a-z]{2})\/governor\/([a-z0-9-]+)\/$/);
  if (m) return { type: 'state_order', id: m.join('-') };
  m = match(/^\/states\/([a-z]{2})\/courts\/(\d+)\/$/);
  if (m) return { type: 'state_court_case', id: m.join('-') };
  m = match(/^\/states\/([a-z]{2}\/[a-z-]+)\/(matters|projects)\/([A-Za-z0-9-]+)\/$/);
  if (m) {
    const city = m[0]!.replace('/', '-');
    if (!CITIES[city]) return null;
    return { type: m[1] === 'matters' ? 'local_matter' : 'capital_project', id: `${city}-${m[2]}` };
  }
  m = match(/^\/states\/([a-z]{2}\/[a-z-]+)\/matter\/$/);
  if (m && /^\d+$/.test(query) && CITIES[m[0]!.replace('/', '-')])
    return { type: 'local_matter', id: `${m[0]!.replace('/', '-')}-${query}` };
  return null;
}

/** Whose discussion it is, from the item. A state bill's id doesn't say, so it is null. */
export function jurisdictionOf(t: Target): Discussion['jurisdiction'] | null {
  if (t.type === 'state_bill') return null;
  if (t.type === 'state_order' || t.type === 'state_court_case') return t.id.split('-')[0]!;
  if (t.type === 'local_matter' || t.type === 'capital_project') return cityOf(t.id)?.key ?? null;
  return 'federal';
}

const SMALL_WORDS = new Set(
  'a an and are as at be by do does for from how in is it of on or our should than that the their to we what who will with would'.split(
    ' ',
  ),
);

/** A short address for a title: "Should Boston cap rent increases?" → "boston-cap-rent-increases". */
export function suggestId(title: string, taken: readonly string[] = []): string {
  const words = slug(title.normalize('NFKD').replace(/[\u0300-\u036f'’]/g, '')).split('-');
  const kept = words.filter((w) => w && !SMALL_WORDS.has(w));
  let id = '';
  for (const w of kept.length ? kept : words) {
    if (id && id.length + w.length + 1 > 40) break;
    id = id ? `${id}-${w}` : w.slice(0, 40);
  }
  if (id.length < 3) return '';
  let free = id;
  for (let n = 2; taken.includes(free); n++) free = `${id}-${n}`;
  return free;
}

export interface Named {
  /** "H.R. 227, 119th Congress" */
  label: string;
  /** The item's own title, when we have it. */
  title: string | null;
  state?: string;
}

type Row = Record<string, string | number | null>;

/** What each item is called, for the lists. An item we can't look up keeps its plain label. */
export async function namesOf(client: SupabaseClient, targets: Target[]): Promise<Map<string, Named>> {
  const names = new Map<string, Named>(
    targets.map((t) => [targetKey(t), { label: targetLabel(t.type, t.id) ?? t.id, title: null }]),
  );
  const ids = (type: DiscussionTargetType) => [...new Set(targets.filter((t) => t.type === type).map((t) => t.id))];
  const look = async (
    type: DiscussionTargetType,
    table: string,
    columns: string,
    key: string,
    read: (row: Row) => { id: string } & Partial<Named>,
    toKey: (id: string) => string = (id) => id,
  ) => {
    const wanted = ids(type);
    // Long addresses are refused, so a few dozen ids at a time.
    for (let i = 0; i < wanted.length; i += 50) {
      const { data } = await client
        .from(table)
        .select(columns)
        .in(key, wanted.slice(i, i + 50).map(toKey));
      for (const row of (data ?? []) as unknown as Row[]) {
        const { id, ...rest } = read(row);
        const now = names.get(`${type}:${id}`);
        if (now) names.set(`${type}:${id}`, { ...now, ...rest });
      }
    }
  };
  await Promise.all([
    look('bill', 'bills', 'id,title,short_title', 'id', (r) => ({
      id: String(r.id),
      title: billDisplayTitle(r as { title: string; short_title: string | null }),
    })),
    look('state_bill', 'state_bills', 'id,state,identifier,title', 'id', (r) => ({
      id: String(r.id),
      label: `${r.state} ${r.identifier}`,
      title: String(r.title),
      state: String(r.state).toLowerCase(),
    })),
    look('local_matter', 'local_matters', 'id,title', 'id', (r) => ({ id: String(r.id), title: String(r.title) })),
    look('executive_order', 'executive_orders', 'document_number,eo_number,title', 'document_number', (r) => ({
      id: String(r.document_number),
      label: r.eo_number ? `Executive Order ${r.eo_number}` : 'Executive order',
      title: String(r.title),
    })),
    look('scotus_case', 'scotus_cases', 'cluster_id,case_name', 'cluster_id', (r) => ({
      id: String(r.cluster_id),
      label: 'Supreme Court decision',
      title: String(r.case_name),
    })),
    look('capital_project', 'capital_projects', 'proj_id,name', 'proj_id', (r) => ({
      id: String(r.proj_id),
      title: String(r.name),
    })),
    look(
      'state_court_case',
      'state_court_cases',
      'cluster_id,state,case_name',
      'cluster_id',
      (r) => ({ id: `${String(r.state).toLowerCase()}-${r.cluster_id}`, title: String(r.case_name) }),
      (id) => id.split('-')[1] ?? '',
    ),
  ]).catch(() => undefined);
  return names;
}

/** A state bill's id, from the parts of its page's address. */
export async function findStateBill(client: SupabaseClient, page: StateBillPage): Promise<Target | null> {
  const parts = page.bill.toUpperCase().split('-');
  const { data } = await client
    .from('state_bills')
    .select('id,session,identifier')
    .eq('state', page.state)
    .in('identifier', [parts.join(' '), parts.join('')])
    .limit(20);
  const row = ((data ?? []) as { id: string; session: string; identifier: string }[]).find(
    (b) => slug(b.identifier) === page.bill && slug(b.session) === page.session,
  );
  return row ? { type: 'state_bill', id: row.id } : null;
}

/** A saving error in plain words. The database's own message helps nobody. */
export function saveProblem(error: { code?: string; message?: string }): string {
  if (error.code === '23505') return 'That page address is taken by another discussion. Choose a different one.';
  if (error.code === '42501') return 'You’re no longer signed in as a maintainer. Sign in again, then save.';
  if (error.code === '23514')
    return 'Something in the form isn’t allowed: check the page address, the dates and the council district.';
  return `That didn’t save. ${error.message ? `The database said: ${error.message}` : 'Check your connection and try again.'}`;
}
