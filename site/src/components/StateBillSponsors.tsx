import { useEffect, useState } from 'preact/hooks';
import { stateLegislatorHref } from '../lib/paths';
import { stateBillRecord, type StateBillSponsor } from '../lib/state-data';

const FIRST = 8;

/** A state bill's sponsors, lead sponsor first, each linked to their page. Read live, so it fills in as bills resync. */
export default function StateBillSponsors({ billId }: { billId: string }) {
  const [rows, setRows] = useState<StateBillSponsor[]>([]);
  const [all, setAll] = useState(false);

  useEffect(() => {
    stateBillRecord(billId)
      .then((record) => setRows(record?.sponsors ?? []))
      .catch(() => undefined);
  }, [billId]);

  const cosponsors = rows.filter((r) => !r.is_primary);
  if (cosponsors.length === 0) return null;
  const name = (r: StateBillSponsor) =>
    r.person_id ? <a href={stateLegislatorHref(r.person_id)}>{r.name}</a> : r.name;
  const shown = all ? cosponsors : cosponsors.slice(0, FIRST);
  return (
    <p class="meta bill-cosponsors">
      Co-sponsors ({cosponsors.length}):{' '}
      {shown.map((r, i) => (
        <>
          {i > 0 && ', '}
          {name(r)}
        </>
      ))}
      {cosponsors.length > FIRST && (
        <>
          {' '}
          <button type="button" class="link-button" onClick={() => setAll(!all)}>
            {all ? 'Show fewer' : `and ${cosponsors.length - FIRST} more`}
          </button>
        </>
      )}
    </p>
  );
}
