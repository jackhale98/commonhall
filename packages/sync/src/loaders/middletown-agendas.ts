/**
 * Middletown, Connecticut's Common Council from the city's website: its members
 * (the Common Council page) and its meetings and agenda items (the Agenda Center).
 * Agendas are PDFs, read with `pdftotext -layout`; an Edge Function can't run poppler,
 * so this is a daily GitHub Action like Worcester's agenda loader (§87). Run by
 * scripts/load-middletown-agendas.ts ("Load Middletown agendas").
 *
 *  - Members: replaced when the page reads as at least ten members (twelve seats).
 *  - Meetings: every Common Council posting this year and last (regular and special
 *    meetings, Questions to Directors, workshops), with the agenda and minutes links.
 *  - Matters: the items under Resolutions and Ordinances, Old Business and
 *    Appropriations, as `ct-middletown-{posting × 1000 + position}`, cited as
 *    "Item 11A, Oct 5, 2026", or by number where the agenda gives one ("Resolution
 *    No. 81-26"). An item carried to a later meeting (same number, or same type and
 *    wording) keeps its first matter and gains an action. Outcomes and roll calls are
 *    in the minutes, which we link and don't read yet.
 *
 * Postings already loaded are read again only while recent (agendas get amended). An
 * item on an amended agenda keeps its matter wherever it moved to, and one taken off is
 * kept if people follow or discuss it (agenda-ids.ts).
 *
 * Members and agendas are separate steps: one failing doesn't stop the other, and the
 * run still ends as failed (steps.ts).
 */
import {
  MIDDLETOWN_AGENDA_CENTER,
  MIDDLETOWN_COUNCIL_CATEGORY,
  MIDDLETOWN_COUNCIL_URL,
  classifyMiddletownItem,
  parseAgendaCenterList,
  parseMiddletownAgenda,
  parseMiddletownCouncil,
  type AgendaPosting,
  type HttpClient,
  type MiddletownItem,
} from '@civic/congress-client';
import type { Sql } from '../db.ts';
import { Steps } from '../steps.ts';
import { meetingStart } from '../local/boston.ts';
import { storeCouncilors } from '../local/bristol.ts';
import { assignMatters, isOwn, settleGone, storedEntries, type AgendaEntry } from './agenda-ids.ts';
import type { PdfText } from './pdf.ts';

const CITY = 'ct-middletown';
const BODY = 'Common Council';
export const MIDDLETOWN_MIN_MEMBERS = 10;
/** Postings this recent are read again each run. */
export const MIDDLETOWN_REVISABLE_DAYS = 14;
/** A regular meeting's agenda has a few dozen lettered items; fewer means the layout changed. */
export const MIDDLETOWN_MIN_ITEMS = 8;

export interface MiddletownAgendasOptions {
  /** The site wants a browser-like user agent: `new HttpClient({ userAgent: BROWSER_USER_AGENT })`. */
  http: Pick<HttpClient, 'get' | 'post'>;
  pdfText: PdfText;
  /** The first meeting date to load (YYYY-MM-DD); default 1 January last year. */
  since?: string;
  /** Read every posting's agenda again, not only new and recent ones. */
  force?: boolean;
  /** Stop starting new postings after this long; what is left waits for the next run. */
  timeLimitMs?: number;
  /** The clock (ms since the epoch), for the current year, the re-read window and the time limit. */
  now?: () => number;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

const key = (type: string, title: string) => `${type}|${title.toLowerCase().replace(/\W+/g, ' ').trim().slice(0, 300)}`;
const shortDate = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });

/** An agenda as text: most are PDFs; some are posted as plain text or HTML from the Agenda Creator. */
function agendaText(body: Uint8Array, pdfText: PdfText): string {
  if (new TextDecoder('latin1').decode(body.subarray(0, 5)) !== '%PDF-')
    return new TextDecoder('utf-8', { ignoreBOM: true })
      .decode(body)
      .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&');
  return pdfText(body, { layout: true });
}

/** The Common Council's postings for a year. */
async function postings(http: MiddletownAgendasOptions['http'], year: number): Promise<AgendaPosting[]> {
  const response = await http.post(
    `${MIDDLETOWN_AGENDA_CENTER}/UpdateCategoryList`,
    new URLSearchParams({ year: String(year), catID: String(MIDDLETOWN_COUNCIL_CATEGORY) }).toString(),
    'application/x-www-form-urlencoded',
    '*/*',
  );
  return parseAgendaCenterList(await response.text());
}

type Existing = Map<string, { id: string; agenda_date: string }>;

