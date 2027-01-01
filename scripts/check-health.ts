/**
 * The health check: prints private.sync_health() and exits 1 on a failure. In the "Sync
 * health" workflow, scripts/report-health.ts then opens an issue for each new problem.
 *
 * - Failures: a job or loader that failed, is overdue, died mid-run or never ran.
 * - Warnings: a dataset with nothing new for longer than usual (a quiet source, or a
 *   council in recess). Listed and annotated, but they don't fail the run, but
 *   each gets its issue.
 *
 * With STATE_DATA_URL it also asks the data Worker (public data in Cloudflare D1) whether it
 * answers, holds bills, is under its size limit and still cleans up, and how the jobs that run
 * on Cloudflare are doing (with STATE_DATA_TOKEN, also what each failed on); with ACCOUNTS_URL, the
 * accounts Worker the same and whether people can join. A problem there is a failure.
 *
 * With HEALTH_FILE it also writes the list there, for scripts/report-health.ts.
 *
 * Also prints failed function responses from the last hours (pg_net keeps about
 * six), for context.
 *
 *   SUPABASE_DB_URL=… STATE_DATA_URL=… ACCOUNTS_URL=… npx tsx scripts/check-health.ts
 */
import { appendFileSync, writeFileSync } from 'node:fs';
import { dataWorkerProblem, dataWorkerStatus, workerHealthProblem } from '@civic/sync';
import postgres from 'postgres';

async function main() {
  const url = process.env.SUPABASE_DB_URL;
  if (!url) throw new Error('Set SUPABASE_DB_URL');
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => undefined });
  try {
    const stored = await sql<
      { kind: string; name: string; label: string; runner: string | null; problem: string; error: string | null }[]
    >`select kind, name, label, runner, problem, error from private.sync_health()`;
    const dataUrl = process.env.STATE_DATA_URL;
    // Jobs that run on Cloudflare: their own word, not what Supabase still says about them.
    const there = dataUrl ? await dataWorkerStatus(dataUrl, process.env.STATE_DATA_TOKEN) : [];
    const problems = stored.filter((p) => !there.some((t) => t.kind === p.kind && t.name === p.name));
    for (const { kind, name, label, problem, error } of there)
      if (problem)
        problems.push({
          kind,
          name,
          label,
          runner: kind === 'job' ? 'Cloudflare: commonhall-sync' : null,
          problem,
          error: error ?? null,
        });
    const worker = dataUrl ? ((await dataWorkerProblem(dataUrl)) ?? (await workerHealthProblem(dataUrl))) : null;
    if (worker)
      problems.push({
        kind: 'job',
        name: 'data-worker',
        label: 'Data Worker (public data and discussions)',
        runner: 'Cloudflare',
        ...worker,
      });
    const accountsUrl = process.env.ACCOUNTS_URL;
    const accounts = accountsUrl ? await workerHealthProblem(accountsUrl) : null;
    if (accounts)
      problems.push({
        kind: 'job',
        name: 'accounts-worker',
        label: 'Accounts Worker (sign-in and follows)',
        runner: 'Cloudflare',
        ...accounts,
      });
    if (process.env.HEALTH_FILE) {
      const list = problems.map(({ kind, name, label, runner, problem }) => ({ kind, name, label, runner, problem }));
      writeFileSync(process.env.HEALTH_FILE, JSON.stringify(list));
    }
    const failed = await sql<{ status_code: number | null; n: number }[]>`
      select status_code, count(*)::int as n from net._http_response
       where status_code is null or status_code not between 200 and 299
       group by status_code order by n desc`.catch(() => []);
    if (failed.length) {
      console.log('Function responses that were not 2xx (pg_net, last few hours):');
      for (const f of failed) console.log(`  ${f.status_code ?? 'no response'}: ${f.n}`);
    }
    if (!problems.length) {
      console.log('All jobs and datasets are healthy.');
      return;
    }
    const failures = problems.filter((p) => p.kind === 'job');
    const warnings = problems.filter((p) => p.kind !== 'job');
    const line = (p: (typeof problems)[number]) =>
      `[${p.kind}] ${p.label} (${p.name}): ${p.problem}${p.runner ? ` — runs in ${p.runner}` : ''}`;
    if (failures.length) {
      console.log(`${failures.length} failure${failures.length === 1 ? '' : 's'}:`);
      for (const p of failures) {
        console.log(`- ${line(p)}`);
        if (p.error) console.log(`    ${p.error}`);
      }
    }
    if (warnings.length) {
      console.log(`${warnings.length} warning${warnings.length === 1 ? '' : 's'} (not failing the check):`);
      for (const p of warnings) {
        console.log(`- ${line(p)}`);
        // An annotation on the run, so warnings show without failing it.
        if (process.env.GITHUB_ACTIONS) console.log(`::warning title=${p.label}::${p.problem}`);
      }
    }
    // A GitHub Actions summary, so the failure email links straight to the list.
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        ['| Severity | Kind | What | Problem | Runs in |', '|---|---|---|---|---|']
          .concat(
            problems.map(
              (p) =>
                `| ${p.kind === 'job' ? 'failure' : 'warning'} | ${p.kind} | ${p.label} | ${p.problem} | ${p.runner ?? ''} |`,
            ),
          )
          .join('\n') + '\n',
      );
    }
    if (!failures.length) return;
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
