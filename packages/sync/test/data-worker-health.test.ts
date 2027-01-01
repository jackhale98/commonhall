import { describe, expect, it } from 'vitest';
import { dataWorkerProblem, workerHealthProblem } from '../src/state/data-worker-health.ts';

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

describe('workerHealthProblem', () => {
  const health = (fetchImpl: () => Promise<Response>) => workerHealthProblem('https://accounts.example', fetchImpl);
  it('is quiet when the Worker says it is well, and otherwise says why', async () => {
    expect(await health(answer({ ok: true, cleanUp: true, signUp: true }))).toBeNull();
    expect((await health(answer({ ok: false, cleanUp: false, signUp: true }, 503)))?.problem).toContain('clean-up');
    expect((await health(answer({ ok: false, cleanUp: true, signUp: false }, 503)))?.problem).toContain('join');
    expect(await health(async () => new Response('<html>', { status: 522 }))).toMatchObject({ error: 'HTTP 522' });
    expect(await health(() => Promise.reject(new Error('no such host')))).toMatchObject({ error: 'no such host' });
  });
});
