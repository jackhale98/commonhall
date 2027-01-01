import { useEffect, useState } from 'preact/hooks';
import { parseBillId } from '@civic/congress-client/ids';
import { account, unfollow } from '../lib/auth';
import { matterLabel } from '../lib/cities';
import { billsByIds } from '../lib/congress-data';
import { billDisplayTitle, billNumberLabel } from '../lib/format';
import {
  billHref,
  discussionHref,
  href,
  localMatterHref,
  localOfficialHref,
  memberHref,
  stateBillFallbackHref,
  stateLegislatorHref,
} from '../lib/paths';
import { inList, select } from '../lib/rest';
import { stateBillsByIds } from '../lib/state-data';
import FollowPitch from './FollowPitch';
import Loader from './Loader';

interface Follow {
  target_type: 'bill' | 'member' | 'state_bill' | 'state_legislator' | 'local_matter' | 'local_official' | 'discussion';
  target_id: string;
}

interface BillRef {
  id: string;
  congress: number;
  bill_type: string;
  number: number;
  title: string;
  short_title: string | null;
}
interface MemberRef {
  bioguide_id: string;
  name: string;
  party: string | null;
  state: string | null;
}
interface LegislatorRef {
  id: string;
  name: string;
  state: string;
  party: string | null;
  chamber: string | null;
  district: string | null;
  openstates_url: string | null;
}

/** "Democratic · MA Senate, 2nd Suffolk": who a state legislator is, in one line. */
function legislatorDetail(l: LegislatorRef): string {
  const chamber = l.chamber === 'upper' ? 'Senate' : l.chamber === 'lower' ? 'House' : 'Legislature';
  const district = l.district ? (/^\d+$/.test(l.district) ? `District ${l.district}` : l.district) : '';
  return [l.party, `${l.state} ${chamber}${district ? `, ${district}` : ''}`].filter(Boolean).join(' · ');
}

interface Row extends Follow {
  label: string;
  detail?: string;
  link?: string;
}

const GROUPS: { type: Follow['target_type']; title: string }[] = [
  { type: 'bill', title: 'Bills' },
  { type: 'member', title: 'Members of Congress' },
  { type: 'state_bill', title: 'State bills' },
  { type: 'state_legislator', title: 'State legislators' },
  { type: 'local_matter', title: 'City council matters' },
  { type: 'local_official', title: 'City councilors' },
  { type: 'discussion', title: 'Discussions' },
];

const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map((r) => [r.id, r]));

