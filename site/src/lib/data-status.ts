/**
 * How the update jobs and datasets are doing. Each job reports where it runs: most still in
 * Supabase (public.data_status and public.data_coverage), those that have moved in the data
 * Worker (docs/decisions.md §157), whose word goes first. The counts are apart because
 * Supabase's take seconds when nobody has asked lately.
 */
import { get, hasDataWorker } from './data-worker';
import type { CoverageRow, StatusRow } from './freshness';
import { rpc } from './rest';

interface Moved {
  status: StatusRow[];
  coverage: CoverageRow[];
}

/** One side failing leaves the other's rows; both failing is an error. */
async function merge<T>(here: Promise<T[] | null>, there: Promise<T[] | null>, key: (row: T) => string): Promise<T[]> {
  const [a, b] = await Promise.allSettled([here, there]);
  if (a.status === 'rejected' && b.status === 'rejected') throw a.reason;
  const moved = (b.status === 'fulfilled' && b.value) || [];
  const names = new Set(moved.map(key));
  return [...((a.status === 'fulfilled' && a.value) || []).filter((row) => !names.has(key(row))), ...moved];
}

/** `ask` calls a Supabase function (the build tries more than once). */
export function dataStatus(ask: <T>(fn: string) => Promise<T | null> = (fn) => rpc(fn, {})): {
  status: Promise<StatusRow[]>;
  coverage: Promise<CoverageRow[]>;
} {
  const there: Promise<Moved | null> = hasDataWorker ? get<Moved>('/v1/status') : Promise.resolve(null);
  const part = <K extends keyof Moved>(k: K) => there.then((m) => m?.[k] ?? null);
  return {
    status: merge<StatusRow>(ask('data_status'), part('status'), (r) => `${r.kind}:${r.name}`),
    coverage: merge<CoverageRow>(ask('data_coverage'), part('coverage'), (r) => r.source),
  };
}
