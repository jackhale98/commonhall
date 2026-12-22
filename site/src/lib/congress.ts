/** Which Congress the site shows. */
import { congressesToSync } from '@civic/congress-client/ids';

/** A new Congress is shown once it has this much loaded; before that its pages would be all but empty. */
export const NEW_CONGRESS_BILLS = 500;
export const NEW_CONGRESS_VOTES = 10;

/**
 * The Congress in session, except that for its first two months a new one waits until it
 * has enough bills and roll calls to show, and the one before stays up. `loaded` says
 * whether a table holds at least `atLeast` rows of a Congress; it is asked only in those
 * two months. Bills of the new Congress can be opened by address and followed meanwhile.
 */
export async function shownCongress(
  now: Date,
  loaded: (table: 'bills' | 'votes', congress: number, atLeast: number) => Promise<boolean>,
): Promise<{ shown: number; upcoming: number | null }> {
  const [current, previous] = congressesToSync(now) as [number, number?];
  if (previous === undefined) return { shown: current, upcoming: null };
  const ready =
    (await loaded('bills', current, NEW_CONGRESS_BILLS)) && (await loaded('votes', current, NEW_CONGRESS_VOTES));
  return ready ? { shown: current, upcoming: null } : { shown: previous, upcoming: current };
}
