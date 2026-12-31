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
  return { discussions: await env.DISCUSSIONS.list() };
}

/** Publishing speaks for the site, so it takes a passkey used in the last few minutes. */
export async function saveDiscussion(env: Env, session: Session, body: Record<string, unknown>) {
  requireMaintainer(session);
  requireTrust(session);
  const create = body.create === true;
  const id = String((body.discussion as { id?: unknown } | null | undefined)?.id ?? '').slice(0, 100);
  // Logged first: if the log can't be written, nothing is published. So it has refused saves too.
  await env.DB.prepare('insert into maintainer_log (at, account_id, action, discussion_id) values (?, ?, ?, ?)')
    .bind(now(), session.accountId, create ? 'create' : 'change', id)
    .run();
  const saved = await env.DISCUSSIONS.save(body.discussion, create);
  if (!saved.ok) throw new Refusal(400, 'bad_request', saved.message);
  return {};
}
