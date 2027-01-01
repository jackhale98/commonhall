import type { FetchLike } from '@civic/congress-client';
import { describe, expect, it } from 'vitest';
import { dataWorkerProblem, dataWorkerStatus, workerHealthProblem } from '../src/state/data-worker-health.ts';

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

describe('dataWorkerStatus', () => {
  const rows = [{ kind: 'job', name: 'state', label: 'State bills', problem: 'overdue', error: 'why' }];

  it('asks for reasons only with the token, and has nothing to say when the Worker is down', async () => {
    const asked: [string, string | undefined, string | null][] = [];
    const answer: FetchLike = async (url, init) => {
      const request = new Request(url, init);
      asked.push([new URL(request.url).pathname, request.method, request.headers.get('authorization')]);
      return Response.json({ status: rows });
    };
    expect(await dataWorkerStatus('https://data.test/', undefined, answer)).toEqual(rows);
    expect(await dataWorkerStatus('https://data.test', 'secret', answer)).toEqual(rows);
    expect(asked).toEqual([
      ['/v1/status', 'GET', null],
      ['/v1/ingest/status', 'POST', 'Bearer secret'],
    ]);
    expect(await dataWorkerStatus('https://data.test', 'x', async () => new Response('', { status: 404 }))).toEqual([]);
    expect(await dataWorkerStatus('https://data.test', 'x', () => Promise.reject(new Error('down')))).toEqual([]);
  });
});
