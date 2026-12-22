/**
 * State bill search: titles and numbers containing the words typed. Open States writes
 * a bill's number with a space ("H 1234", "HB 5283"), so "H1234", "h.1234" and
 * "HB 05283" are matched to that form too.
 */

/** "h1234" → "H 1234"; null when the text isn't a bill number. */
export function billNumber(text: string): string | null {
  const m = /^([a-z][a-z.\s]{0,9}?)[\s.-]*0*(\d{1,6})$/i.exec(text.trim());
  if (!m) return null;
  const type = m[1]!.replace(/[.\s]/g, '').toUpperCase();
  return type.length <= 6 ? `${type} ${m[2]}` : null;
}

/** The PostgREST `or` filter for a search, or null when there is nothing to search for. */
export function stateBillSearch(text: string): string | null {
  // Characters with a meaning in PostgREST filters or in patterns become spaces.
  const term = text
    .replace(/[*%_,()"\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!term) return null;
  const number = billNumber(term);
  // A bill number names one bill: "H 123" shouldn't bring up H 1230 to H 1239.
  return number
    ? `(title.ilike.*${term}*,identifier.ilike.${number})`
    : `(title.ilike.*${term}*,identifier.ilike.*${term}*)`;
}
