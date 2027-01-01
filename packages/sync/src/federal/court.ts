/**
 * Supreme Court opinions from CourtListener: one row per decided case (opinion
 * cluster), the last five terms, refreshed hourly. The first load reads one
 * calendar month per request, oldest first, so no single query is long enough
 * to hit a paging limit. After that each run re-reads the last month of
 * decisions (citations and opinions are filled in after release), so a quiet
 * hour costs one request.
 */
import {
  BudgetExhaustedError,
  RateLimitedError,
  type ClCluster,
  type CourtListenerClient,
} from '@civic/congress-client';
import { upsertIfChanged } from '../db.ts';
import { syllabusBackground } from './syllabus.ts';
import { opinionLineup, separateOpinions, type SeparateOpinion } from './opinions.ts';
import type { JobRun } from '../job.ts';

export const SCOTUS_JOB = 'scotus';
export const COURTLISTENER_API = 'courtlistener';
/** First day of the oldest term loaded on the first run. */
export const SCOTUS_SINCE = '2020-10-01';

export interface ScotusCursor {
  [key: string]: unknown;
  /** Newest decision date seen (YYYY-MM-DD). */
  newest?: string;
  /** Last day of the newest month the first load has finished (YYYY-MM-DD). */
  filledThrough?: string;
  /** CourtListener rate-limited us and asked us to wait until then (ISO time); no requests before. */
  pausedUntil?: string;
  /** What CourtListener said when it rate-limited us. */
  rateLimit?: { at: string; retryAfterSeconds: number | null; url: string };
}

/** With no Retry-After, wait this long after a 429 before asking again. */
const RATE_LIMIT_PAUSE_MS = 60 * 60 * 1000;
const PAUSE_GRACE_MS = 5 * 60 * 1000;

/** The first and last day of each calendar month from `since`'s month to `today`'s. */
export function monthWindows(since: string, today: string): [string, string][] {
  const out: [string, string][] = [];
  let [y, m] = since.split('-').map(Number) as [number, number];
  const end = today.slice(0, 7);
  while (`${y}-${String(m).padStart(2, '0')}` <= end) {
    const first = `${y}-${String(m).padStart(2, '0')}-01`;
    const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    out.push([first, last]);
    [y, m] = m === 12 ? [y + 1, 1] : [y, m + 1];
  }
  return out;
}

export interface ScotusCaseRow extends Record<string, unknown> {
  cluster_id: number;
  docket_id: number | null;
  case_name: string;
  case_name_full: string | null;
  docket_number: string | null;
  date_filed: string;
  date_argued: string | null;
  term: number;
  citations: string[];
  url: string;
  judges: string | null;
  opinion_types: string[];
  dissents: number;
  concurrences: number;
  per_curiam: boolean;
  syllabus: string | null;
  /** CourtListener opinion ids, to read the syllabus from the opinion text. */
  opinion_ids: number[];
  /** A corrected opinion published as its own cluster ("… Revisions: 7/01/26"). */
  revision: boolean;
}

const REVISION = /\s+Revisions?:.*$/i;

/** October Term year: decisions from October 2025 to September 2026 belong to OT2025. */
export function supremeCourtTerm(date: string): number {
  const [y, m] = date.split('-').map(Number) as [number, number];
  return m >= 10 ? y : y - 1;
}

export function scotusCaseRow(c: ClCluster): ScotusCaseRow {
  const types = c.opinions.map((o) => o.type ?? 'unknown');
  return {
    cluster_id: c.cluster_id,
    docket_id: c.docket_id ?? null,
    case_name: c.caseName.replace(REVISION, '').trim(),
    case_name_full: c.caseNameFull?.trim() || null,
    docket_number: c.docketNumber?.trim() || null,
    date_filed: c.dateFiled,
    date_argued: c.dateArgued ?? null,
    term: supremeCourtTerm(c.dateFiled),
    citations: c.citation ?? [],
    url: new URL(c.absolute_url, 'https://www.courtlistener.com').toString(),
    judges: c.judge?.trim() || null,
    opinion_types: types,
    // Counted only when listed separately; a "combined-opinion" document can hold dissents too.
    dissents: types.filter((t) => t === 'dissent').length,
    concurrences: types.filter((t) => t === 'concurrence-opinion' || t === 'in-part-opinion').length,
    per_curiam: c.opinions.some((o) => o.per_curiam),
    syllabus: c.syllabus?.trim() || null,
    opinion_ids: c.opinions.map((o) => o.id),
    revision: REVISION.test(c.caseName),
  };
}

