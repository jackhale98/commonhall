import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { accountUrl, getClient, getSession, isAdmin } from '../lib/auth';
import { CITIES, CITY_LIST } from '../lib/cities';
import { OPEN_PARTICIPATION, hasSupabase } from '../lib/config';
import {
  findStateBill,
  jurisdictionOf,
  namesOf,
  saveProblem,
  suggestId,
  targetFromLink,
  targetKey,
  type Named,
  type Target,
} from '../lib/discussion-admin';
import { DISCUSSION_COLUMNS, closesAt, easternDay, jurisdictionLabel, opensAt, targetHref } from '../lib/discussions';
import { count, formatDate, stateName } from '../lib/format';
import { discussionHref, href } from '../lib/paths';
import { DISCUSSION_STATES } from '../lib/states';
import type { Discussion, DiscussionTargetType } from '../lib/types';
import Loader from './Loader';

interface RequestRow {
  target_type: DiscussionTargetType;
  target_id: string;
  requests: number;
  latest: string;
}

type Draft = Omit<Discussion, 'created_at'>;

const EMPTY: Draft = {
  id: '',
  title: '',
  prompt: '',
  jurisdiction: CITY_LIST[0]!.key,
  district: null,
  target_type: null,
  target_id: null,
  status: 'draft',
  residency_required: true,
  opens_at: null,
  closes_at: null,
};

const GROUPS: { status: Discussion['status']; title: string; note: string }[] = [
  { status: 'open', title: 'Open', note: 'Anyone can find these and take part.' },
  { status: 'draft', title: 'Drafts', note: 'Only maintainers can see these.' },
  { status: 'closed', title: 'Closed', note: 'Anyone can read the results. Nobody can vote or write.' },
];

const targetOf = (d: Pick<Discussion, 'target_type' | 'target_id'>): Target | null =>
  d.target_type && d.target_id ? { type: d.target_type, id: d.target_id } : null;

/** What to do in Pol.is before a draft opens. */
function PolisSteps() {
  return (
    <ol class="admin-steps">
      <li>Sign in to Pol.is in this browser, then view the draft. That creates its conversation in your account.</li>
      <li>In Pol.is, turn on strict moderation, so nothing shows until you approve it.</li>
      <li>Add 6 to 10 starting statements, a few for each side.</li>
      <li>Come back here and press Open.</li>
    </ol>
  );
}

