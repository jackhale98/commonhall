import { rejectedChanges, statusStepIndex, statusSteps, type BillStatus } from '@civic/congress-client/status';
import type { JourneyStep } from '@civic/congress-client/journey';
import BillPath from './BillPath';
import { formatDate, statusLabel } from '../lib/format';

interface Props {
  billType: string;
  status: BillStatus;
  latestAction?: string | null;
  latestDate?: string | null;
  /** The bill's path, once a chamber has passed it (billJourney); until then a plain line. */
  path?: JourneyStep[];
}

/**
 * Introduced → committee → passed one chamber → passed the other → president → law. When the
 * second chamber changed the bill, a step shows that both still have to agree on one text.
 */
export default function StatusTracker({ billType, status, latestAction, latestDate, path = [] }: Props) {
  const steps = statusSteps(billType, status);
  const current = statusStepIndex(billType, status);
  const vetoed = status === 'vetoed';
  // Law, or a resolution agreed to: every seat is filled, none is "now".
  const finished = status === 'law' || status === 'agreed';
  const twoVersions = status === 'resolving_differences';
  const rejected = twoVersions ? rejectedChanges(latestAction) : null;
  const law = !billType.toLowerCase().endsWith('conres');
  return (
    <div class="tracker">
      <p class="tracker-label">
        Status: <strong>{statusLabel(status)}</strong>
      </p>
      {path.length > 0 ? (
        <BillPath steps={path} />
      ) : (
        <ol class={`tracker-steps${steps.length > 6 ? ' tracker-long' : ''}`} aria-label="Progress through Congress">
          {steps.map((step, i) => {
            const state = i < current || finished ? 'done' : i === current ? 'current' : 'todo';
            return (
              <li class={`step step-${state}`} aria-current={i === current ? 'step' : undefined}>
                <span class="step-dot" aria-hidden="true" />
                <span class="step-name">
                  {step.label}
                  {i === current && vetoed ? ' (vetoed)' : ''}
                  {step.key === 'same_text' && rejected && <span class="step-note">{rejected} voted no</span>}
                  <span class="visually-hidden">
                    {state === 'done' ? ' (done)' : state === 'current' ? ' (current)' : ''}
                  </span>
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {twoVersions && (
        <p class="tracker-note">
          The House and Senate have each passed this, but not with the same text.{' '}
          {rejected && (
            <>
              The {rejected} voted down the {rejected === 'House' ? 'Senate' : 'House'}’s version on{' '}
              {formatDate(latestDate ?? null)}.{' '}
            </>
          )}
          {law ? 'It can’t go to the President until both agree on one text.' : 'Both still have to agree on one text.'}{' '}
          The title and summary on this page may describe different versions.
        </p>
      )}
    </div>
  );
}
