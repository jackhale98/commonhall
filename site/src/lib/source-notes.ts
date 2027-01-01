/**
 * Refreshes every DataFreshness note on the page from the database: one request for each of
 * public.data_status and public.data_coverage, kept for five minutes in this tab so
 * browsing from page to page doesn't repeat them. The counts take seconds when nobody has
 * asked lately, so the dates are shown without waiting for them. The note keeps its build-time text
 * when the database can't be reached.
 */
import { noteState, noteText, type CoverageRow } from './freshness';
import { rpc } from './rest';
import type { StatusRow } from './status';

const CACHE_KEY = 'source-notes';
const CACHE_MS = 5 * 60_000;

interface Snapshot {
  at: number;
  status: StatusRow[];
  coverage: CoverageRow[] | null;
}

function cached(): Snapshot | null {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    const snap = raw ? (JSON.parse(raw) as Snapshot) : null;
    return snap && Date.now() - snap.at < CACHE_MS ? snap : null;
  } catch {
    return null;
  }
}

function keep(snap: Snapshot): void {
  try {
    sessionStorage.setItem(CACHE_KEY, JSON.stringify(snap));
  } catch {
    // Storage unavailable (private mode): fetch again on the next page.
  }
}

let started = false;

export async function refreshSourceNotes(): Promise<void> {
  if (started) return;
  started = true;
  const notes = [...document.querySelectorAll<HTMLElement>('.source-note[data-jobs]')];
  if (!notes.length) return;
  const hit = cached();
  if (hit) return show(notes, hit);
  const counts = rpc<CoverageRow[]>('data_coverage', {}).catch(() => null);
  try {
    const status = (await rpc<StatusRow[]>('data_status', {})) ?? [];
    if (!status.length) return;
    const snap = { at: Date.now(), status };
    show(notes, { ...snap, coverage: null });
    const full = { ...snap, coverage: (await counts) ?? [] };
    keep(full);
    show(notes, full);
  } catch {
    // The database can't be reached: the notes keep their build-time text.
  }
}

/** Writes the notes; without the counts yet, a "Still loading" line stays as the build wrote it. */
function show(notes: HTMLElement[], snap: Snapshot): void {
  const now = new Date();
  for (const note of notes) {
    const { jobs = '', source = '', what = 'records', coverage, dataset, record } = note.dataset;
    const state = noteState(snap.status, snap.coverage ?? [], jobs.split(' ').filter(Boolean), coverage, now, dataset);
    const text = noteText(state, source, what, now, true, record);
    const loading = note.querySelector<HTMLElement>('.source-loading');
    const fresh = note.querySelector<HTMLElement>('.source-fresh');
    const newest = note.querySelector<HTMLElement>('.source-newest');
    const status = note.querySelector<HTMLElement>('.source-status');
    if (loading && snap.coverage) {
      loading.textContent = text.loading ?? '';
      loading.hidden = !text.loading;
    }
    if (fresh) {
      fresh.textContent = text.fresh;
      if (text.exact) fresh.title = text.exact;
    }
    if (newest) {
      newest.textContent = text.newest ?? '';
      newest.hidden = !text.newest;
      newest.classList.toggle('is-quiet', text.quiet);
    }
    if (status) status.hidden = !text.delayed && !text.quiet;
    note.classList.toggle('is-delayed', text.delayed);
  }
}
