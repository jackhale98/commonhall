/**
 * One GitHub issue per health problem (docs/decisions.md §155): opened when the check first sees
 * it, closed when it is over. A check that only fails stays red while any problem lasts, and a
 * new one then looks like the old ones. Pure; scripts/report-health.ts talks to GitHub.
 */
export interface HealthProblem {
  /** 'job' for a failure, 'data' for a source with nothing new for longer than usual. */
  kind: string;
  name: string;
  label: string;
  runner: string | null;
  problem: string;
}

export interface HealthIssue {
  number: number;
  body: string | null;
}

const marker = (p: Pick<HealthProblem, 'kind' | 'name'>) => `<!-- sync-health ${p.kind}:${p.name} -->`;
const MARKER = /<!-- sync-health \S+ -->/;

/** What to open and close so the open issues match the problems. */
export function healthIssueChanges(problems: HealthProblem[], open: HealthIssue[], runUrl: string) {
  const known = new Map(
    open.flatMap((i) => {
      const mark = MARKER.exec(i.body ?? '')?.[0];
      return mark ? [[mark, i.number] as const] : [];
    }),
  );
  const current = new Set(problems.map(marker));
  return {
    open: problems
      .filter((p) => !known.has(marker(p)))
      .map((p) => ({
        title: `${p.label}: ${p.problem}`,
        body: [
          p.kind === 'job'
            ? 'A job or service that CommonHall depends on has a problem.'
            : 'A source has had nothing new for longer than usual. It may only be quiet: compare it with the source’s own site.',
          '',
          ...(p.runner ? [`Runs in: ${p.runner}`, ''] : []),
          `The error is in [the check that found it](${runUrl}). This issue closes by itself once the check finds it healthy.`,
          '',
          marker(p),
        ].join('\n'),
      })),
    close: [...known].filter(([mark]) => !current.has(mark)).map(([, number]) => number),
  };
}
