import type { D1Database } from './d1.ts';

/** Discussions as maintainers write them. The checks are the ones Supabase's table made. */
export interface Discussion {
  id: string;
  title: string;
  prompt: string;
  jurisdiction: string;
  district: number | null;
  target_type: string | null;
  target_id: string | null;
  status: 'draft' | 'open' | 'closed';
  residency_required: boolean;
  opens_at: string | null;
  closes_at: string | null;
}

export type Saved = { ok: true } | { ok: false; message: string };

const TARGET_TYPES = [
  'bill',
  'state_bill',
  'local_matter',
  'executive_order',
  'scotus_case',
  'capital_project',
  'state_order',
  'state_court_case',
];
const STATUSES = ['draft', 'open', 'closed'];
const COLUMNS =
  'id, title, prompt, jurisdiction, district, target_type, target_id, status, residency_required, opens_at, closes_at, created_at';

/** What the caller sent as a discussion, or what is wrong with it. */
export function checkDiscussion(input: unknown): Discussion | string {
  const d = (input ?? {}) as Record<string, unknown>;
  const text = (v: unknown, min: number, max: number): v is string =>
    typeof v === 'string' && v.length >= min && v.length <= max;
  const none = (v: unknown) => v === null || v === undefined || v === '';
  if (!text(d.id, 3, 60) || !/^[a-z0-9][a-z0-9-]*$/.test(d.id))
    return 'The id must be 3 to 60 lowercase letters, numbers and hyphens.';
  if (!text(d.title, 3, 200)) return 'The title must be 3 to 200 characters.';
  if (!text(d.prompt, 10, 2000)) return 'The prompt must be 10 to 2,000 characters.';
  if (!text(d.jurisdiction, 2, 60) || !/^(federal|[a-z]{2}|[a-z]{2}-[a-z-]+)$/.test(d.jurisdiction))
    return 'Choose a jurisdiction.';
  const city = /^[a-z]{2}-/.test(d.jurisdiction);
  const district = none(d.district) ? null : d.district;
  if (district !== null && (!city || !Number.isInteger(district) || Number(district) < 1 || Number(district) > 99))
    return 'Only a city’s discussion can have a council district.';
  if (none(d.target_type) !== none(d.target_id)) return 'Give both what it is about and that item’s id.';
  if (!none(d.target_type) && !TARGET_TYPES.includes(String(d.target_type))) return 'Choose what it is about.';
  if (!none(d.target_id) && !text(d.target_id, 1, 200)) return 'That item id is too long.';
  if (!STATUSES.includes(String(d.status))) return 'Choose a status.';
  const dates: (string | null)[] = [];
  for (const v of [d.opens_at, d.closes_at]) {
    if (none(v)) dates.push(null);
    else if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) dates.push(new Date(v).toISOString());
    else return 'That date can’t be read.';
  }
  const [opens, closes] = dates as [string | null, string | null];
  if (opens && closes && closes <= opens) return 'It has to close after it opens.';
  return {
    id: d.id,
    title: d.title,
    prompt: d.prompt,
    jurisdiction: d.jurisdiction,
    district: district as number | null,
    target_type: none(d.target_type) ? null : String(d.target_type),
    target_id: none(d.target_id) ? null : String(d.target_id),
    status: d.status as Discussion['status'],
    residency_required: d.residency_required === true,
    opens_at: opens,
    closes_at: closes,
  };
}

/** Add a discussion (`create`), or change one. */
export async function saveDiscussion(db: D1Database, input: unknown, create: boolean): Promise<Saved> {
  const d = checkDiscussion(input);
  if (typeof d === 'string') return { ok: false, message: d };
  const at = new Date().toISOString();
  const values = [
    d.title,
    d.prompt,
    d.jurisdiction,
    d.district,
    d.target_type,
    d.target_id,
    d.status,
    d.residency_required ? 1 : 0,
    d.opens_at,
    d.closes_at,
    at,
    d.id,
  ];
  const { meta } = create
    ? await db
        .prepare(
          `insert into discussions (title, prompt, jurisdiction, district, target_type, target_id, status,
                                    residency_required, opens_at, closes_at, updated_at, id, created_at)
           values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?11) on conflict (id) do nothing`,
        )
        .bind(...values)
        .run()
    : await db
        .prepare(
          `update discussions set title = ?, prompt = ?, jurisdiction = ?, district = ?, target_type = ?, target_id = ?,
                  status = ?, residency_required = ?, opens_at = ?, closes_at = ?, updated_at = ? where id = ?`,
        )
        .bind(...values)
        .run();
  if (meta?.changes) return { ok: true };
  return {
    ok: false,
    message: create ? 'A discussion with that id already exists.' : 'That discussion doesn’t exist.',
  };
}

/** Take a discussion down for good. False if there was none. A finished one is closed instead. */
export async function removeDiscussion(db: D1Database, id: string): Promise<boolean> {
  const { meta } = await db.prepare('delete from discussions where id = ?').bind(id).run();
  return Boolean(meta?.changes);
}

/** Every discussion, drafts too, newest first: for the maintainers' page only. */
export async function allDiscussions(db: D1Database): Promise<(Discussion & { created_at: string })[]> {
  const { results } = await db
    .prepare(`select ${COLUMNS} from discussions order by created_at desc, id limit 1000`)
    .all<Omit<Discussion, 'residency_required'> & { residency_required: number; created_at: string }>();
  return results.map((r) => ({ ...r, residency_required: r.residency_required === 1 }));
}
