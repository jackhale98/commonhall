import type { D1Database } from '../../data/src/d1.ts';
import { Refusal, type Env } from './http.ts';

export const FOLLOW_TYPES = [
  'bill',
  'member',
  'state_bill',
  'state_legislator',
  'local_matter',
  'local_official',
  'discussion',
] as const;
export const MAX_FOLLOWS = 500;
const MAX_AT_ONCE = 50;

export interface Target {
  type: string;
  id: string;
}

/** Ids as the site writes them: "119-hr-1", "ocd-bill/…", "ma-boston:27491". */
const ID = /^[\w.:/-]{1,200}$/;

export function targets(value: unknown): Target[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_AT_ONCE)
    throw new Refusal(400, 'bad_request', `Send 1 to ${MAX_AT_ONCE} items.`);
  return value.map((v: unknown) => {
    const { type, id } = (v ?? {}) as Partial<Target>;
    if (!FOLLOW_TYPES.includes(type as (typeof FOLLOW_TYPES)[number]) || typeof id !== 'string' || !ID.test(id))
      throw new Refusal(400, 'bad_request', 'That can’t be followed.');
    return { type: type!, id };
  });
}

export async function listFollows(db: D1Database, accountId: string): Promise<Target[]> {
  const { results } = await db
    .prepare('select target_type as type, target_id as id from follows where account_id = ? order by 1, 2')
    .bind(accountId)
    .all<Target>();
  return results;
}

export async function follow(db: D1Database, accountId: string, list: Target[]): Promise<void> {
  // One statement that counts what is followed once. The limit is part of it, so requests
  // at once can't pass it.
  await db
    .prepare(
      `insert into follows (account_id, target_type, target_id)
       select distinct ?1, j.value ->> 'type', j.value ->> 'id'
         from json_each(?2) j
        where not exists (select 1 from follows f where f.account_id = ?1
                and f.target_type = j.value ->> 'type' and f.target_id = j.value ->> 'id')
        limit max(0, ?3 - (select count(*) from follows where account_id = ?1))`,
    )
    .bind(accountId, JSON.stringify(list), MAX_FOLLOWS)
    .run();
  const have = new Set((await listFollows(db, accountId)).map((t) => `${t.type} ${t.id}`));
  if (list.some((t) => !have.has(`${t.type} ${t.id}`)))
    throw new Refusal(409, 'too_many', `You can follow at most ${MAX_FOLLOWS} things.`);
}

export async function unfollow(db: D1Database, accountId: string, list: Target[]): Promise<void> {
  await db.batch(
    list.map((t) =>
      db
        .prepare('delete from follows where account_id = ? and target_type = ? and target_id = ?')
        .bind(accountId, t.type, t.id),
    ),
  );
}

const PAGE = 2000;

/**
 * Tell the data Worker everything anyone follows, as one list with nobody's name on it, so the
 * syncs don't delete it (CLAUDE.md rule 5). Discussions aren't synced. In pages, because D1
 * takes no value over 2 MB; what isn't named any more is dropped only after the last.
 */
export async function shareFollowed(env: Env): Promise<void> {
  const since = Date.now();
  let last: Target = { type: '', id: '' };
  for (;;) {
    const { results } = await env.DB.prepare(
      `select distinct target_type as type, target_id as id from follows
        where target_type <> 'discussion' and (target_type, target_id) > (?, ?) order by 1, 2 limit ?`,
    )
      .bind(last.type, last.id, PAGE)
      .all<Target>();
    if (results.length) await env.DISCUSSIONS.addFollowed(results);
    if (results.length < PAGE) break;
    last = results.at(-1)!;
  }
  await env.DISCUSSIONS.dropUnfollowed(since);
}
