import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./config', () => ({
  STATE_DATA_URL: 'https://data.test',
  SUPABASE_URL: 'https://db.test',
  SUPABASE_ANON_KEY: 'k',
  hasSupabase: true,
}));
const { dataStatus } = await import('./data-status');

const row = (kind: 'job' | 'data', name: string, problem: string | null = null) => ({
  kind,
  name,
  label: name,
  last_ok: null,
  newest: null,
  problem,
});
const count = (source: string, held: number) => ({ source, held, expected: 10, counted_at: '2027-01-01T00:00:00Z' });

/** Answers by the last part of the address; a missing one fails. */
function answers(given: Record<string, unknown>) {
  vi.stubGlobal('fetch', async (url: URL | string) => {
    const name = new URL(url).pathname.split('/').pop()!;
    return name in given ? Response.json(given[name]) : new Response('down', { status: 400 });
  });
}
afterEach(() => vi.unstubAllGlobals());

describe('dataStatus', () => {
  const supabase = {
    data_status: [row('job', 'scotus'), row('job', 'state'), row('data', 'state-bills', 'nothing new')],
    data_coverage: [count('bills:119', 9), count('state-bills:MA', 1)],
  };
  const worker = {
    status: {
      status: [row('job', 'state', 'overdue'), row('data', 'state-bills')],
      coverage: [count('state-bills:MA', 10)],
    },
  };

  it('takes the word of the place where each job runs', async () => {
    answers({ ...supabase, ...worker });
    const { status, coverage } = dataStatus();
    expect((await status).map((r) => [r.name, r.problem])).toEqual([
      ['scotus', null],
      ['state', 'overdue'],
      ['state-bills', null],
    ]);
    expect((await coverage).map((r) => [r.source, r.held])).toEqual([
      ['bills:119', 9],
      ['state-bills:MA', 10],
    ]);
  });

  it('shows one side when the other fails, and fails only when both do', async () => {
    answers(supabase);
    expect(await dataStatus().status).toHaveLength(3);
    answers(worker);
    const live = dataStatus();
    expect(await live.status).toHaveLength(2);
    expect(await live.coverage).toHaveLength(1);
    answers({});
    const none = dataStatus();
    await expect(none.status).rejects.toThrow();
    await expect(none.coverage).rejects.toThrow();
  });
});
