-- Congress's bills, roll calls and members are also kept in Cloudflare D1 (docs/decisions.md §148).
--
-- Several jobs write these tables, so each change is noted here by trigger, in the change's own
-- transaction, and sync-congress-data sends whole items to the data Worker every 10 minutes and
-- clears what it sent. One row per item however often it changes. Everything stored is queued
-- once, which makes the first copy.
--
-- No upstream requests. Rows: about 21,000 bills, 1,750 roll calls and 560 members (3 MB), gone
-- once sent.

create table private.congress_queue (
  kind text not null check (kind in ('bill', 'vote', 'member')),
  id text not null,
  -- The transaction that last changed the item: what was read before a later change stays queued.
  mark bigint not null default txid_current(),
  queued_at timestamptz not null default now(),
  primary key (kind, id)
);
create index congress_queue_order_idx on private.congress_queue (queued_at);
revoke all on private.congress_queue from public, anon, authenticated;

-- The kind and the id column come from each trigger below.
create or replace function private.queue_congress()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  execute format(
    'insert into private.congress_queue (kind, id)
     select distinct %L, %I::text from changed where %I is not null order by 2
     on conflict (kind, id) do update set mark = excluded.mark
      where private.congress_queue.mark <> excluded.mark',
    tg_argv[0], tg_argv[1], tg_argv[1]);
  return null;
end;
$$;
revoke all on function private.queue_congress() from public, anon, authenticated;

do $$
declare
  t record;
begin
  for t in
    select * from (values
      ('bills', 'bill', 'id'), ('bill_actions', 'bill', 'bill_id'), ('bill_cosponsors', 'bill', 'bill_id'),
      ('bill_subjects', 'bill', 'bill_id'), ('bill_committees', 'bill', 'bill_id'),
      ('votes', 'vote', 'id'), ('vote_positions', 'vote', 'vote_id'), ('members', 'member', 'bioguide_id')
    ) as v (tab, kind, col)
  loop
    execute format('create trigger queue_insert after insert on public.%I referencing new table as changed
                    for each statement execute function private.queue_congress(%L, %L)', t.tab, t.kind, t.col);
    execute format('create trigger queue_update after update on public.%I referencing new table as changed
                    for each statement execute function private.queue_congress(%L, %L)', t.tab, t.kind, t.col);
    execute format('create trigger queue_delete after delete on public.%I referencing old table as changed
                    for each statement execute function private.queue_congress(%L, %L)', t.tab, t.kind, t.col);
  end loop;
end;
$$;

-- The oldest Congress that trim_past_congresses leaves whole.
create or replace function private.kept_congress(as_of timestamptz default now())
returns integer
language sql
immutable
set search_path = ''
as $$
  -- The Congress in session two months ago (a Congress begins on January 3 of an odd year).
  select (extract(year from (as_of at time zone 'UTC') - interval '2 months 3 days')::integer - 1789) / 2 + 1;
$$;
revoke all on function private.kept_congress(timestamptz) from public, anon, authenticated;

-- As in migration 078, and it leaves what is still waiting to be sent.
create or replace function private.trim_past_congresses(as_of timestamptz default now())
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
     and not exists (select 1 from public.follows f where f.target_type = 'bill' and f.target_id = b.id)
     and not exists (select 1 from public.discussions d where d.target_type = 'bill' and d.target_id = b.id)
     and not exists (select 1 from public.discussion_requests r where r.target_type = 'bill' and r.target_id = b.id)
     and not exists (select 1 from public.discussion_requests_anon r where r.target_type = 'bill' and r.target_id = b.id)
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

-- Send everything again: the first copy, and the repair if D1 ever differs.
create or replace function private.queue_all_congress()
returns void
language sql
security definer
set search_path = ''
as $$
  insert into private.congress_queue (kind, id)
  select 'member', bioguide_id from public.members
  union all select 'bill', id from public.bills
  union all select 'vote', id from public.votes
  on conflict (kind, id) do update set mark = excluded.mark;
$$;
revoke all on function private.queue_all_congress() from public, anon, authenticated;
select private.queue_all_congress();

insert into private.job_schedule (job, label, every, runner) values
  ('congress-data', 'Congress in Cloudflare', '10 minutes', 'sync-congress-data')
on conflict (job) do update set label = excluded.label, every = excluded.every, runner = excluded.runner;

-- Between sync-federal's runs, which start on the tens.
select cron.schedule('sync-congress-data', '6-59/10 * * * *', $$select private.invoke_sync('sync-congress-data')$$);
