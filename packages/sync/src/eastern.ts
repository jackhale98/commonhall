/**
 * The instant of a wall-clock time in Washington, Boston and the other cities we cover
 * ("2026-07-14", "17:30" or "17:30:00"), winter or summer.
 */
export function easternInstant(day: string, time: string): string {
  const guess = new Date(`${day}T${time.length === 5 ? `${time}:00` : time}Z`);
  // Read the UTC offset five hours on, which is within an hour of the true instant.
  const zone = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'shortOffset' })
    .formatToParts(new Date(guess.getTime() + 5 * 3_600_000))
    .find((p) => p.type === 'timeZoneName')?.value; // e.g. "GMT-4"
  const offset = Number(/GMT([+-]\d+)/.exec(zone ?? '')?.[1] ?? -5);
  return new Date(guess.getTime() - offset * 3_600_000).toISOString();
}
