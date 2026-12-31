/**
 * A state bill's number as typed in a search. Open States writes it with a space
 * ("H 1234", "HB 5283"), so "H1234", "h.1234" and "HB 05283" are matched to that form
 * too. Used by the data Worker's search (workers/data/src/read.ts).
 */

/** "h1234" → "H 1234"; null when the text isn't a bill number. */
export function billNumber(text: string): string | null {
  const m = /^([a-z][a-z.\s]{0,9}?)[\s.-]*0*(\d{1,6})$/i.exec(text.trim());
  if (!m) return null;
  const type = m[1]!.replace(/[.\s]/g, '').toUpperCase();
  return type.length <= 6 ? `${type} ${m[2]}` : null;
}