/** A question that takes the place of a row's buttons until it is answered. */
function Confirm(props: {
  title: string;
  yes: string;
  danger?: boolean;
  busy: boolean;
  onYes: () => void;
  onNo: () => void;
  children: ComponentChildren;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  return (
    <div
      class={`admin-confirm${props.danger ? ' danger' : ''}`}
      role="group"
      aria-label={props.title}
      tabIndex={-1}
      ref={box}
      onKeyDown={(e) => e.key === 'Escape' && !props.busy && props.onNo()}
    >
      <p>
        <strong>{props.title}</strong>
      </p>
      {props.children}
      <div class="cluster">
        <button type="button" class={props.danger ? 'danger' : 'primary'} disabled={props.busy} onClick={props.onYes}>
          {props.yes}
        </button>
        <button type="button" disabled={props.busy} onClick={props.onNo}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Maintainers create, open, close and delete discussions here. RLS enforces who may write. */
export default function AdminDiscussions() {
  const [state, setState] = useState<'loading' | 'signed-out' | 'denied' | 'ready' | 'error'>('loading');
  const [rows, setRows] = useState<Discussion[]>([]);
  const [requests, setRequests] = useState<RequestRow[]>([]);
  const [followers, setFollowers] = useState<Map<string, number> | null>(null);
  const [names, setNames] = useState<Map<string, Named>>(new Map());
  // The form is shut until it is asked for. `editing` is the id being changed, null for a new one.
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ id: string; about: 'open' | 'delete' | 'requests' } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; bad?: boolean } | null>(null);
  const status = useRef<HTMLParagraphElement>(null);

  const refresh = async () => {
    const client = await getClient();
    const [list, summary, follows] = await Promise.all([
      client.from('discussions').select(DISCUSSION_COLUMNS).order('created_at', { ascending: false }),
      client.rpc('discussion_request_summary'),
      client.rpc('discussion_follower_counts'),
    ]);
    if (list.error) throw list.error;
    const discussions = (list.data ?? []) as Discussion[];
    const asked = (summary.data ?? []) as RequestRow[];
    setRows(discussions);
    setRequests(asked);
    setFollowers(
      follows.error
        ? null
        : new Map(
            ((follows.data ?? []) as { discussion_id: string; followers: number }[]).map((f) => [
              f.discussion_id,
              f.followers,
            ]),
          ),
    );
    const targets = [
      ...discussions.map(targetOf).filter((t): t is Target => t !== null),
      ...asked.map((r) => ({ type: r.target_type, id: r.target_id })),
    ];
    // Names are a help, not a need: the lists show first and fill in.
    void namesOf(client, targets).then(setNames);
  };

  useEffect(() => {
    if (!hasSupabase) return setState('denied');
    (async () => {
      if (!(await getSession())) return setState('signed-out');
      if (!(await isAdmin())) return setState('denied');
      await refresh();
      setState('ready');
    })().catch(() => setState('error'));
  }, []);

  if (state === 'loading') return <Loader label="Loading discussions" />;
  if (state === 'signed-out') {
    return (
      <p class="notice">
        <a href={accountUrl(window.location.pathname)}>Sign in</a> with a maintainer account.
      </p>
    );
  }
  if (state === 'denied') return <p class="notice">This page is for maintainers. Ask the site owner for access.</p>;
  if (state === 'error') return <p class="notice error">Couldn’t load discussions. Reload to try again.</p>;

  const say = (text: string, bad = false) => {
    setMessage({ text, bad });
    // After the lists redraw, so the message is on screen wherever the button was.
    requestAnimationFrame(() => {
      status.current?.scrollIntoView({ block: 'center' });
      status.current?.focus({ preventScroll: true });
    });
  };

  /** Run one change, then reload the lists. RLS drops a change quietly, so count what came back. */
  const change = async (
    work: (client: Awaited<ReturnType<typeof getClient>>) => PromiseLike<{ data: unknown; error: unknown }>,
    done: string,
  ): Promise<boolean> => {
    setBusy(true);
    setMessage(null);
    try {
      const { data, error } = await work(await getClient());
      if (error) {
        say(saveProblem(error as { code?: string; message?: string }), true);
        return false;
      }
      if (!Array.isArray(data) || data.length === 0) {
        say('Nothing changed. It may already be gone, or you may need to sign in again.', true);
        await refresh().catch(() => undefined);
        return false;
      }
      setAsking(null);
      await refresh().catch(() => undefined);
      say(done);
      return true;
    } catch {
      say('That didn’t go through. Check your connection and try again.', true);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const setStatus = (d: Discussion, next: Discussion['status']) =>
    change(
      (client) => client.from('discussions').update({ status: next }).eq('id', d.id).select('id'),
      next === 'open' ? `“${d.title}” is open.` : `“${d.title}” is closed. The results stay readable.`,
    );

  const remove = (d: Discussion) =>
    change(
      (client) => client.from('discussions').delete().eq('id', d.id).select('id'),
      `Deleted “${d.title}”. ${
        d.status === 'draft'
          ? 'Nobody else had seen it.'
          : 'Its page says so now. The site search drops it at the next nightly rebuild.'
      }`,
    ).then((ok) => {
      if (ok && editing === d.id) close();
    });

  /** Clear the requests for one item, up to the newest one shown here. */
  const clearRequests = (r: RequestRow) =>
    change(
      (client) =>
        client
          .rpc('clear_discussion_requests', {
            p_target_type: r.target_type,
            p_target_id: r.target_id,
            p_until: r.latest,
          })
          .then(({ data, error }) => ({ data: data ? [data] : [], error })),
      `Removed ${names.get(targetKey({ type: r.target_type, id: r.target_id }))?.label ?? r.target_id} from the list. It comes back if someone asks again.`,
    );

  const startNew = (t: Target | null = null) => {
    setMessage(null);
    setAsking(null);
    setEditing(null);
    setDraft({
      ...EMPTY,
      target_type: t?.type ?? null,
      target_id: t?.id ?? null,
      jurisdiction: t
        ? (jurisdictionOf(t) ?? names.get(targetKey(t))?.state ?? EMPTY.jurisdiction)
        : EMPTY.jurisdiction,
    });
  };
  const edit = (d: Discussion) => {
    setMessage(null);
    setAsking(null);
    setEditing(d.id);
    setDraft({ ...d });
  };
  const close = () => {
    setDraft(null);
    setEditing(null);
  };

  const save = async (d: Draft) => {
    const row = {
      ...d,
      district: CITIES[d.jurisdiction] ? d.district : null,
      opens_at: d.opens_at || null,
      closes_at: d.closes_at || null,
    };
    const ok = await change(
      (client) =>
        editing
          ? client.from('discussions').update(row).eq('id', editing).select('id')
          : client.from('discussions').insert(row).select('id'),
      editing
        ? `Saved “${d.title}”.${d.status === 'draft' ? '' : ' The discussion’s own page shows the new wording after the next nightly rebuild.'}`
        : `Saved “${d.title}” as a draft. Set it up in Pol.is, then open it.`,
    );
    if (ok) close();
  };

  // A request is covered once any discussion (draft, open or closed) exists for its item.
  const byTarget = new Map(rows.filter((d) => d.target_type).map((d) => [`${d.target_type}:${d.target_id}`, d]));
  const waiting = requests.filter((r) => !byTarget.has(`${r.target_type}:${r.target_id}`));
  const covered = requests
    .map((r) => ({ r, d: byTarget.get(`${r.target_type}:${r.target_id}`) }))
    .filter((x): x is { r: RequestRow; d: Discussion } => Boolean(x.d));
  const requestCount = (d: Discussion) =>
    requests.find((r) => r.target_type === d.target_type && r.target_id === d.target_id)?.requests ?? 0;
  const itemLink = (t: Target) => {
    const name = names.get(targetKey(t));
    return (
      <a href={targetHref(t.type, t.id) ?? '#'}>
        {name?.label ?? t.id}
        {name?.title && `: ${name.title}`}
      </a>
    );
  };

  const row = (d: Discussion) => {
    const target = targetOf(d);
    const following = followers?.get(d.id) ?? 0;
    const facts = [
      jurisdictionLabel(d),
      `created ${formatDate(d.created_at)}`,
      following > 0 && count(following, 'follower'),
      requestCount(d) > 0 && count(requestCount(d), 'request'),
      d.opens_at && new Date(d.opens_at) > new Date() && `takes votes from ${formatDate(easternDay(d.opens_at))}`,
      d.closes_at && d.status !== 'closed' && `stops taking votes after ${formatDate(easternDay(d.closes_at))}`,
    ].filter(Boolean);
    const ask = asking?.id === d.id ? asking.about : null;
    return (
      <li key={d.id}>
        <div class="admin-row">
          <div class="admin-what">
            <p class="admin-title">{d.title}</p>
            <p class="small muted">{facts.join(' · ')}</p>
            {target && <p class="small admin-about">About {itemLink(target)}</p>}
          </div>
          <div class="admin-acts">
            <a
              class="button"
              href={d.status === 'draft' ? href(`discussion/?id=${d.id}`) : discussionHref(d.id)}
              aria-label={`View ${d.title}`}
            >
              View
            </a>
            <button type="button" disabled={busy} aria-label={`Edit ${d.title}`} onClick={() => edit(d)}>
              Edit
            </button>
            {d.status === 'open' ? (
              <button
                type="button"
                disabled={busy}
                aria-label={`Close ${d.title}`}
                onClick={() => setStatus(d, 'closed')}
              >
                Close
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                aria-label={`${d.status === 'draft' ? 'Open' : 'Reopen'} ${d.title}`}
                aria-expanded={ask === 'open'}
                onClick={() => setAsking({ id: d.id, about: 'open' })}
              >
                {d.status === 'draft' ? 'Open' : 'Reopen'}
              </button>
            )}
            <button
              type="button"
              class="danger"
              disabled={busy}
              aria-label={`Delete ${d.title}`}
              aria-expanded={ask === 'delete'}
              onClick={() => setAsking({ id: d.id, about: 'delete' })}
            >
              Delete
            </button>
          </div>
        </div>
        {ask === 'open' && (
          <Confirm
            key="open"
            title={d.status === 'draft' ? 'Open this to everyone?' : 'Reopen this?'}
            yes={d.status === 'draft' ? 'Open it' : 'Reopen it'}
            busy={busy}
            onYes={() => setStatus(d, 'open')}
            onNo={() => setAsking(null)}
          >
            {d.status === 'draft' ? (
              <p class="small">
                It appears on the discussions page straight away
                {target && ', and people who follow what it is about hear of it'}. Check that its starting statements
                are in Pol.is first.
              </p>
            ) : (
              <p class="small">People can vote and add statements again.</p>
            )}
          </Confirm>
        )}
        {ask === 'delete' && (
          <Confirm
            key="delete"
            title="Delete this for good?"
            yes="Delete it"
            danger
            busy={busy}
            onYes={() => remove(d)}
            onNo={() => setAsking(null)}
          >
            <ul class="small">
              {followers === null ? (
                <li>Anyone following it stops following it.</li>
              ) : (
                following > 0 && (
                  <li>
                    {count(following, 'person follows', 'people follow')} it, and will stop following it without being
                    told.
                  </li>
                )
              )}
              {d.status === 'open' && <li>It is open now. To end it but keep the results, close it instead.</li>}
              <li>
                Votes and statements are kept by Pol.is, not here. Delete the conversation there too if you want them
                gone. A new discussion with the same address, <code>{d.id}</code>, would pick that conversation up
                again.
              </li>
            </ul>
          </Confirm>
        )}
      </li>
    );
  };

  return (
    <div class="admin">
      <div class="admin-top">
        <p class="muted">
          {GROUPS.map(({ status: s }) => {
            const n = rows.filter((d) => d.status === s).length;
            return s === 'draft' ? count(n, 'draft') : `${n} ${s}`;
          }).join(' · ')}
          {waiting.length > 0 && ` · ${count(waiting.length, 'item')} people asked about`}
        </p>
        {!draft && (
          <button type="button" class="primary" onClick={() => startNew()}>
            New discussion
          </button>
        )}
      </div>
      <p
        ref={status}
        tabIndex={-1}
        role={message?.bad ? 'alert' : 'status'}
        class={message ? `notice${message.bad ? ' error' : ''}` : 'visually-hidden'}
      >
        {message?.text}
      </p>

      {draft && (
        <DiscussionForm
          key={editing ?? `new:${draft.target_id ?? ''}`}
          initial={draft}
          isNew={!editing}
          taken={rows.map((d) => d.id)}
          names={names}
          busy={busy}
          onSave={save}
          onCancel={close}
        />
      )}

      {GROUPS.map(({ status: s, title, note }) => {
        const list = rows.filter((d) => d.status === s);
        if (list.length === 0) return null;
        return (
          <section aria-labelledby={`${s}-h`}>
            <div class="section-head">
              <h2 id={`${s}-h`}>
                {title} <span class="muted">{list.length}</span>
              </h2>
              <p class="small muted">{note}</p>
            </div>
            {s === 'draft' && (
              <details class="admin-help">
                <summary>Before you open one: setting it up in Pol.is</summary>
                <PolisSteps />
              </details>
            )}
            <ul class="list">{list.map(row)}</ul>
          </section>
        );
      })}
      {rows.length === 0 && !draft && <p class="muted">No discussions yet.</p>}

      <section aria-labelledby="asked-h">
        <div class="section-head">
          <h2 id="asked-h">
            People asked about <span class="muted">{waiting.length}</span>
          </h2>
          <p class="small muted">Nothing here has a discussion yet. Most asked first.</p>
        </div>
        {waiting.length === 0 ? (
          <p class="muted">Nobody is waiting.</p>
        ) : (
          <ul class="list">
            {waiting.map((r) => {
              const t = { type: r.target_type, id: r.target_id };
              const label = names.get(targetKey(t))?.label ?? t.id;
              const ask = asking?.about === 'requests' && asking.id === targetKey(t);
              return (
                <li key={targetKey(t)}>
                  <div class="admin-row">
                    <div class="admin-what">
                      <p class="admin-about">{itemLink(t)}</p>
                      <p class="small muted">
                        {count(r.requests, 'request')} · latest {formatDate(r.latest)}
                      </p>
                    </div>
                    <div class="admin-acts">
                      <button type="button" aria-label={`Start a discussion on ${label}`} onClick={() => startNew(t)}>
                        Start a discussion
                      </button>
                      <button
                        type="button"
                        class="danger"
                        disabled={busy}
                        aria-label={`Remove ${label}`}
                        aria-expanded={ask}
                        onClick={() => setAsking({ id: targetKey(t), about: 'requests' })}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                  {ask && (
                    <Confirm
                      title="Remove this from the list?"
                      yes="Remove it"
                      danger
                      busy={busy}
                      onYes={() => clearRequests(r)}
                      onNo={() => setAsking(null)}
                    >
                      <p class="small">
                        This clears {count(r.requests, 'request')}, and the count on the item’s page. Nobody is told,
                        and anyone can ask again.
                      </p>
                    </Confirm>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {covered.length > 0 && (
          <details class="admin-help">
            <summary>{count(covered.length, 'request')} already answered with a discussion</summary>
            <ul class="list">
              {covered.map(({ r, d }) => (
                <li>
                  <p class="admin-about">{itemLink({ type: r.target_type, id: r.target_id })}</p>
                  <p class="small muted">
                    {count(r.requests, 'request')} · {d.title} ({d.status})
                  </p>
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>
    </div>
  );
}

function DiscussionForm(props: {
  initial: Draft;
  isNew: boolean;
  taken: string[];
  names: Map<string, Named>;
  busy: boolean;
  onSave: (d: Draft) => void;
  onCancel: () => void;
}) {
  const { isNew, taken } = props;
  const [d, setD] = useState<Draft>(props.initial);
  // The address follows the title until someone writes their own.
  const [ownId, setOwnId] = useState(false);
  const [link, setLink] = useState('');
  const [linkError, setLinkError] = useState('');
  const [found, setFound] = useState<Named | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.scrollIntoView({ block: 'start' });
    heading.current?.focus({ preventScroll: true });
  }, []);

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setD((now) => ({ ...now, [key]: value }));
  const target = targetOf(d);
  const name = found ?? (target ? props.names.get(targetKey(target)) : undefined);
  const badDates = Boolean(d.opens_at && d.closes_at && d.closes_at <= d.opens_at);
  const idTaken = isNew && taken.includes(d.id);

  const readLink = async (value: string) => {
    setLink(value);
    setLinkError('');
    if (!value.trim()) return;
    const read = targetFromLink(value, window.location.origin);
    if (!read) {
      return setLinkError(
        'That isn’t the page of something you can discuss. Copy the address of a bill, order, court decision, council matter or city project on this site.',
      );
    }
    try {
      const client = await getClient();
      const t = read.type === 'state_bill_page' ? await findStateBill(client, read) : read;
      if (!t) return setLinkError('We don’t have that state bill.');
      const looked = (await namesOf(client, [t])).get(targetKey(t)) ?? null;
      setFound(looked);
      setLink('');
      setD((now) => ({
        ...now,
        target_type: t.type,
        target_id: t.id,
        jurisdiction: jurisdictionOf(t) ?? looked?.state ?? now.jurisdiction,
        district: null,
      }));
    } catch {
      setLinkError('Couldn’t look that up. Check your connection and paste it again.');
    }
  };

  return (
    <section class="admin-form" aria-labelledby="form-h">
      <h2 id="form-h" tabIndex={-1} ref={heading}>
        {isNew ? 'New discussion' : 'Edit discussion'}
      </h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!badDates && !idTaken && !link.trim()) props.onSave(d);
        }}
      >
        <div class="field">
          <label for="d-link">What is it about?</label>
          {target ? (
            <p class="admin-target">
              <span>
                <a href={targetHref(target.type, target.id) ?? '#'} target="_blank" rel="noopener">
                  {name?.label ?? target.id}
                  {name?.title && `: ${name.title}`}
                </a>
              </span>
              <button
                type="button"
                class="link-button"
                onClick={() => {
                  setFound(null);
                  setD((now) => ({ ...now, target_type: null, target_id: null }));
                }}
              >
                Change
              </button>
            </p>
          ) : (
            <>
              <input
                id="d-link"
                type="text"
                inputMode="url"
                autocomplete="off"
                placeholder="https://commonhall.org/bills/119/hr/227/"
                value={link}
                aria-describedby="d-link-help"
                aria-invalid={Boolean(linkError)}
                onInput={(e) => void readLink(e.currentTarget.value)}
              />
              <p id="d-link-help" class={`small ${linkError ? 'error' : 'muted'}`} aria-live="polite">
                {linkError ||
                  'Paste the address of its page on this site. Leave it empty if it isn’t about one bill, order or case.'}
              </p>
            </>
          )}
        </div>
        <div class="field">
          <label for="d-title">Question</label>
          <input
            id="d-title"
            type="text"
            required
            minLength={3}
            maxLength={200}
            placeholder="Should Boston cap rent increases?"
            aria-describedby="d-title-help"
            value={d.title}
            onInput={(e) => {
              const title = e.currentTarget.value;
              setD((now) => ({ ...now, title, id: isNew && !ownId ? suggestId(title, taken) : now.id }));
            }}
          />
          <p id="d-title-help" class="small muted">
            Neutral wording that either side would accept.
          </p>
        </div>
        <div class="field">
          <label for="d-prompt">Background</label>
          <textarea
            id="d-prompt"
            required
            rows={7}
            minLength={10}
            maxLength={2000}
            aria-describedby="d-prompt-help"
            value={d.prompt}
            onInput={(e) => set('prompt', e.currentTarget.value)}
          />
          <p id="d-prompt-help" class="small muted">
            What is being decided and where it stands, then the question again.{' '}
            {(2000 - d.prompt.length).toLocaleString()} characters left.
          </p>
        </div>
        <div class="admin-pair">
          <div class="field">
            <label for="d-jur">Who decides it</label>
            <select
              id="d-jur"
              value={d.jurisdiction}
              onChange={(e) => set('jurisdiction', e.currentTarget.value as Draft['jurisdiction'])}
            >
              <option value="federal">United States</option>
              {DISCUSSION_STATES.map((code) => (
                <option value={code.toLowerCase()}>{stateName(code)}</option>
              ))}
              {CITY_LIST.map((c) => (
                <option value={c.key}>{c.name}</option>
              ))}
            </select>
          </div>
          {CITIES[d.jurisdiction] && CITIES[d.jurisdiction]!.districts > 0 && (
            <div class="field">
              <label for="d-district">Council district (optional)</label>
              <input
                id="d-district"
                type="number"
                min={1}
                max={CITIES[d.jurisdiction]!.districts}
                placeholder="Whole city"
                value={d.district ?? ''}
                onInput={(e) => set('district', e.currentTarget.value ? Number(e.currentTarget.value) : null)}
              />
            </div>
          )}
        </div>
        <div class="admin-pair">
          <div class="field">
            <label for="d-opens">First day (optional)</label>
            <input
              id="d-opens"
              type="date"
              value={easternDay(d.opens_at)}
              onChange={(e) => set('opens_at', e.currentTarget.value ? opensAt(e.currentTarget.value) : null)}
            />
          </div>
          <div class="field">
            <label for="d-closes">Last day (optional)</label>
            <input
              id="d-closes"
              type="date"
              value={easternDay(d.closes_at)}
              aria-invalid={badDates}
              aria-describedby="d-closes-help"
              onChange={(e) => set('closes_at', e.currentTarget.value ? closesAt(e.currentTarget.value) : null)}
            />
          </div>
        </div>
        <p id="d-closes-help" class={`small ${badDates ? 'error' : 'muted'}`} aria-live="polite">
          {badDates ? 'The last day has to come after the first.' : 'Votes are taken on both days, Eastern time.'}
        </p>
        <label class="check">
          <input
            type="checkbox"
            checked={d.residency_required}
            onChange={(e) => set('residency_required', e.currentTarget.checked)}
          />{' '}
          {OPEN_PARTICIPATION
            ? 'Ask that only residents take part (a request on the page, not a check)'
            : 'Only residents can take part (from the address they saved)'}
        </label>
        <div class="field">
          <label for="d-id">Page address</label>
          <div class="admin-address">
            <span class="muted" aria-hidden="true">
              /discussions/
            </span>
            <input
              id="d-id"
              type="text"
              required
              pattern="[a-z0-9][a-z0-9\-]{2,59}"
              title="3 to 60 lowercase letters, numbers and hyphens"
              value={d.id}
              disabled={!isNew}
              aria-invalid={idTaken}
              aria-describedby="d-id-help"
              onInput={(e) => {
                setOwnId(e.currentTarget.value !== '');
                set('id', e.currentTarget.value);
              }}
            />
          </div>
          <p id="d-id-help" class={`small ${idTaken ? 'error' : 'muted'}`} aria-live="polite">
            {idTaken
              ? 'Another discussion has this address.'
              : isNew
                ? 'Made from the question. It is also the Pol.is page id, so it can’t change later.'
                : 'This can’t change: it is also the Pol.is page id.'}
          </p>
        </div>
        <div class="cluster">
          <button type="submit" class="primary" disabled={props.busy}>
            {isNew ? 'Save as a draft' : 'Save changes'}
          </button>
          <button type="button" disabled={props.busy} onClick={props.onCancel}>
            Cancel
          </button>
        </div>
      </form>
    </section>
  );
}
