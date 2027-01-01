import { Refusal, type Env } from './http.ts';
import { now, requireTrust, type Session } from './sessions.ts';

/**
 * What maintainers may do: write discussions. The check is here, where the session is; the
 * data Worker keeps the discussions and checks what is in them.
 */
function requireMaintainer(session: Session): void {
  // Read from the account on every request, so taking it away works at once.
  if (!session.maintainer) throw new Refusal(403, 'not_maintainer', 'This page is for maintainers.');
}

export async function listDiscussions(env: Env, session: Session) {
  requireMaintainer(session);
  const [discussions, requests, { results }] = await Promise.all([
    env.DISCUSSIONS.list(),
    env.DISCUSSIONS.requested(),
    env.DB.prepare(
      "select target_id, count(*) as n from follows where target_type = 'discussion' group by target_id",
    ).all<{ target_id: string; n: number }>(),
  ]);
  // How many follow each, never who, so a maintainer knows before deleting one.
  const followers = new Map(results.map((r) => [r.target_id, r.n]));
  return { discussions: discussions.map((d) => ({ ...d, followers: followers.get(d.id) ?? 0 })), requests };
}

/** Written first: if the log can't be written, nothing changes. So it has refused saves too. */
async function log(env: Env, session: Session, action: 'create' | 'change' | 'delete', id: string): Promise<void> {
  await env.DB.prepare('insert into maintainer_log (at, account_id, action, discussion_id) values (?, ?, ?, ?)')
    .bind(now(), session.accountId, action, id)
    .run();
}

/** Publishing speaks for the site, so it takes a passkey used in the last few minutes. */
export async function saveDiscussion(env: Env, session: Session, body: Record<string, unknown>) {
  requireMaintainer(session);
  requireTrust(session);
  const create = body.create === true;
  const id = String((body.discussion as { id?: unknown } | null | undefined)?.id ?? '').slice(0, 100);
  await log(env, session, create ? 'create' : 'change', id);
  const saved = await env.DISCUSSIONS.save(body.discussion, create);
  if (!saved.ok) throw new Refusal(400, 'bad_request', saved.message);
  return {};
}

/** Delete a discussion, and the follows of it, which would otherwise point at nothing. */
export async function deleteDiscussion(env: Env, session: Session, body: Record<string, unknown>) {
  requireMaintainer(session);
  requireTrust(session);
  const id = body.id;
  if (typeof id !== 'string' || !/^[a-z0-9-]{1,100}$/.test(id))
    throw new Refusal(400, 'bad_request', 'Which discussion?');
  await log(env, session, 'delete', id);
  const removed = await env.DISCUSSIONS.remove(id);
  // Even if it was already gone, so a delete that stopped halfway can be finished by trying again.
  await env.DB.prepare("delete from follows where target_type = 'discussion' and target_id = ?").bind(id).run();
  if (!removed) throw new Refusal(400, 'bad_request', 'That discussion doesn’t exist.');
  return {};
}

/** Take an item off the list of what people asked to discuss. Nothing public changes, so no passkey again. */
export async function clearRequests(env: Env, session: Session, body: Record<string, unknown>) {
  requireMaintainer(session);
  const { type, id, until } = body;
  if (typeof type !== 'string' || typeof id !== 'string' || !Number.isInteger(until))
    throw new Refusal(400, 'bad_request', 'Which request?');
  const removed = await env.DISCUSSIONS.clearRequests(type, id, until as number);
  if (!removed) throw new Refusal(400, 'bad_request', 'Nobody is asking for that any more.');
  return {};
}
