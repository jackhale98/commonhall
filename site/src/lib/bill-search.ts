/** Bill search returns at most this many, the best matches (as in workers/data). */
export const SEARCH_CAP = 200;

/**
 * The count line for a bill search, which says so at the cap, where more may exist. Filters
 * apply before the cap.
 */
export function matchCount(total: number): string {
  const bills = `${total.toLocaleString('en-US')} ${total === 1 ? 'bill' : 'bills'}`;
  return total >= SEARCH_CAP ? `The ${SEARCH_CAP} best matches; add a word to narrow them` : `${bills} matching`;
}
