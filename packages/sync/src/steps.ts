/**
 * Independent steps inside one job: a step that fails doesn't stop the ones after it,
 * and the job still ends as failed, so `runJob` records the error and the health check
 * sees it (CLAUDE.md rule 6).
 *
 *   const steps = new Steps(run.log);
 *   await steps.run('councilors', async () => { … });
 *   await steps.run('meetings', async () => { … });
 *   steps.finish();   // throws when any step failed
 *
 * Save the cursor (`run.checkpoint`) before `finish`: a failed job keeps the cursor of
 * its last checkpoint.
 */
import { BudgetExhaustedError } from '@civic/congress-client';
import type { JobRun } from './job.ts';

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** One or more steps of a job failed; the others ran. */
export class StepsFailedError extends Error {
  override name = 'StepsFailedError';
}

export class Steps {
  private readonly failures: { name: string; error: unknown }[] = [];

  constructor(private readonly log: JobRun['log'] = () => undefined) {}

  /**
   * Run one step; false when it failed. A used-up request budget is not a failure of the
   * step: it ends the run, so it is thrown on.
   */
  async run(name: string, step: () => Promise<unknown>): Promise<boolean> {
    try {
      await step();
      return true;
    } catch (error) {
      if (error instanceof BudgetExhaustedError) throw error;
      this.fail(name, error);
      return false;
    }
  }

  /** Record a failure found some other way (one unreadable page of many). */
  fail(name: string, error: unknown): void {
    this.failures.push({ name, error });
    this.log('step failed', { step: name, error: describe(error) });
  }

  get failed(): boolean {
    return this.failures.length > 0;
  }

  /** Throws when any step failed, naming each one. */
  finish(): void {
    if (this.failures.length === 0) return;
    throw new StepsFailedError(this.failures.map((f) => `${f.name}: ${describe(f.error)}`).join('; '), {
      cause: this.failures[0]!.error,
    });
  }
}
