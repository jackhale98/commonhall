import { useMemo, useState } from 'preact/hooks';
import { count } from '../lib/format';
import { href } from '../lib/paths';
import type { CommitteeCard } from './CommitteeExplorer';

const CHAMBERS = [
  { key: 'house', label: 'House' },
  { key: 'senate', label: 'Senate' },
  { key: 'joint', label: 'Joint' },
] as const;

type Sort = 'name' | 'meetings' | 'bills';
const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ’']/g, '');

/** Every committee, by chamber and A to Z, with its subcommittees folded under it. */
export default function CommitteeDirectory({ committees }: { committees: CommitteeCard[] }) {
  const [q, setQ] = useState('');
  const [chamber, setChamber] = useState('');
  const [sort, setSort] = useState<Sort>('name');
  // What the reader opened or shut, by code; a search opens the ones it finds something in.
  const [open, setOpen] = useState<Record<string, boolean>>({});

  const subsOf = useMemo(() => {
    const map = new Map<string, CommitteeCard[]>();
    for (const c of committees) if (c.parent) map.set(c.parent, [...(map.get(c.parent) ?? []), c]);
    for (const list of map.values()) list.sort((a, b) => a.short.localeCompare(b.short));
    return map;
  }, [committees]);

  const words = norm(q).split(/\s+/).filter(Boolean);
  const has = (c: CommitteeCard) => {
    const text = norm(`${c.name} ${c.chair ?? ''} ${c.ranking ?? ''}`);
    return words.every((w) => text.includes(w));
  };
  const hits = committees
    .filter((c) => !c.parent && (!chamber || c.chamber === chamber))
    .map((c) => {
      const subs = subsOf.get(c.code) ?? [];
      const own = has(c);
      const found = words.length ? subs.filter(has) : [];
      return { c, own, found, subs: found.length ? found : subs };
    })
    .filter((h) => h.own || h.found.length > 0)
    .sort((a, b) => (sort === 'name' ? 0 : b.c[sort] - a.c[sort]) || a.c.short.localeCompare(b.c.short));
  const total = hits.reduce((n, h) => n + (words.length ? Number(h.own) + h.found.length : 1), 0);

  if (committees.length === 0) return null;
  return (
    <section id="all-committees" class="committee-directory" aria-labelledby="cd-h">
      <h2 id="cd-h">
        Every committee <span class="muted">({total})</span>
      </h2>
      <div class="explorer-filters" role="search" aria-label="Committees">
        <div class="field">
          <label for="cd-q">Find a committee</label>
          <input
            id="cd-q"
            type="search"
            value={q}
            placeholder="Name, chair or ranking member"
            onInput={(e) => {
              setQ(e.currentTarget.value);
              setOpen({});
            }}
          />
        </div>
        <div class="field">
          <label for="cd-chamber">Chamber</label>
          <select id="cd-chamber" value={chamber} onChange={(e) => setChamber(e.currentTarget.value)}>
            <option value="">House, Senate and joint</option>
            {CHAMBERS.map((c) => (
              <option value={c.key}>{c.label}</option>
            ))}
          </select>
        </div>
        <div class="field">
          <label for="cd-sort">Order</label>
          <select id="cd-sort" value={sort} onChange={(e) => setSort(e.currentTarget.value as Sort)}>
            <option value="name">A to Z</option>
            <option value="meetings">Most meetings</option>
            <option value="bills">Most bills</option>
          </select>
        </div>
      </div>
      <p class="visually-hidden" role="status">
        {words.length > 0 && count(total, 'committee')}
      </p>
      {hits.length === 0 && (
        <p class="muted">
          No committee matches.{' '}
          <button
            type="button"
            class="link-button"
            onClick={() => {
              setQ('');
              setChamber('');
            }}
          >
            Show them all
          </button>
        </p>
      )}
      {CHAMBERS.map(({ key, label }) => {
        const list = hits.filter((h) => h.c.chamber === key);
        if (list.length === 0) return null;
        return (
          <section aria-labelledby={`cd-${key}-h`}>
            <div class="directory-head">
              <h3 id={`cd-${key}-h`}>{label}</h3>
              <span aria-hidden="true">Chair</span>
              <span aria-hidden="true">Meetings</span>
              <span aria-hidden="true">Bills</span>
            </div>
            <ul class="directory-list">
              {list.map(({ c, found, subs }) => (
                <li key={c.code}>
                  <div class="directory-row">
                    <a class="directory-name" href={href(`committees/${c.code}/`)}>
                      {c.short}
                    </a>
                    <span class="directory-chair">{c.chair ?? <span class="muted">No chair listed</span>}</span>
                    <span class="directory-n">
                      {c.meetings.toLocaleString()} <span>{c.meetings === 1 ? 'meeting' : 'meetings'}</span>
                    </span>
                    <span class="directory-n">
                      {c.bills.toLocaleString()} <span>{c.bills === 1 ? 'bill' : 'bills'}</span>
                    </span>
                  </div>
                  {subs.length > 0 && (
                    <details
                      open={open[c.code] ?? found.length > 0}
                      onToggle={(e) => {
                        const now = e.currentTarget.open;
                        setOpen((o) => ((o[c.code] ?? found.length > 0) === now ? o : { ...o, [c.code]: now }));
                      }}
                    >
                      <summary>
                        {found.length > 0
                          ? count(found.length, 'matching subcommittee')
                          : count(subs.length, 'subcommittee')}
                      </summary>
                      <ul class="directory-subs">
                        {subs.map((s) => (
                          <li key={s.code}>
                            <a href={href(`committees/${s.code}/`)}>{s.short}</a>
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </section>
  );
}
