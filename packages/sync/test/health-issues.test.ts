import { describe, expect, it } from 'vitest';
import { healthIssueChanges, type HealthProblem } from '../src/health-issues.ts';

const problem = (name: string, kind = 'job'): HealthProblem => ({
  kind,
  name,
  label: name,
  runner: kind === 'job' ? `sync-${name}` : null,
  problem: 'last run failed',
});

describe('health issues', () => {
  it('opens one issue per new problem and closes it when it is over', () => {
    const first = healthIssueChanges(
      [problem('db-size'), problem('311:ma-boston', 'data')],
      [],
      'https://run.example/1',
    );
    expect(first.open.map((i) => i.title)).toEqual(['db-size: last run failed', '311:ma-boston: last run failed']);
    expect(first.open[0]!.body).toContain('https://run.example/1');

    // A problem that lasts is not new; one that joins it is.
    const open = first.open.map((i, n) => ({ number: n + 1, body: i.body }));
    const second = healthIssueChanges([problem('db-size'), problem('boston')], open, 'https://run.example/2');
    expect(second.open.map((i) => i.title)).toEqual(['boston: last run failed']);
    expect(second.close).toEqual([2]);
  });

  it('leaves other issues alone', () => {
    expect(
      healthIssueChanges(
        [],
        [
          { number: 7, body: 'A bug' },
          { number: 8, body: null },
        ],
        'https://x.example',
      ),
    ).toEqual({
      open: [],
      close: [],
    });
  });
});