/** Write one meeting's agenda items: they replace its earlier ones; carried items move their matter's latest action. */
async function writeAgenda(
  sql: Sql,
  p: AgendaPosting,
  meetingId: string,
  items: MiddletownItem[],
  existing: Existing,
): Promise<number> {
  const matters: Record<string, unknown>[] = [];
  const carried: { id: string; action: string }[] = [];
  const rows: Record<string, unknown>[] = [];
  const actions = new Map<string, Record<string, unknown>>();
  const read = items.flatMap((item, n) => {
    const c = classifyMiddletownItem(item, items);
    return c ? [{ item, c, seq: n + 1, label: item.number, type: c.type, title: c.title, citation: c.number }] : [];
  });
  const keysOf = (e: AgendaEntry) => [...(e.citation ? [`no|${e.citation}`] : []), key(e.type, e.title)];
  const stored = await storedEntries(sql, CITY, p.id, meetingId);
  const { ids, gone } = assignMatters({
    city: CITY,
    eventId: p.id,
    entries: read,
    stored,
    carried: (e) => {
      const prior = keysOf(e)
        .map((k) => existing.get(k))
        .find(Boolean);
      return prior && prior.agenda_date < p.date ? prior.id : undefined;
    },
  });
  for (const entry of read) {
    const { item, c, seq } = entry;
    const action = `On the agenda: ${c.section}`;
    const id = ids.get(seq)!;
    const matterNumber = Number(id.slice(CITY.length + 1));
    if (!isOwn(matterNumber, p.id)) carried.push({ id, action });
    else {
      matters.push({
        id,
        city: CITY,
        matter_id: matterNumber,
        file_number: c.number ?? `Item ${item.number}, ${shortDate(p.date)}`,
        title: c.title,
        type: c.type,
        status: null,
        body: c.section,
        intro_date: p.date,
        agenda_date: p.date,
        passed_date: null,
        legistar_url: p.agendaUrl,
        last_modified: `${p.date}T12:00:00Z`,
        latest_action_date: p.date,
        latest_action_text: action,
      });
      for (const k of keysOf(entry)) existing.set(k, { id, agenda_date: p.date });
    }
    rows.push({ meeting_id: meetingId, seq, matter_id: id, file_number: item.number, title: c.title });
    actions.set(id, {
      matter_id: id,
      seq: p.id,
      action_date: p.date,
      action_name: 'On the agenda',
      action_text: `Item ${item.number} on the ${p.title.replace(/^common council\s*[-:–]?\s*/i, '') || BODY} agenda`,
      body: BODY,
      passed: null,
      event_id: p.id,
    });
  }
  // Far fewer items than last time looks like a misread, not a revision: drop nothing for it.
  const revised = read.length * 2 >= stored.filter((s) => s.listed).length;
  const dropped = await sql.begin(async (tx) => {
    await tx`delete from public.local_meeting_items where meeting_id = ${meetingId}`;
    await tx`delete from public.local_matter_actions where event_id = ${p.id} and matter_id like ${`${CITY}-%`}`;
    if (matters.length)
      await tx`
        insert into public.local_matters ${tx(matters)}
        on conflict (id) do update set
          file_number = excluded.file_number, title = excluded.title, type = excluded.type,
          body = excluded.body, legistar_url = excluded.legistar_url, status = excluded.status,
          latest_action_text = case when local_matters.latest_action_date > excluded.latest_action_date
            then local_matters.latest_action_text else excluded.latest_action_text end,
          latest_action_date = greatest(local_matters.latest_action_date, excluded.latest_action_date),
          last_modified = greatest(local_matters.last_modified, excluded.last_modified)`;
    for (const c of carried)
      await tx`
        update public.local_matters
           set latest_action_date = ${p.date}, latest_action_text = ${c.action}, last_modified = ${`${p.date}T12:00:00Z`}
         where id = ${c.id} and (latest_action_date is null or latest_action_date <= ${p.date})`;
    if (rows.length) await tx`insert into public.local_meeting_items ${tx(rows)}`;
    if (actions.size)
      await tx`
        insert into public.local_matter_actions ${tx([...actions.values()])}
        on conflict (matter_id, seq) do update set
          action_date = excluded.action_date, action_name = excluded.action_name, action_text = excluded.action_text`;
    return revised ? settleGone(tx, gone) : [];
  });
  for (const [k, v] of existing) if (dropped.includes(v.id)) existing.delete(k);
  return rows.length;
}

/** The council's members, from its page; returns the rows written. */
async function loadMembers(sql: Sql, options: MiddletownAgendasOptions): Promise<number> {
  const members = parseMiddletownCouncil(await (await options.http.get(MIDDLETOWN_COUNCIL_URL, '*/*')).text());
  if (members.length < MIDDLETOWN_MIN_MEMBERS)
    throw new Error(`Middletown council page read as ${members.length} members; has its layout changed?`);
  options.log?.(`${members.length} council members`);
  return storeCouncilors(sql, CITY, members);
}

