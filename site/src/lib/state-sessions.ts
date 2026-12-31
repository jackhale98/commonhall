/** Which legislative sessions a state's bills can be read from, and which one a page opens on. */
import type { StateSessionCount } from './state-data';
import type { StateSession } from './state-people';

export interface SessionChoice {
  /** Open States' identifier, as stored with each bill ("194th"). */
  id: string;
  /** "194th General Court (2025–2026)" */
  label: string;
  loaded: number;
}

/**
 * A session's name with its years, unless the name already says them. New York's two-year
 * session is named "2025 Regular Session", so the last year has to be there too.
 */
export function sessionLabel(id: string, session?: StateSession): string {
  const name = session?.name || id;
  const start = session?.start_date?.slice(0, 4);
  const end = session?.end_date?.slice(0, 4) ?? start;
  if (!start || !end) return name;
  const says = (year: string) => new RegExp(`((^|\\D)${year}|[-–]${year.slice(2)})(\\D|$)`).test(name);
  if (says(start) && says(end)) return name;
  return `${name} (${end === start ? start : `${start}–${end}`})`;
}

/**
 * Each state's sessions with bills on file, latest start first, so the first is the one
 * a page opens on. A session appears once it has a bill: until the new one does, pages
 * stay on the last. One we have no dates for goes after those we do.
 */
export function sessionChoices(
  counts: StateSessionCount[],
  sessions: Map<string, StateSession[]>,
): Map<string, SessionChoice[]> {
  const out = new Map<string, (SessionChoice & { start: string })[]>();
  for (const c of counts) {
    if (c.loaded === 0) continue;
    const session = sessions.get(c.state)?.find((s) => s.identifier === c.session);
    const list = out.get(c.state) ?? [];
    list.push({
      id: c.session,
      label: sessionLabel(c.session, session),
      loaded: c.loaded,
      start: session?.start_date ?? '',
    });
    out.set(c.state, list);
  }
  return new Map(
    [...out].map(([state, list]) => [
      state,
      list
        .sort((a, b) => b.start.localeCompare(a.start) || b.id.localeCompare(a.id))
        .map(({ id, label, loaded }) => ({ id, label, loaded })),
    ]),
  );
}
