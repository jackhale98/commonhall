/**
 * What people's own data points at (CLAUDE.md rule 5): before a sync deletes something
 * people can follow or discuss, it keeps what is named here.
 */
import type { AnySql } from './db.ts';

/**
 * The ids of one target type that someone follows, that have a discussion, or that
 * someone asked to discuss (signed in or not). With `ids`, only those among them.
 */
export async function keptTargets(sql: AnySql, targetType: string, ids?: string[]): Promise<Set<string>> {
  if (ids && ids.length === 0) return new Set();
  const only = (column: string) => (ids ? sql`and ${sql(column)} = any(${ids}::text[])` : sql``);
  const rows = await sql<{ id: string }[]>`
    select target_id as id from public.follows where target_type = ${targetType} ${only('target_id')}
    union select target_id from public.discussions where target_type = ${targetType} ${only('target_id')}
    union select target_id from public.discussion_requests where target_type = ${targetType} ${only('target_id')}
    union select target_id from public.discussion_requests_anon where target_type = ${targetType} ${only('target_id')}`;
  return new Set(rows.map((r) => r.id));
}