/** Load the council's members, then its postings and their agendas, oldest first; returns the rows written. */
export async function loadMiddletownAgendas(sql: Sql, options: MiddletownAgendasOptions): Promise<number> {
  const steps = new Steps((message, data) => (options.warn ?? options.log)?.(`${message}: ${JSON.stringify(data)}`));
  let written = 0;
  await steps.run('members', async () => {
    written += await loadMembers(sql, options);
  });
  await steps.run('agendas', async () => {
    written += await loadPostings(sql, options);
  });
  steps.finish();
  return written;
}

/** Load the council's postings and their agendas, oldest first; returns the rows written. */
async function loadPostings(sql: Sql, options: MiddletownAgendasOptions): Promise<number> {
  const {
    http,
    pdfText,
    force = false,
    timeLimitMs = 18 * 60_000,
    now = Date.now,
    log = () => undefined,
    warn = log,
  } = options;
  const year = new Date(now()).getUTCFullYear();
  const since = options.since ?? `${year - 1}-01-01`;
  const revisable = new Date(now() - MIDDLETOWN_REVISABLE_DAYS * 86_400_000).toISOString().slice(0, 10);
  let written = 0;
  // A posting listed twice (the listing repeats some) is kept once.
  const all = new Map<number, AgendaPosting>();
  for (let y = Number(since.slice(0, 4)); y <= year; y++)
    for (const p of await postings(http, y)) if (!all.has(p.id)) all.set(p.id, p);
  const listed = [...all.values()]
    .filter((p) => p.date >= since && /common council/i.test(p.title))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  if (all.size >= 10 && listed.length === 0)
    throw new Error(`None of ${all.size} postings is a Common Council meeting; has the listing changed?`);

  const known = new Map(
    (
      await sql<{ id: string; time: string | null }[]>`select id, time from public.local_meetings where city = ${CITY}`
    ).map((r) => [r.id, r.time]),
  );
  // Items already stored, by number and by type and wording, so a carried item keeps its matter.
  const existing: Existing = new Map();
  for (const r of await sql<{ id: string; type: string; title: string; file_number: string; agenda_date: string }[]>`
    select id, type, title, file_number, agenda_date::text from public.local_matters
     where city = ${CITY} order by agenda_date`) {
    existing.set(key(r.type, r.title), r);
    if (/ No\. /.test(r.file_number)) existing.set(`no|${r.file_number}`, r);
  }

  let read = 0;
  let regularRead = 0;
  let short = 0;
  const stopAt = now() + timeLimitMs;
  for (const p of listed) {
    // Oldest first, so a carried item keeps its first matter; what is left waits for the next run.
    if (now() > stopAt) {
      log(`Stopping at ${Math.round(timeLimitMs / 60_000)} minutes; the next run continues from ${p.date}.`);
      break;
    }
    const meetingId = `${CITY}-m${p.id}`;
    const reread = force || !known.has(meetingId) || p.date >= revisable;
    let time = known.get(meetingId) ?? null;
    let items: MiddletownItem[] | null = null;
    if (reread) {
      const body = new Uint8Array(await (await http.get(p.agendaUrl, '*/*')).arrayBuffer());
      const agenda = parseMiddletownAgenda(agendaText(body, pdfText));
      time = agenda.time;
      items = agenda.items;
      read++;
      // Regular meetings have long agendas; a short one means the PDF's layout has changed.
      // The meeting isn't stored, so the next run tries again.
      if (/regular/i.test(p.title)) {
        regularRead++;
        if (items.length < MIDDLETOWN_MIN_ITEMS) {
          short++;
          warn(`${p.date}: only ${items.length} items read from ${p.agendaUrl}; skipped`);
          continue;
        }
      }
    }
    const row = {
      id: meetingId,
      city: CITY,
      event_id: p.id,
      body: BODY,
      starts_at: meetingStart(p.date, time),
      date: p.date,
      time,
      location: null,
      agenda_url: p.agendaUrl,
      minutes_url: p.minutesUrl,
      legistar_url: MIDDLETOWN_AGENDA_CENTER,
      status: /cancel/i.test(p.title) ? 'Cancelled' : null,
      committees: [] as string[],
    };
    await sql`
      insert into public.local_meetings ${sql(row)}
      on conflict (id) do update set
        date = excluded.date, time = excluded.time, starts_at = excluded.starts_at,
        agenda_url = excluded.agenda_url, minutes_url = excluded.minutes_url, status = excluded.status`;
    written++;
    if (!items) continue;
    const n = await writeAgenda(sql, p, meetingId, items, existing);
    written += n;
    log(`${p.date} ${p.title}: ${items.length} items, ${n} matters`);
  }
  log(JSON.stringify({ postings: listed.length, read, regularRead, short, written }));
  // Every regular agenda too short to be real: the layout has changed, not the council.
  if (regularRead > 0 && short === regularRead)
    throw new Error(`Every regular agenda read (${regularRead}) parsed as too short`);
  return written;
}
