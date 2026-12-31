/**
 * Reads of the tables copied from Supabase (docs/decisions.md §149). /v1/t/<table> takes the
 * part of PostgREST's query language the site uses: select, order, limit, offset and
 * one filter per column. Table and column names come only from src/tables.ts and every value
 * is bound. /v1/local-matters is a city's council matters: filters, search, menu counts.
 */
import type { D1Database } from './d1.ts';
import { tableOf, type Kind, type Table } from './tables.ts';

type Row = Record<string, unknown>;

export const MAX_ROWS = 5000;
const MAX_LIST = 200;
const CONTROLS = ['select', 'order', 'limit', 'offset'];

export class QueryError extends Error {}

/** The parameters a table read uses, for its cache address. */
export const tableParams = (name: string): string[] => {
  const t = tableOf(name);
  return t ? [...CONTROLS, ...t.columns.keys()] : [];
};

function bound(value: string, kind: Kind): string | number {
  if (kind === 'bool') {
    if (value !== 'true' && value !== 'false') throw new QueryError('a yes-or-no column takes true or false');
    return value === 'true' ? 1 : 0;
  }
  if (kind === 'int' || kind === 'real') {
    const n = Number(value);
    if (value.trim() === '' || !Number.isFinite(n)) throw new QueryError('a number column takes a number');
    return n;
  }
  return value;
}

/** The values of a PostgREST list: (a,"b, c"). */
export function listValues(text: string): string[] {
  const inner = /^\((.*)\)$/s.exec(text)?.[1];
  if (inner === undefined) throw new QueryError('a list is written (a,b)');
  const out: string[] = [];
  const item = /\s*(?:"((?:[^"\\]|\\.)*)"|([^,"]*))\s*(,|$)/gsy;
  while (item.lastIndex < inner.length) {
    const m = item.exec(inner);
    if (!m) throw new QueryError('a list is written (a,b)');
    out.push(m[1] !== undefined ? m[1].replace(/\\(.)/gs, '$1') : m[2]!.trim());
    if (m[3] === '') break;
  }
  return out;
}

const COMPARE: Record<string, string> = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };

function condition(column: string, kind: Kind, filter: string): { sql: string; binds: (string | number)[] } {
  if (filter === 'is.null') return { sql: `${column} is null`, binds: [] };
  if (filter === 'not.is.null') return { sql: `${column} is not null`, binds: [] };
  const list = /^(not\.)?in\.(.*)$/s.exec(filter);
  if (list) {
    const values = listValues(list[2]!);
    if (values.length > MAX_LIST) throw new QueryError(`at most ${MAX_LIST} values in a list`);
    return {
      sql: `${column} ${list[1] ? 'not in' : 'in'} (select value from json_each(?))`,
      binds: [JSON.stringify(values.map((v) => bound(v, kind)))],
    };
  }
  const like = /^ilike\.(.*)$/s.exec(filter);
  if (like && kind === 'text') {
    const pattern = like[1]!.replace(/[\\%_]/g, '\\$&').replace(/\*+/g, '%');
    // D1's own limit.
    if (new TextEncoder().encode(pattern).length > 50) throw new QueryError('the pattern is too long');
    return { sql: `${column} like ? escape '\\'`, binds: [pattern] };
  }
  const simple = /^(eq|neq|gt|gte|lt|lte)\.(.*)$/s.exec(filter);
  if (simple && kind !== 'json') return { sql: `${column} ${COMPARE[simple[1]!]} ?`, binds: [bound(simple[2]!, kind)] };
  throw new QueryError(`${column}: that filter is not supported`);
}

/** "a.desc.nullslast,b": nulls where Postgres puts them, then the key, so pages never overlap. */
function ordering(t: Table, order: string | null): string {
  const parts: string[] = [];
  const used = new Set<string>();
  for (const part of order ? order.split(',') : []) {
    const m = /^(\w+)(?:\.(asc|desc))?(?:\.nulls(first|last))?$/.exec(part);
    if (!m || !t.columns.has(m[1]!)) throw new QueryError('order: a column, .asc or .desc, .nullsfirst or .nullslast');
    const way = m[2] ?? 'asc';
    // Capitals and lowercase together, as Postgres sorts names.
    const text = t.columns.get(m[1]!) === 'text' ? ' collate nocase' : '';
    parts.push(`${m[1]}${text} ${way} nulls ${m[3] ?? (way === 'desc' ? 'first' : 'last')}`);
    used.add(m[1]!);
  }
  parts.push(...t.key.filter((k) => !used.has(k)));
  return parts.join(', ');
}

function whole(url: URL, name: string, fallback: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new QueryError(`${name} must be a whole number`);
  return Math.min(n, max);
}

/** Lists, objects and yes-or-no values as they were in Supabase. */
function restore(t: Table, rows: Row[]): Row[] {
  for (const row of rows)
    for (const [column, value] of Object.entries(row)) {
      const kind = t.columns.get(column);
      if (value === null) continue;
      if (kind === 'bool') row[column] = value === 1;
      else if (kind === 'json') row[column] = JSON.parse(value as string);
    }
  return rows;
}

