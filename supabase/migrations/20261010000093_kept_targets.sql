-- Follows, discussions and requests for them move to Cloudflare (docs/decisions.md §150), so the
-- syncs here learn from there what they must not delete (CLAUDE.md rule 5): sync-public-data
-- fetches the list every 10 minutes. It names items, never people. The feed's events are
-- copied to D1 with the other public tables (about 25,000 rows, 12 MB there).
--
-- No upstream requests.

create table private.kept_targets (
  target_type text not null,
  target_id text not null,
  primary key (target_type, target_id)
);
revoke all on private.kept_targets from public, anon, authenticated;

-- Everything someone follows, discusses or asked to discuss, there or here.
create view private.kept_items as
  select target_type, target_id, true as followed from private.kept_targets
  union select target_type, target_id, true from public.follows
  union select target_type, target_id, false from public.discussions where target_id is not null
  union select target_type, target_id, false from public.discussion_requests
  union select target_type, target_id, false from public.discussion_requests_anon;
revoke all on private.kept_items from public, anon, authenticated;

-- As in migration 090, with the list above.
create or replace function private.trim_past_congresses(as_of timestamp with time zone default now())
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  kept_c integer := private.kept_congress(as_of);
  actions integer;
  cosponsors integer;
  positions integer;
  -- Whether D1 gets a copy (sync-congress-data has sent something).
  copied boolean := exists (select 1 from public.sync_state where job = 'congress-data' and cursor ? 'sent');
begin
  create temporary table if not exists trim_bills (id text primary key) on commit drop;
  truncate pg_temp.trim_bills;
  insert into pg_temp.trim_bills
  select b.id
    from public.bills b
   where b.congress < kept_c
     and b.status in ('introduced', 'in_committee')
     and not exists (select 1 from private.kept_items k where k.target_type = 'bill' and k.target_id = b.id)
     and not exists (select 1 from public.votes v where v.bill_id = b.id)
     -- Not in D1 yet in its latest form.
     and not (copied and exists (select 1 from private.congress_queue q where q.kind = 'bill' and q.id = b.id))
     and not exists (select 1 from public.bill_committees c where c.bill_id = b.id and c.reported_date is not null)
     -- The same signs of movement as bills_prerender.
     and not exists (
       select 1 from public.bill_actions a
        where a.bill_id = b.id
          and a.text ~* '(reported by|ordered to be reported|reported (with|without) amendment|reported an original measure|placed on (the )?(union|house) calendar|placed on senate legislative calendar)'
     );

  delete from public.bill_actions a using pg_temp.trim_bills t where t.id = a.bill_id;
  get diagnostics actions = row_count;
  delete from public.bill_cosponsors c using pg_temp.trim_bills t where t.id = c.bill_id;
  get diagnostics cosponsors = row_count;
  -- Roll-call positions stay for the Congress before the one kept above.
  delete from public.vote_positions p using public.votes v
   where v.id = p.vote_id and v.congress < kept_c - 1
     and not (copied and exists (select 1 from private.congress_queue q where q.kind = 'vote' and q.id = v.id));
  get diagnostics positions = row_count;
  return jsonb_build_object('congress', kept_c, 'actions', actions, 'cosponsors', cosponsors, 'positions', positions);
end;
$$;

select private.copy_public_table('feed_events', 'id');