/** Opinions to read the syllabus from: a combined or lead opinion first. */
export function syllabusOpinionId(ids: number[], types: string[]): number | null {
  const pick = types.findIndex((t) => t === 'combined-opinion' || t === 'lead-opinion');
  return ids[pick >= 0 ? pick : 0] ?? null;
}

/** HTML from CourtListener as text (its scraped opinions are usually one <pre> block). */
export function htmlText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'");
}

/** How many cases one run reads the opinion text for (one request each). */
const SYLLABI_PER_RUN = 80;

/**
 * Read each case's opinion text once (newest first) for the background of the
 * Court's syllabus and for who wrote what: the separate opinions and the syllabus
 * lineup (opinions.ts). The syllabus is null when there is none (most per curiam
 * orders) or the text is damaged. Recent decisions without a syllabus are read again
 * daily for a month, in case CourtListener adds the text later.
 */
export async function fillSyllabi(
  run: JobRun<ScotusCursor>,
  client: CourtListenerClient,
  /** Stop by this time (epoch ms); defaults to the run's deadline. */
  until: number = run.deadline,
): Promise<number> {
  const due = await run.sql<{ cluster_id: number; opinion_ids: number[]; opinion_types: string[] }[]>`
    select cluster_id, opinion_ids, opinion_types from public.scotus_cases
     where not revision and cardinality(opinion_ids) > 0
       and (opinions_checked_at is null
            or (syllabus_text is null
                and (syllabus_checked_at is null
                     or (date_filed > current_date - 30 and syllabus_checked_at < now() - interval '1 day'))))
     order by opinions_checked_at nulls first, date_filed desc
     limit ${SYLLABI_PER_RUN}`;
  let found = 0;
  for (const c of due) {
    if (run.outOfTime() || Date.now() > until) break;
    const id = syllabusOpinionId(c.opinion_ids, c.opinion_types);
    if (id === null) continue;
    let syllabus: string | null;
    let separate: SeparateOpinion[];
    try {
      const opinion = await client.opinionText(id);
      const text = opinion.plain_text?.trim() || htmlText(opinion.html_with_citations ?? '');
      syllabus = syllabusBackground(text);
      separate = separateOpinions(text);
      await run.sql`
        update public.scotus_cases set
          syllabus_text = coalesce(syllabus_text, ${syllabus}), syllabus_checked_at = now(),
          separate_opinions = ${run.sql.json(separate as never)},
          opinion_lineup = ${opinionLineup(text)}, opinions_checked_at = now()
         where cluster_id = ${c.cluster_id}`;
    } catch (error) {
      if (error instanceof BudgetExhaustedError) throw error;
      // One case's failure (an upstream error, text the database refuses) must not
      // stop the rest; it stays unchecked and is tried again next run.
      run.log('scotus: opinion text failed', { cluster: c.cluster_id, error: String(error) });
      continue;
    }
    if (syllabus || separate.length) {
      found++;
      run.rowsWritten++;
    }
  }
  run.log('scotus: opinion texts', { checked: due.length, found });
  return found;
}

async function hasOriginal(sql: JobRun<ScotusCursor>['sql'], row: ScotusCaseRow): Promise<boolean> {
  if (!row.docket_number) return false;
  const [hit] = await sql`
    select 1 from public.scotus_cases
     where not revision and term = ${row.term} and docket_number = ${row.docket_number} limit 1`;
  return Boolean(hit);
}

