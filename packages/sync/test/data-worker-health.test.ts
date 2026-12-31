import { describe, expect, it } from 'vitest';
import { dataWorkerProblem } from '../src/state/data-worker-health.ts';

const answer =
  (body: unknown, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status });
const rows = [{ state: 'MA', session: '194th', loaded: 19473 }];
const check = (fetchImpl: () => Promise<Response>) => dataWorkerProblem('https://data.example/', fetchImpl);

describe('dataWorkerProblem', () => {
  it('is quiet when the Worker answers with bills', async () => {
    expect(await check(answer({ rows, bytes: 175_000_000 }))).toBeNull();
    // A Worker from before the size was reported.
    expect(await check(answer({ rows }))).toBeNull();
  });
  it('fails when it is down, unreachable or empty', async () => {
    expect(await check(answer({}, 503))).toMatchObject({ error: 'HTTP 503' });
    expect(await check(() => Promise.reject(new Error('connect timeout')))).toMatchObject({ error: 'connect timeout' });
    expect(await check(answer({ rows: [] }))).toMatchObject({ problem: 'holds no state bills' });
  });
  it('fails above the size warning', async () => {
    expect((await check(answer({ rows, bytes: 1_600_000_000 })))?.problem).toContain('1600 MB');
  });
});
