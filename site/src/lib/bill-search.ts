/** Bill search returns its best matches up to this many; filters then narrow those. */
export const SEARCH_CAP = 200;

/**
 * The count line for a bill search. The database returns only the best SEARCH_CAP
 * matches, so say so whenever more may exist: at the cap, or once a filter has narrowed them.
 */
export function matchCount(total: number, narrowed: boolean): string {
  const bills = `${total.toLocaleString('en-US')} ${total === 1 ? 'bill' : 'bills'}`;
  if (narrowed) return `${bills} among the ${SEARCH_CAP} best matches for your words`;
  return total >= SEARCH_CAP ? `The ${SEARCH_CAP} best matches; add a word to narrow them` : `${bills} matching`;
}
