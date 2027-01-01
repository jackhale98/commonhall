/**
 * Turns the health check's list (scripts/check-health.ts, in HEALTH_FILE) into GitHub issues:
 * one per problem, closed when it is over. Exits 1 when a problem is new, or when there is no
 * list because the check itself failed, so the workflow fails (and GitHub emails) only then.
 *
 *   HEALTH_FILE=… GITHUB_TOKEN=… GITHUB_REPOSITORY=… RUN_URL=… npx tsx scripts/report-health.ts
 */
import { readFileSync } from 'node:fs';
import { healthIssueChanges, type HealthIssue, type HealthProblem } from '@civic/sync';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
};

async function main() {
  const problems = JSON.parse(readFileSync(env('HEALTH_FILE'), 'utf8')) as HealthProblem[];
  const api = `https://api.github.com/repos/${env('GITHUB_REPOSITORY')}/issues`;
  const github = async <T>(url: string, method = 'GET', body?: unknown): Promise<T> => {
    const response = await fetch(url, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${env('GITHUB_TOKEN')}`,
        'x-github-api-version': '2022-11-28',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`GitHub: HTTP ${response.status} for ${method} ${url}`);
    return (await response.json()) as T;
  };

  const open: HealthIssue[] = [];
  for (let page = 1; ; page++) {
    const batch = await github<(HealthIssue & { user: { login: string } | null })[]>(
      `${api}?state=open&per_page=100&page=${page}`,
    );
    // Only this workflow's own: anyone can write an issue with the same text.
    open.push(...batch.filter((i) => i.user?.login === 'github-actions[bot]'));
    if (batch.length < 100) break;
  }

  const changes = healthIssueChanges(problems, open, env('RUN_URL'));
  for (const issue of changes.open) {
    const { number } = await github<{ number: number }>(api, 'POST', issue);
    console.log(`New: #${number} ${issue.title}`);
  }
  for (const number of changes.close) {
    await github(`${api}/${number}`, 'PATCH', { state: 'closed', state_reason: 'completed' });
    console.log(`Over: closed #${number}`);
  }
  console.log(`${problems.length} problems, ${changes.open.length} new, ${changes.close.length} over.`);
  if (changes.open.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
