/**
 * Communications, reports and petitions filed like bills ("A communication from the
 * Treasurer…", "Monthly report of…", "…FY26 Audited Financial Statements"): left out
 * of a state's latest bills (Overview and Bills tab) until the reader searches. The data
 * Worker marks them as they are stored (workers/data/src/ingest.ts), so changing this
 * pattern needs the marks of stored bills worked out again.
 */
export const STATE_BILL_FILLER =
  /^(an? |the )?(communication|message|letter|petition of|report)\b|\b(weekly|monthly|quarterly|annual) report|\breport$|\bfinancial statements\b/i;
