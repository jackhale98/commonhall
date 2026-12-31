import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { billJourney, type JourneyStep } from '@civic/congress-client/journey';
import type { BillStatus } from '@civic/congress-client/status';
import { formatDate } from '../lib/format';
import { select } from '../lib/rest';
import type { BillAction } from '../lib/types';
import ActionTimeline from './ActionTimeline';
import StatusTracker from './StatusTracker';

type Action = Pick<BillAction, 'seq' | 'action_date' | 'text' | 'chamber' | 'source_system'>;

interface Live {
  status: BillStatus;
  latest_action_date: string | null;
  latest_action_text: string | null;
  actions: Action[];
}

interface Props extends Live {
  billId: string;
  billType: string;
  /** Render only the tracker and latest action (the timeline lives elsewhere on the page). */
  part: 'summary' | 'timeline';
  /**
   * Timeline: how many actions the build had. The build's timeline comes as the
   * children (static HTML), not as `actions`, so the actions aren't in the page twice
   * (once as HTML, once as the island's props).
   */
  builtActions?: number;
  /** Summary: the bill's path as built (billJourney), so the actions aren't in the page again. */
  path?: JourneyStep[];
  children?: ComponentChildren;
}

type Current = Omit<Live, 'actions'>;

/** One read of the bill's current status per page, shared by both islands (same module). */
const current = new Map<string, Promise<Current | null>>();
const currentBill = (id: string) => {
  if (!current.has(id))
    current.set(
      id,
      select<Current>('bills', { id: `eq.${id}`, select: 'status,latest_action_date,latest_action_text' }).then(
        (rows) => rows[0] ?? null,
      ),
    );
  return current.get(id)!;
};

/** The actions as they are now, read once for both islands. */
const newActions = new Map<string, Promise<Action[]>>();
const currentActions = (id: string) => {
  if (!newActions.has(id))
    newActions.set(
      id,
      select<Action>('bill_actions', {
        bill_id: `eq.${id}`,
        select: 'seq,action_date,text,chamber,source_system',
        order: 'seq.asc',
      }),
    );
  return newActions.get(id)!;
};

/**
 * The live parts of a prerendered bill page. Renders the build-time values (so
 * the page works without JavaScript), then fetches the current status once. The
 * actions, for the path and the timeline, are read again only when there is a newer one.
 */
export default function BillLive(props: Props) {
  const [live, setLive] = useState<Live>(props);
  const [checked, setChecked] = useState<'idle' | 'fresh' | 'error'>('idle');
  /** Actions read from the database because the build's are out of date (for the path and the timeline). */
  const [fresh, setFresh] = useState<Action[] | null>(null);
  const built = props.builtActions ?? props.actions.length;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const row = await currentBill(props.billId);
        if (cancelled || !row) return;
        const newer = (row.latest_action_date ?? '') > (props.latest_action_date ?? '');
        const stale = newer || (props.part === 'timeline' && built === 0);
        const actions = stale ? await currentActions(props.billId) : null;
        if (cancelled) return;
        setLive((prev) => ({ ...prev, ...row, actions: actions ?? prev.actions }));
        if (actions) setFresh(actions);
        setChecked('fresh');
      } catch {
        if (!cancelled) setChecked('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [props.billId, props.part]);

  if (props.part === 'timeline')
    return fresh || !props.children ? <ActionTimeline actions={fresh ?? live.actions} /> : <>{props.children}</>;

  return (
    <div class="bill-live">
      <StatusTracker
        billType={props.billType}
        status={live.status}
        latestAction={live.latest_action_text}
        latestDate={live.latest_action_date}
        path={fresh ? billJourney(props.billType, live.status, fresh) : props.path}
      />
      {live.latest_action_text && (
        <div class="latest-action" aria-live="polite">
          <h2 class="h-small">Latest action</h2>
          <p>
            <time datetime={live.latest_action_date ?? undefined}>{formatDate(live.latest_action_date)}</time>:{' '}
            {live.latest_action_text}
          </p>
        </div>
      )}
      {checked === 'error' && <p class="small muted">Couldn’t check for updates; showing data from the last build.</p>}
    </div>
  );
}
