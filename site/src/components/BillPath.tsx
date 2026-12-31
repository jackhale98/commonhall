import type { JourneyStep, Place } from '@civic/congress-client/journey';
import { formatDate } from '../lib/format';

const LANES: { place: Place; label: string }[] = [
  { place: 'house', label: 'House' },
  { place: 'senate', label: 'Senate' },
  { place: 'president', label: 'President' },
];
const lane = (place: Place) => LANES.findIndex((l) => l.place === place);
/** On a phone the lanes are columns, a quarter of the width apart: House, President, Senate. */
const COLUMN: Record<Place, number> = { house: 0, president: 1, senate: 2 };

/**
 * A bill's way through Congress: one line that crosses between the House, the Senate and
 * the President (packages/congress-client/src/journey.ts picks the steps).
 */
export default function BillPath({ steps }: { steps: JourneyStep[] }) {
  const now = steps.findLastIndex((s) => s.state !== 'next');
  const finished = steps[now]?.label.startsWith('Law');
  const lanes = LANES.slice(0, steps.some((s) => s.place === 'president') ? 3 : 2);
  return (
    <div class="path" style={{ '--n': steps.length, '--lanes': lanes.length }}>
      <div class="path-lanes" aria-hidden="true">
        {lanes.map((l) => (
          <span>{l.label}</span>
        ))}
      </div>
      <ol class="path-steps" aria-label="The bill’s path through Congress">
        {steps.map((step, i) => {
          const state =
            step.state === 'next'
              ? 'step-todo path-next'
              : step.state === 'no'
                ? `path-no${i === now ? ' path-now' : ''}`
                : i === now && !finished
                  ? 'step-current path-now'
                  : 'step-done';
          return (
            <li
              class={state}
              style={{ '--i': i, '--y': lane(step.place), '--col': COLUMN[step.place] }}
              aria-current={i === now ? 'step' : undefined}
            >
              <span class="step-dot" aria-hidden="true" />
              <span class="visually-hidden">
                {step.state === 'next' ? 'Still to come: ' : ''}
                {LANES[lane(step.place)]!.label}:{' '}
              </span>
              {step.place === 'president' && (
                <span class="path-who" aria-hidden="true">
                  President
                </span>
              )}
              <b>{step.label}</b>
              {(step.detail || step.date) && (
                <small>
                  {step.detail && <span>{step.detail} </span>}
                  {step.date && <time datetime={step.date}>{formatDate(step.date)}</time>}
                </small>
              )}
            </li>
          );
        })}
      </ol>
      <Lines steps={steps} />
    </div>
  );
}

/** The line, drawn as borders so it needs no measuring and works without JavaScript. */
function Lines({ steps }: { steps: JourneyStep[] }) {
  return (
    <div class="path-lines" aria-hidden="true">
      {steps.slice(1).map((to, i) => {
        const from = steps[i]!;
        const [a, b] = [lane(from.place), lane(to.place)];
        const [ca, cb] = [COLUMN[from.place], COLUMN[to.place]];
        const next = to.state === 'next' ? ' is-next' : '';
        const style = {
          '--i': i,
          '--y': Math.min(a, b),
          '--d': Math.abs(a - b),
          '--col': Math.min(ca, cb),
          '--dx': Math.abs(ca - cb),
        };
        if (a === b) return <i class={`path-line flat${next}`} style={style} />;
        const way = `turn ${b > a ? 'down' : 'up'} ${cb > ca ? 'right' : 'left'}${next}`;
        return (
          <>
            <i class={`path-line a ${way}`} style={style} />
            <i class={`path-line b ${way}`} style={style} />
          </>
        );
      })}
    </div>
  );
}
