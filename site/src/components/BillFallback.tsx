import { safeUrl } from '@civic/congress-client/safe-url';
import { useEffect, useState } from 'preact/hooks';
import { parseBillId } from '@civic/congress-client/ids';
import { onDemand } from '../lib/functions';
import { billDisplayTitle, billNumberLabel, congressLabel, formatDate, paragraphs } from '../lib/format';
import { billHref, href } from '../lib/paths';
import { clauseLinks, type ClauseIndex } from '../lib/respublica';
import { redirectIfPrerendered } from '../lib/prerendered';
import { wholeBill, type MemberRef } from '../lib/congress-data';
import type { Bill, BillAction } from '../lib/types';
import type { BillCommittee } from '../lib/committees';
import ActionTimeline from './ActionTimeline';
import BillFacts from './BillFacts';
import CitedAuthority from './CitedAuthority';
import DiscussionRequest from './DiscussionRequest';
import FollowButton from './FollowButton';
import { billJourney } from '@civic/congress-client/journey';
import StatusTracker from './StatusTracker';
import Loader from './Loader';
import VoteList, { type VoteListItemData } from './VoteList';
import YourRepsOnBill from './YourRepsOnBill';

interface View {
  bill: Bill;
  sponsor: MemberRef | null;
  actions: Pick<BillAction, 'seq' | 'action_date' | 'text' | 'chamber' | 'source_system'>[];
  cosponsors: { member_id: string; withdrawn_date: string | null; is_original: boolean; member: MemberRef | null }[];
  subjects: string[];
  committees?: BillCommittee[];
  /** Roll calls on the bill that we hold (any Congress we've synced). */
  votes?: VoteListItemData[];
  source: 'database' | 'archive';
}

export default function BillFallback() {
  const [view, setView] = useState<View | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'missing' | 'invalid' | 'error'>('loading');
  const [message, setMessage] = useState('');

  useEffect(() => {
    const raw = new URLSearchParams(window.location.search).get('id') ?? '';
    const ref = parseBillId(raw);
    if (!ref) {
      setState('invalid');
      return;
    }
    const id = `${ref.congress}-${ref.type}-${ref.number}`;
    (async () => {
      try {
        const clean = billHref(ref.congress, ref.type, ref.number);
        if (await redirectIfPrerendered((i) => (i.bills.includes(id) ? clean : null))) return;
        const stored = await wholeBill(id);
        if (stored) {
          setView({ ...stored, source: 'database' });
          setState('ready');
          return;
        }
        const result = await onDemand<{
          bill: Bill;
          sponsor: MemberRef | null;
          actions: View['actions'];
          cosponsors: (View['cosponsors'][number] & { member: MemberRef })[];
          subjects: string[];
        }>('bill', id);
        if (!result.ok) {
          setMessage(result.error);
          setState(result.status === 404 ? 'missing' : 'error');
          return;
        }
        setView({ ...result.payload, source: 'archive' });
        setState('ready');
      } catch {
        setState('error');
      }
    })();
  }, []);

  useEffect(() => {
    if (view)
      document.title = `${billNumberLabel(view.bill)}: ${billDisplayTitle(view.bill)} · ${document.title.split(' · ').pop()}`;
  }, [view]);

  if (state === 'loading') return <Loader label="Loading bill" />;
  if (state === 'invalid') return <p class="notice error">That isn’t a valid bill id. Ids look like 119-hr-1234.</p>;
  if (state === 'missing') return <p class="notice">We couldn’t find that bill. {message}</p>;
  if (state === 'error' || !view)
    return <p class="notice error">Couldn’t load this bill. {message || 'Please try again later.'}</p>;

  const { bill } = view;
  const active = view.cosponsors.filter((c) => !c.withdrawn_date);
  const summary = paragraphs(bill.summary_text);

  return (
    <article class="reading">
      <DiscussionRequest targetType="bill" targetId={bill.id} />
      <header>
        <p class="eyebrow">
          {billNumberLabel(bill)} · {congressLabel(bill.congress)}
        </p>
        <h1>{billDisplayTitle(bill)}</h1>
        {bill.short_title && bill.short_title !== bill.title && <p class="official-title">{bill.title}</p>}
        <p class="meta cluster small">
          {bill.introduced_date && <span>Introduced {formatDate(bill.introduced_date)}</span>}
          {bill.policy_area && <span>Policy area: {bill.policy_area}</span>}
          {bill.law_number && <span>Public Law {bill.law_number}</span>}
        </p>
        {(bill.constitution_refs?.length ?? 0) > 0 && <CitedClauses refs={bill.constitution_refs!} />}
        <div class="cluster" style={{ marginTop: '1rem' }}>
          <FollowButton targetType="bill" targetId={bill.id} label={billNumberLabel(bill)} />
          {bill.text_url && (
            <a class="button" href={safeUrl(bill.text_url) ?? undefined} rel="noopener">
              Read the text
            </a>
          )}
          {bill.congress_gov_url && (
            <a class="button" href={safeUrl(bill.congress_gov_url) ?? undefined} rel="noopener">
              On Congress.gov
            </a>
          )}
        </div>
        {view.source === 'archive' && (
          <p class="small muted">Fetched from Congress.gov on request; not tracked for updates.</p>
        )}
        <BillFacts
          sponsor={view.sponsor}
          cosponsors={active}
          committees={view.committees ?? []}
          subjects={view.subjects}
        />
      </header>

      <section aria-label="Status" style={{ marginTop: '1.5rem' }}>
        <StatusTracker
          billType={bill.bill_type}
          status={bill.status}
          latestAction={bill.latest_action_text}
          latestDate={bill.latest_action_date}
          path={billJourney(bill.bill_type, bill.status, view.actions)}
        />
        {bill.latest_action_text && (
          <div class="latest-action">
            <h2 class="h-small">Latest action</h2>
            <p>
              {formatDate(bill.latest_action_date)}: {bill.latest_action_text}
            </p>
          </div>
        )}
      </section>

      <YourRepsOnBill
        billId={bill.id}
        sponsorId={bill.sponsor_id}
        cosponsorIds={active.map((c) => c.member_id)}
        votes={(view.votes ?? []).map((v) => ({ id: v.id, chamber: v.chamber, question: v.question, date: v.date }))}
      />

      <section>
        <h2>Summary</h2>
        {summary.length > 0 ? summary.map((p) => <p>{p}</p>) : <p class="muted">No summary yet.</p>}
      </section>

      <section>
        <h2>Actions</h2>
        <ActionTimeline actions={view.actions} />
      </section>

      {(view.votes?.length ?? 0) > 0 && (
        <section aria-labelledby="votes-h">
          <h2 id="votes-h">Roll-call votes</h2>
          <VoteList votes={view.votes!} />
        </section>
      )}
    </article>
  );
}

/** The clauses a sponsor cites, linked through this site's copy of Res Publica's index (built with the site). */
function CitedClauses({ refs }: { refs: string[] }) {
  const [index, setIndex] = useState<ClauseIndex | null>(null);
  useEffect(() => {
    fetch(href('data/constitution.json'))
      .then((r) => (r.ok ? (r.json() as Promise<ClauseIndex>) : null))
      .then(setIndex)
      .catch(() => undefined);
  }, []);
  return <CitedAuthority links={clauseLinks(refs, index)} />;
}
