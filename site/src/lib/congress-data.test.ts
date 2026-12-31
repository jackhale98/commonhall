import { afterEach, describe, expect, it, vi } from 'vitest';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** The module with a Worker address set (or not), and what it asked for. */
async function load(url: string, answer: (url: URL) => Response) {
  vi.resetModules();
  vi.stubEnv('PUBLIC_STATE_DATA_URL', url);
  const asked: URL[] = [];
  vi.stubGlobal('fetch', async (input: URL) => {
    asked.push(new URL(input));
    return answer(new URL(input));
  });
  return { data: await import('./congress-data'), asked };
}
const W = 'https://data.example';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Congress data', () => {
  it('asks for a page of bills and leaves out what is empty', async () => {
    const { data, asked } = await load(W, () => json({ rows: [], total: 9 }));
    const page = await data.findBills({
      congress: 119,
      chamber: '',
      status: ['law', 'vetoed'],
      policy: '',
      q: ' tax ',
      limit: 25,
      offset: 0,
    });
    expect(page.total).toBe(9);
    expect(asked[0]!.href).toBe(`${W}/v1/bills?congress=119&q=tax&limit=25&status=law%2Cvetoed`);
  });

  it('asks for nothing when no bill is wanted, or no Worker is configured', async () => {
    const on = await load(W, () => json({ rows: [{}], total: 1 }));
    expect(await on.data.findBills({ congress: 119, ids: [], limit: 25 })).toEqual({ rows: [], total: 0 });
    expect(await on.data.billsByIds(['nonsense'])).toEqual([]);
    expect(await on.data.positionsOnBill('119-hr-1', [])).toEqual([]);
    expect(on.asked).toHaveLength(0);
    const off = await load('', () => json({}));
    expect(await off.data.allBills(119)).toEqual([]);
    expect(await off.data.wholeBill('119-hr-1')).toBeNull();
    expect((await off.data.memberStats(119)).votes).toEqual([]);
    expect(off.asked).toHaveLength(0);
  });

  it('reads a long list to its end, a page at a time', async () => {
    const all = Array.from({ length: 5 }, (_, i) => ({
      id: `119-hr-${i + 1}`,
      latest_action_date: `2026-01-0${i + 1}`,
    }));
    const { data, asked } = await load(W, (url) => {
      const after = url.searchParams.get('after');
      return json({ rows: all.filter((b) => !after || b.id > after).slice(0, 2), page: 2 });
    });
    expect((await data.allBills(119)).map((b) => b.id)).toEqual(all.map((b) => b.id).reverse());
    expect(asked.map((u) => u.searchParams.get('after'))).toEqual([null, '119-hr-2', '119-hr-4']);
  });

  it('reads many bills by id in several requests, newest first', async () => {
    const { data, asked } = await load(W, (url) =>
      json({
        rows: url.searchParams
          .get('ids')!
          .split(',')
          .map((id) => ({ id, latest_action_date: id === '119-s-7' ? '2026-12-01' : '2026-01-01' })),
        total: 0,
      }),
    );
    const ids = [...Array.from({ length: 95 }, (_, i) => `119-hr-${i + 1}`), '119-s-7', '119-s-7'];
    const found = await data.billsByIds(ids);
    expect(found).toHaveLength(96);
    expect(found[0]!.id).toBe('119-s-7');
    expect(asked).toHaveLength(2);
  });

  it('asks once for a bill two parts of the page need, and again after a failure', async () => {
    let ok = true;
    const { data, asked } = await load(W, () => (ok ? json({ bill: { id: 'x' } }) : json({}, 400)));
    await Promise.all([data.wholeBill('119-hr-1'), data.wholeBill('119-hr-1')]);
    expect(asked).toHaveLength(1);
    ok = false;
    await expect(data.wholeBill('119-hr-2')).rejects.toThrow(/Data Worker 400/);
    ok = true;
    expect(await data.wholeBill('119-hr-2')).toBeTruthy();
  });
});