export async function syncSupremeCourt(
  run: JobRun<ScotusCursor>,
  options: { client: CourtListenerClient; now?: () => Date },
): Promise<ScotusCursor> {
  const now = options.now?.() ?? new Date();
  const today = now.toISOString().slice(0, 10);
  const cursor = { ...run.cursor };
  // Asking again while rate-limited can extend the block, so wait out what CourtListener asked for.
  // A few minutes' grace, so an hourly run that starts just before the pause ends isn't skipped.
  if (cursor.pausedUntil && Date.parse(cursor.pausedUntil) - PAUSE_GRACE_MS > now.getTime()) {
    run.log('scotus: paused by CourtListener rate limit', { until: cursor.pausedUntil });
    return cursor;
  }
  delete cursor.pausedUntil;
  const read = async (since: string, until?: string) => {
    let seen = 0;
    for await (const cluster of options.client.supremeCourtOpinions(since, until)) {
      seen++;
      const row = scotusCaseRow(cluster);
      if (row.revision && (await hasOriginal(run.sql, row))) continue;
      if (await upsertIfChanged(run.sql, 'public.scotus_cases', ['cluster_id'], row)) run.rowsWritten++;
      if (!cursor.newest || row.date_filed > cursor.newest) cursor.newest = row.date_filed;
    }
    // A revision stored before its original arrived gives way to it, unless people discuss it.
    const dropped = await run.sql`
      delete from public.scotus_cases r
       where r.revision
         and exists (select 1 from public.scotus_cases o
                      where not o.revision and o.term = r.term and o.docket_number = r.docket_number)
         and not exists (select 1 from private.kept_items k
                          where k.target_type = 'scotus_case' and k.target_id = r.cluster_id::text)
      returning 1`;
    run.rowsWritten += dropped.length;
    return seen;
  };
  try {
    if (!cursor.filledThrough || cursor.filledThrough < today) {
      // First load, a month at a time; the cursor records each finished month. Syllabi
      // for cases already loaded come first, for up to half the run, so they don't wait
      // for every month (a month can take most of a run, so they can't go after).
      await fillSyllabi(run, options.client, Date.now() + (run.deadline - Date.now()) / 2);
      for (const [first, last] of monthWindows(cursor.filledThrough ?? SCOTUS_SINCE, today)) {
        if (cursor.filledThrough && last <= cursor.filledThrough) continue;
        if (run.outOfTime()) return cursor;
        const seen = await read(first, last);
        run.log('scotus: month', { first, seen });
        cursor.filledThrough = last;
        // Save each month: a run cut off by the platform's wall-clock limit keeps its progress.
        await run.checkpoint(cursor);
      }
      await fillSyllabi(run, options.client);
      return cursor;
    }
    const since = new Date(Date.parse(cursor.newest ?? today) - 30 * 86_400_000).toISOString().slice(0, 10);
    const seen = await read(since);
    run.log('scotus', { since, seen, written: run.rowsWritten });
    await fillSyllabi(run, options.client);
    return cursor;
  } catch (error) {
    if (!(error instanceof BudgetExhaustedError)) throw error;
    if (error instanceof RateLimitedError) {
      const waitMs = Math.max(error.retryAfterMs ?? RATE_LIMIT_PAUSE_MS, RATE_LIMIT_PAUSE_MS);
      cursor.pausedUntil = new Date(now.getTime() + waitMs).toISOString();
      cursor.rateLimit = {
        at: now.toISOString(),
        retryAfterSeconds: error.retryAfterMs === null ? null : Math.round(error.retryAfterMs / 1000),
        url: error.url,
      };
      run.log('scotus: rate-limited by CourtListener', { ...cursor.rateLimit, pausedUntil: cursor.pausedUntil });
      return cursor;
    }
    run.log('scotus: budget exhausted', {});
    // Finished months stay recorded; the current one is read again next run.
    return cursor;
  }
}
