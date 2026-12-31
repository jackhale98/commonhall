import { safeUrl } from '@civic/congress-client/safe-url';
import { committeeTrail, type CommitteeRef } from '../lib/committees';
import { formatDateTime } from '../lib/format';
import { KIND_FILL, type MeetingKind } from '../lib/meetings';
import { href } from '../lib/paths';

export interface MeetingRow {
  id: string;
  date: string | null;
  title: string | null;
  kind: MeetingKind;
  type: string | null;
  status: string | null;
  location: string | null;
  committees: string[];
  committeeNames: string[];
  witnesses: string[];
  video: string | null;
  url: string;
}

interface Props {
  m: MeetingRow;
  /** Committees with a page here, by code, so each name links to its page. */
  known?: ReadonlyMap<string, CommitteeRef>;
  /** The committee whose page this is on: only its subcommittees are named. */
  within?: string;
}

/** One hearing or markup in a list. */
export default function MeetingItem({ m, known, within }: Props) {
  // "House Judiciary › Immigration", each part a link. A committee with no page keeps its plain name.
  const trails = m.committees
    .map((code, i) => {
      const trail = known ? committeeTrail(code, known) : [];
      return trail.length ? trail : [{ code: '', label: m.committeeNames[i] ?? '' }];
    })
    .map((trail) => trail.filter((part) => part.label && part.code !== within))
    .filter((trail) => trail.length > 0);
  const off = /cancel|postpon/i.test(m.status ?? '');
  return (
    <li class={off ? 'meeting is-off' : 'meeting'}>
      <p class="meta">
        <span class={`swatch ${KIND_FILL[m.kind]}`} aria-hidden="true" />
        {m.type ?? 'Meeting'} · {formatDateTime(m.date)}
        {m.status && m.status !== 'Scheduled' && <span class="chip">{m.status}</span>}
      </p>
      <p class="meeting-title">
        <a href={safeUrl(m.url) ?? undefined} rel="noopener">
          {m.title ?? 'Committee meeting'}
        </a>
      </p>
      <p class="small muted">
        {trails.map((trail, i) => (
          <>
            {i > 0 && ', '}
            {trail.map((part, n) => (
              <>
                {n > 0 && ' › '}
                {part.code ? <a href={href(`committees/${part.code}/`)}>{part.label}</a> : part.label}
              </>
            ))}
          </>
        ))}
        {trails.length > 0 && m.location && ' · '}
        {m.location}
        {m.witnesses.length > 0 && (
          <>
            {' '}
            · {m.witnesses.length} witness{m.witnesses.length > 1 ? 'es' : ''}
          </>
        )}
        {m.video && (
          <>
            {' '}
            ·{' '}
            <a href={safeUrl(m.video) ?? undefined} rel="noopener">
              Video
            </a>
          </>
        )}
      </p>
    </li>
  );
}
