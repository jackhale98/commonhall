import { statusStepIndex, statusSteps, type BillStatus } from '@civic/congress-client/status';
import { statusLabel } from '../lib/format';

/** Where a bill stands, in one line: a seat per step (amber where it is now) and the words. */
export default function BillSeats({ billType, status }: { billType: string; status: string }) {
  // A bill that is law (or a resolution agreed to) has every seat filled.
  const current = statusStepIndex(billType, status as BillStatus) + (status === 'law' || status === 'agreed' ? 1 : 0);
  return (
    <p class="bill-stage">
      <span class="bill-seats" aria-hidden="true">
        {statusSteps(billType, status).map((_, i) => (
          <i class={i < current ? 'on' : i === current ? 'now' : undefined} />
        ))}
      </span>
      <span class="status-chip">{statusLabel(status as BillStatus)}</span>
    </p>
  );
}
