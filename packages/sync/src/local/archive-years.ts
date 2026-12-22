/**
 * PrimeGov's archive is listed by year. A December meeting's results and minutes are
 * published into January, so a run early in the year reads last year's list as well.
 */

/** January and February: last year's meetings can still gain documents. */
const EARLY_MONTHS = 2;

/**
 * The archive years to list, oldest first: this year's, with last year's early in the
 * year or when `all` is set (a first load). `first` is the earliest year the archive holds.
 */
export function archiveYears(now: Date, options: { all?: boolean; first?: number } = {}): number[] {
  const year = now.getUTCFullYear();
  const early = now.getUTCMonth() < EARLY_MONTHS;
  const years = options.all || early ? [year - 1, year] : [year];
  return years.filter((y) => y >= (options.first ?? 0));
}
