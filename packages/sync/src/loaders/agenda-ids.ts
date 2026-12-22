/**
 * Which matter each item of an agenda is, when the city gives items no number of their
 * own (Worcester, Middletown). A new item's matter is `{city}-{meeting id × 1000 +
 * position}`, but a position is only good for the first reading: when a revised agenda
 * inserts or drops an item, everything below it moves. So an item keeps the id it was
 * first given, found again by its citation, then its type and wording. Follows,
 * discussions and links stay with the item, not with its place on the page.
 */
import { keptTargets } from '../kept.ts';
import type { Sql, TransactionSql } from '../db.ts';

/** An item as the agenda has it now. */
export interface AgendaEntry {
  /** Position on the agenda, from 1. */
  seq: number;
  /** The printed item number ("12a"). */
  label: string;
  type: string;
  title: string;
  /** The city's own citation, where it gives one ("Resolution No. 81-26"). */
  citation?: string | null;
}

/** A matter already stored for the meeting. */
export interface StoredEntry {
  id: string;
  type: string;
  title: string;
  /** The printed item number on this meeting's agenda, when it was on the last reading. */
  label: string | null;
  citation: string | null;
  /** On the agenda as last read (false: dropped by an earlier revision, and kept). */
  listed: boolean;
}

export interface Assignment {
  /** Position → matter id. */
  ids: Map<number, string>;
  /** Stored matters that are not on the agenda any more. */
  gone: StoredEntry[];
}

const wording = (title: string) => title.toLowerCase().replace(/\W+/g, ' ').trim();

/** Whether two wordings are the same item reworded: one contains the other's words, or nearly all are shared. */
export function reworded(a: { title: string; label: string | null }, b: { title: string; label: string | null }) {
  const x = new Set(wording(a.title).split(' '));
  const y = new Set(wording(b.title).split(' '));
  const shared = [...x].filter((w) => y.has(w)).length;
  const small = Math.min(x.size, y.size);
  const large = Math.max(x.size, y.size);
  // Text added to or cut from the item.
  if (small >= 5 && shared === small && small * 2 >= large) return true;
  // A word or two corrected, at the same item number: boilerplate ("… on Elm Street",
  // "… on Oak Street") makes different items look alike, so the number has to agree.
  return a.label !== null && a.label === b.label && shared / (x.size + y.size - shared) >= 0.9;
}

/** The number at the end of a matter id. */
const numberOf = (id: string) => Number(id.slice(id.lastIndexOf('-') + 1));

export function assignMatters(options: {
  city: string;
  /** The meeting's number in the city's system. */
  eventId: number;
  entries: AgendaEntry[];
  stored: StoredEntry[];
  /** The matter an earlier meeting gave this item, when it was held or carried over. */
  carried: (entry: AgendaEntry) => string | undefined;
}): Assignment {
  const { city, eventId, entries, carried } = options;
  // What was on the agenda at the last reading comes before what earlier revisions dropped.
  const stored = [...options.stored].sort((a, b) => Number(b.listed) - Number(a.listed));
  const ids = new Map<number, string>();
  const claimed = new Set<string>();
  const pass = (match: (e: AgendaEntry) => string | undefined) => {
    for (const e of entries) {
      if (ids.has(e.seq)) continue;
      const id = match(e);
      if (!id) continue;
      ids.set(e.seq, id);
      claimed.add(id);
    }
  };
  const free = (test: (s: StoredEntry) => boolean) => stored.find((s) => !claimed.has(s.id) && test(s))?.id;
  pass((e) => (e.citation ? free((s) => s.citation === e.citation) : undefined));
  pass((e) => free((s) => s.type === e.type && wording(s.title) === wording(e.title)));
  pass(carried);
  pass((e) => free((s) => s.type === e.type && reworded(s, e)));

  // New items: their position where that id was never used for this meeting, else the next free one.
  const own = (n: number) => eventId * 1000 + n;
  const used = new Set([...stored.map((s) => numberOf(s.id)), ...[...ids.values()].map(numberOf)]);
  let next = Math.max(
    0,
    ...entries.map((e) => e.seq),
    ...[...used].filter((n) => isOwn(n, eventId)).map((n) => n % 1000),
  );
  pass((e) => {
    let n = own(e.seq);
    if (used.has(n)) n = own(++next);
    if (!isOwn(n, eventId)) throw new Error(`${city} meeting ${eventId}: more than 999 agenda items`);
    used.add(n);
    return `${city}-${n}`;
  });
  return { ids, gone: stored.filter((s) => !claimed.has(s.id)) };
}

/** Whether a matter number was made for this meeting (meeting id × 1000 + 1 to 999). */
export const isOwn = (matterNumber: number, eventId: number) =>
  Math.floor(matterNumber / 1000) === eventId && matterNumber % 1000 > 0;

/** The matters stored for a meeting: those on its agenda, and those first given an id there. */
export async function storedEntries(
  sql: Sql,
  city: string,
  eventId: number,
  meetingId: string,
): Promise<StoredEntry[]> {
  return sql<StoredEntry[]>`
    select m.id, m.type, coalesce(i.title, m.title) as title, i.file_number as label,
           case when m.file_number ~ ' No\\. ' then m.file_number end as citation,
           i.matter_id is not null as listed
      from public.local_matters m
      left join lateral (
        select x.matter_id, x.title, x.file_number, x.seq from public.local_meeting_items x
         where x.meeting_id = ${meetingId} and x.matter_id = m.id order by x.seq limit 1
      ) i on true
     where m.city = ${city}
       and (i.matter_id is not null or m.matter_id between ${eventId * 1000 + 1} and ${eventId * 1000 + 999})
     order by i.seq nulls last, m.matter_id`;
}

export const OFF_AGENDA = 'No longer on the revised agenda';

/**
 * Settle the matters a revised agenda no longer lists, in the transaction that wrote it.
 * One carried from or to another meeting goes back to its latest remaining action. One
 * that was only ever on this agenda is deleted, unless someone follows it, discusses it
 * or asked to (rule 5): then it stays, marked as off the agenda. Returns the ids deleted.
 */
export async function settleGone(tx: TransactionSql, gone: StoredEntry[]): Promise<string[]> {
  const ids = gone.map((g) => g.id);
  if (ids.length === 0) return [];
  await tx`
    update public.local_matters m
       set latest_action_date = a.action_date,
           latest_action_text =
             case when a.action_name = 'On the agenda' then a.action_name else 'On the agenda: ' || a.action_name end
      from (
        select distinct on (matter_id) matter_id, action_date, action_name from public.local_matter_actions
         where matter_id = any(${ids}::text[]) order by matter_id, action_date desc nulls last, seq desc
      ) a
     where a.matter_id = m.id and m.latest_action_date is distinct from a.action_date`;
  const alone = (
    await tx<{ id: string }[]>`
      select m.id from public.local_matters m
       where m.id = any(${ids}::text[])
         and not exists (select 1 from public.local_matter_actions a where a.matter_id = m.id)`
  ).map((r) => r.id);
  const kept = await keptTargets(tx, 'local_matter', alone);
  await tx`
    update public.local_matters set status = 'Off the agenda', latest_action_text = ${OFF_AGENDA}
     where id = any(${[...kept]}::text[])`;
  const dropped = alone.filter((id) => !kept.has(id));
  await tx`delete from public.local_matters where id = any(${dropped}::text[])`;
  return dropped;
}
