import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const id = (n: number) => `ocd-bill/00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

/** The module with a Worker address set (or not), and what it asked for. */
async function load(url: string, answer: (url: URL) => Response) {
  vi.resetModules();
  vi.stubEnv('PUBLIC_STATE_DATA_URL', url);
  const asked: URL[] = [];
  vi.stubGlobal('fetch', async (input: URL) => {
    asked.push(new URL(input));
    return answer(new URL(input));
  });
  return { data: await import('./state-data'), asked };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('state data', () => {
  it('asks for one page of a session and leaves out what is empty', async () => {
    const { data, asked } = await load('https://data.example/', () => json({ rows: [], total: 7 }));
    const page = await data.listStateBills({ state: 'MA', session: '194th', q: ' ', limit: 10, offset: 0 });
    expect(page.total).toBe(7);
    expect(asked[0]!.href).toBe('https://data.example/v1/state-bills?state=MA&session=194th&limit=10');
  });

  it('is empty, without a request, when no Worker is configured', async () => {
    const { data, asked } = await load('', () => json({}));
    expect(await data.listStateBills({ state: 'MA', session: '194th', limit: 10 })).toEqual({ rows: [], total: 0 });
    expect(await data.stateBillsByIds([id(1)])).toEqual([]);
    expect(await data.stateBillRecord(id(1))).toBeNull();
    expect((await data.stateLegislatorRecord('ocd-person/x')).votes).toEqual([]);
    expect(asked).toHaveLength(0);
  });

  it('reads many ids a hundred at a time, newest action first, skipping what is not a bill id', async () => {
    const { data, asked } = await load('https://data.example', (url) => {
      const ids = url.searchParams.get('ids')!.split(',');
      return json({ rows: [{ id: ids[0], latest_action_date: ids[0] === id(1) ? '2026-01-01' : '2026-02-01' }] });
    });
    const found = await data.stateBillsByIds([...Array.from({ length: 150 }, (_, i) => id(i + 1)), 'nonsense', id(1)]);
    expect(asked.map((u) => u.searchParams.get('ids')!.split(',').length)).toEqual([100, 50]);
    expect(found.map((b) => b.id)).toEqual([id(101), id(1)]);
  });

  it('asks once for a bill two parts of the page need, and again after a failure', async () => {
    let status = 400;
    const { data, asked } = await load('https://data.example', () => json({ bill: { id: id(1) } }, status));
    await expect(data.stateBillRecord(id(1))).rejects.toThrow(/Data Worker 400/);
    status = 200;
    await Promise.all([data.stateBillRecord(id(1)), data.stateBillRecord(id(1))]);
    expect(asked).toHaveLength(2);
  });

  it('waits as long as the Worker asks during a build, then gives up', async () => {
    let calls = 0;
    const { data } = await load('https://data.example', () =>
      ++calls < 3
        ? json({}, 429, { 'retry-after': '60' })
        : json({ rows: [{ state: 'MA', session: '194th', loaded: 1 }] }),
    );
    const counts = data.stateSessionCounts();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await counts).toHaveLength(1);

    const down = await load('https://data.example', () => json({ error: 'down' }, 503));
    const failed = expect(down.data.notableStateBills()).rejects.toThrow(/Data Worker 503/);
    await vi.advanceTimersByTimeAsync(10_000);
    await failed;
    expect(down.asked).toHaveLength(3);
  });
});