/** The rows a query asks for; null for an unknown table. */
export async function readTable(db: D1Database, name: string, url: URL): Promise<{ rows: Row[] } | null> {
  const t = tableOf(name);
  if (!t) return null;
  const asked = url.searchParams.get('select');
  const columns = asked ? asked.split(',').map((c) => c.trim()) : [...t.columns.keys()];
  const unknown = columns.find((c) => !t.columns.has(c));
  if (unknown !== undefined) throw new QueryError('select: a column this table does not have');
  const conditions: string[] = [];
  const binds: (string | number)[] = [];
  for (const [param, filter] of url.searchParams) {
    if (CONTROLS.includes(param)) continue;
    const kind = t.columns.get(param);
    // Ignoring it would answer with rows the caller meant to leave out.
    if (!kind) throw new QueryError('a filter on a column this table does not have');
    const c = condition(param, kind, filter);
    conditions.push(c.sql);
    binds.push(...c.binds);
  }
  const where = conditions.length > 0 ? ` where ${conditions.join(' and ')}` : '';
  const { results } = await db
    .prepare(
      `select ${[...new Set(columns)].join(', ')} from ${name}${where} ` +
        `order by ${ordering(t, url.searchParams.get('order'))} limit ? offset ?`,
    )
    .bind(...binds, whole(url, 'limit', 1000, MAX_ROWS), whole(url, 'offset', 0, 1_000_000))
    .all<Row>();
  return { rows: restore(t, results) };
}

export const MATTER_PARAMS = ['city', 'q', 'type', 'status', 'sponsor', 'exclude', 'limit', 'offset'];
const MATTER =
  'id, city, matter_id, file_number, title, type, status, body, intro_date, passed_date, legistar_url, latest_action_date, latest_action_text';
/** Words Postgres's English search leaves out, so "report on the budget" still finds "budget report". */
const COMMON = new Set(
  'a an and are as at be by for from has have in into is it its of on or that the this to was were will with'.split(
    ' ',
  ),
);
/** Longest search answer, as in Supabase. */
const SEARCH_CAP = 200;

/**
 * A city's council matters, newest action first; with words, the best matches first. The
 * counts are for the menus: types given the other filters, statuses given the type shown.
 */
export async function localMatters(db: D1Database, url: URL): Promise<unknown> {
  const param = (name: string) => url.searchParams.get(name)?.trim().slice(0, 200) || null;
  const city = param('city');
  if (!city) throw new QueryError('city is required');
  const [q, type, status, sponsor, exclude] = [
    param('q'),
    param('type'),
    param('status'),
    param('sponsor'),
    param('exclude'),
  ];
  const base = ['m.city = ?'];
  const binds: (string | number)[] = [city];
  if (sponsor) {
    base.push('m.id in (select matter_id from local_matter_sponsors where official_id = ?)');
    binds.push(sponsor);
  }
  let hits = '';
  let from = 'local_matters m';
  let order = 'm.latest_action_date desc nulls last, m.last_modified desc nulls first, m.id';
  let cap = -1;
  if (q) {
    cap = SEARCH_CAP;
    const docket = /^#?\s*(?:docket\s*#?\s*)?((?:\d{4}-)?\d{1,5})$/i.exec(q)?.[1];
    if (docket) {
      base.push(`(m.file_number = ? or m.file_number like '%-' || ?)`);
      binds.push(docket, docket.padStart(4, '0'));
      order = 'm.intro_date desc nulls last, m.id';
    } else {
      const words = q
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean)
        .slice(0, 12);
      const telling = words.filter((w) => !COMMON.has(w));
      const terms = telling.length > 0 ? telling : words;
      if (terms.length === 0) return { rows: [], total: 0, types: [], statuses: [] };
      hits =
        'hits as materialized (select rowid as seq, bm25(local_matters_fts, 10.0, 4.0) as score ' +
        'from local_matters_fts where local_matters_fts match ?), ';
      binds.unshift(terms.map((w) => `"${w}"*`).join(' AND '));
      from = 'hits join local_matters m on m.seq = hits.seq';
      order = 'hits.score, m.latest_action_date desc nulls last, m.id';
    }
  }
  // The search's cap comes before the menus' filters, so a menu never reaches past what is counted.
  const found = `with ${hits}found as (select m.*, row_number() over (order by ${order}) as place from ${from} where ${base.join(' and ')} order by place limit ${cap})`;
  const byType = type
    ? 'type = ?'
    : exclude
      ? '(type is null or type not in (select value from json_each(?)))'
      : 'true';
  const typeBinds = type ? [type] : exclude ? [JSON.stringify(exclude.split(','))] : [];
  const byStatus = status ? 'status = ?' : 'true';
  const statusBinds = status ? [status] : [];
  const both = [...binds, ...typeBinds, ...statusBinds];
  const [rows, total, types, statuses] = await db.batch([
    db
      .prepare(`${found} select ${MATTER} from found where ${byType} and ${byStatus} order by place limit ? offset ?`)
      .bind(...both, whole(url, 'limit', 10, 50), whole(url, 'offset', 0, 100_000)),
    db.prepare(`${found} select count(*) as n from found where ${byType} and ${byStatus}`).bind(...both),
    db
      .prepare(
        `${found} select type as value, count(*) as count from found where type is not null and ${byStatus} group by type order by count desc, type`,
      )
      .bind(...binds, ...statusBinds),
    db
      .prepare(
        `${found} select status as value, count(*) as count from found where status is not null and ${byType} group by status order by count desc, status`,
      )
      .bind(...binds, ...typeBinds),
  ]);
  return {
    rows: rows!.results,
    total: (total!.results[0] as { n: number }).n,
    types: types!.results,
    statuses: statuses!.results,
  };
}