export default function FollowingList() {
  const [state, setState] = useState<'loading' | 'signed-out' | 'ready' | 'error'>('loading');
  const [rows, setRows] = useState<Row[]>([]);
  const [failed, setFailed] = useState('');

  useEffect(() => {
    (async () => {
      const who = await account();
      if (!who) return setState('signed-out');
      const follows = who.follows
        .filter((f): f is typeof f & { type: Follow['target_type'] } => GROUPS.some((g) => g.type === f.type))
        .map((f): Follow => ({ target_type: f.type, target_id: f.id }));
      const ids = (type: Follow['target_type']) =>
        follows.filter((f) => f.target_type === type).map((f) => f.target_id);
      type Named = { id: string; [k: string]: unknown };
      // Names come from the public data; without them the list still shows, by id.
      const named = async <T,>(table: string, columns: string, type: Follow['target_type'], key = 'id') => {
        const wanted = ids(type);
        const out: T[] = [];
        for (let i = 0; i < wanted.length; i += 100)
          out.push(
            ...(await select<T>(table, { select: columns, [key]: inList(wanted.slice(i, i + 100)) }).catch(() => [])),
          );
        return out;
      };
      const [matters, officials, discussions, members, legislators, bills, stateBills] = await Promise.all([
        named<Named>('local_matters', 'id,file_number,matter_id,title', 'local_matter').then(byId),
        named<Named>('local_officials', 'id,name,seat', 'local_official').then(byId),
        named<Named>('published_discussions', 'id,title,status', 'discussion').then(byId),
        named<MemberRef>('members', 'bioguide_id,name,party,state', 'member', 'bioguide_id'),
        named<LegislatorRef>(
          'state_legislators',
          'id,name,state,party,chamber,district,openstates_url',
          'state_legislator',
        ),
        billsByIds(ids('bill')).catch(() => []),
        ids('state_bill').length ? stateBillsByIds(ids('state_bill')).catch(() => []) : [],
      ]);
      const billMap = new Map(bills.map((b) => [b.id, b as BillRef]));
      const memberMap = new Map(members.map((m) => [m.bioguide_id, m]));
      const stateBillMap = new Map(stateBills.map((b) => [b.id, b]));
      const legislatorMap = new Map(legislators.map((l) => [l.id, l]));
      setRows(
        follows.map((f) => {
          if (f.target_type === 'bill') {
            const b = billMap.get(f.target_id);
            const ref = parseBillId(f.target_id);
            return {
              ...f,
              label: b ? `${billNumberLabel(b)}: ${billDisplayTitle(b)}` : f.target_id,
              link: ref ? billHref(ref.congress, ref.type, ref.number) : undefined,
            };
          }
          if (f.target_type === 'member') {
            const m = memberMap.get(f.target_id);
            return {
              ...f,
              label: m?.name ?? f.target_id,
              detail: m ? `${m.party ?? ''}-${m.state ?? ''}` : undefined,
              link: memberHref(f.target_id),
            };
          }
          if (f.target_type === 'state_bill') {
            const b = stateBillMap.get(f.target_id);
            return {
              ...f,
              label: b ? `${b.state} ${b.identifier}: ${b.title}` : f.target_id,
              link: stateBillFallbackHref(f.target_id),
            };
          }
          if (f.target_type === 'local_matter') {
            const m = matters.get(f.target_id);
            return {
              ...f,
              label: m
                ? `${m.file_number ? `${matterLabel({ id: f.target_id, file_number: String(m.file_number), matter_id: Number(m.matter_id) })}: ` : ''}${String(m.title)}`
                : f.target_id,
              link: localMatterHref(f.target_id),
            };
          }
          if (f.target_type === 'local_official') {
            const o = officials.get(f.target_id);
            return {
              ...f,
              label: o ? String(o.name) : f.target_id,
              detail: o?.seat ? String(o.seat) : undefined,
              link: localOfficialHref(f.target_id),
            };
          }
          if (f.target_type === 'discussion') {
            const d = discussions.get(f.target_id);
            return {
              ...f,
              label: d ? String(d.title) : f.target_id,
              detail: d ? String(d.status) : undefined,
              link: discussionHref(f.target_id),
            };
          }
          const l = legislatorMap.get(f.target_id);
          return {
            ...f,
            label: l?.name ?? f.target_id,
            detail: l ? legislatorDetail(l) : undefined,
            link: stateLegislatorHref(f.target_id),
          };
        }),
      );
      setState('ready');
    })().catch(() => setState('error'));
  }, []);

  async function remove(row: Row) {
    setFailed('');
    try {
      await unfollow(row.target_type, row.target_id);
    } catch {
      return setFailed(`${row.label} is still on your list: that didn’t go through. Please try again.`);
    }
    setRows((prev) => prev.filter((r) => !(r.target_type === row.target_type && r.target_id === row.target_id)));
  }

  if (state === 'loading') return <Loader label="Loading what you follow" />;
  if (state === 'signed-out') {
    return <FollowPitch returnTo={href('following/')} />;
  }
  if (state === 'error') return <p class="notice error">Couldn’t load your follows.</p>;
  if (rows.length === 0) {
    return (
      <p class="muted">
        You aren’t following anything yet. Find a <a href={href('bills/')}>bill</a> or a{' '}
        <a href={href('members/')}>member of Congress</a> and press Follow.
      </p>
    );
  }

  return (
    <div>
      {failed && (
        <p class="notice error" role="alert">
          {failed}
        </p>
      )}
      {GROUPS.map((group) => {
        // By name: when each was followed isn’t kept.
        const list = rows
          .filter((r) => r.target_type === group.type)
          .sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true }));
        if (list.length === 0) return null;
        return (
          <section aria-labelledby={`g-${group.type}`}>
            <h2 id={`g-${group.type}`}>
              {group.title} <span class="muted">({list.length})</span>
            </h2>
            <ul class="list">
              {list.map((row) => (
                <li class="following-row">
                  <span>
                    {row.link ? <a href={row.link}>{row.label}</a> : row.label}
                    {row.detail && <span class="small muted"> · {row.detail}</span>}
                  </span>
                  <button type="button" onClick={() => remove(row)} aria-label={`Unfollow ${row.label}`}>
                    Unfollow
                  </button>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
