/**
 * What people's own data points at (CLAUDE.md rule 5): before a sync deletes something
 * people can follow or discuss, it keeps what is named here.
 */
import type { AnySql } from './db.ts';

/**
 * The ids of one target type that someone follows, that have a discussion, or that
 * someone asked to discuss, in Cloudflare or here (private.kept_items, migration 093). With
 * `ids`, only those among them.
 */
export async function keptTargets(sql: AnySql, targetType: string, ids?: string[]): Promise<Set<string>> {
  if (ids && ids.length === 0) return new Set();
  const rows = await sql<{ id: string }[]>`
    select distinct target_id as id from private.kept_items
     where target_type = ${targetType} ${ids ? sql`and target_id = any(${ids}::text[])` : sql``}`;
  return new Set(rows.map((r) => r.id));
}
