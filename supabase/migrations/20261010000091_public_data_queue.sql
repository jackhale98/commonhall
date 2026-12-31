-- The rest of the public data is also kept in Cloudflare D1 (docs/decisions.md §149).
--
-- As for Congress (migration 090): triggers note each changed group of rows in the change's
-- own transaction, and sync-public-data sends whole groups every 10 minutes and clears what it
-- sent. A group is the rows sharing one value (a committee's members), so a deleted row is a
-- group sent without it. Tables wait their turn for the first copy (copied_at), so the queue
-- holds one table at a time: at most about 15,000 rows, 3 MB.
--
-- No upstream requests.

create table private.public_data_tables (
  tab text primary key,
  -- The column whose value names a group.
  group_column text not null,
  -- When every row was last queued; null puts the table in line to be copied whole.
  copied_at timestamptz
);
create table private.public_data_queue (
  tab text not null references private.public_data_tables (tab),
  key text not null,
  -- The transaction that last changed the group: what was read before a later change stays queued.
  mark bigint not null default txid_current(),
  queued_at timestamptz not null default now(),
  primary key (tab, key)
);
create index public_data_queue_order_idx on private.public_data_queue (queued_at);
revoke all on private.public_data_tables, private.public_data_queue from public, anon, authenticated;

-- D1 has no geometry: the outline as council_district_shapes gives it.
alter table public.council_districts add column geojson text generated always as (
  extensions.st_asgeojson(extensions.st_simplifypreservetopology(geometry, 0.0002), 5)
) stored;

-- A row as D1 keeps it: without the bookkeeping times, the search index and the geometry.
create or replace function private.public_data_row(r jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select r - array['updated_at', 'synced_at', 'people_synced_at', 'created_at', 'loaded_at', 'fetched_at',
                   'syllabus_checked_at', 'text_checked_at', 'search', 'geometry'];
$$;
revoke all on function private.public_data_row(jsonb) from public, anon, authenticated;

-- An update that changes only those columns queues nothing.
create or replace function private.queue_public_data()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  source text := case when tg_op = 'UPDATE' then
    '((select private.public_data_row(to_jsonb(n)) as r from changed n
       except select private.public_data_row(to_jsonb(o)) from old_rows o)
      union all
      (select private.public_data_row(to_jsonb(o)) from old_rows o
       except select private.public_data_row(to_jsonb(n)) from changed n))'
    else '(select to_jsonb(c) as r from changed c)' end;
begin
  execute format(
    'insert into private.public_data_queue (tab, key)
     select distinct %L, r ->> %L from %s as s where r ->> %L is not null order by 2
     on conflict (tab, key) do update set mark = excluded.mark
      where private.public_data_queue.mark <> excluded.mark',
    tg_table_name, tg_argv[0], source, tg_argv[0]);
  return null;
end;
$$;
revoke all on function private.queue_public_data() from public, anon, authenticated;

-- Copy a table to D1 from now on. The data Worker's src/tables.ts must list it first.
create or replace function private.copy_public_table(p_tab text, p_group text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into private.public_data_tables (tab, group_column) values (p_tab, p_group);
  execute format('create trigger queue_insert after insert on public.%I referencing new table as changed
                  for each statement execute function private.queue_public_data(%L)', p_tab, p_group);
  execute format('create trigger queue_update after update on public.%I referencing old table as old_rows
                  new table as changed for each statement execute function private.queue_public_data(%L)', p_tab, p_group);
  execute format('create trigger queue_delete after delete on public.%I referencing old table as changed
                  for each statement execute function private.queue_public_data(%L)', p_tab, p_group);
end;
$$;
revoke all on function private.copy_public_table(text, text) from public, anon, authenticated;

select private.copy_public_table(t.tab, t.grp) from (values
  ('committees', 'code'),
  ('committee_members', 'committee_code'),
  ('committee_meetings', 'id'),
  ('member_finance', 'member_id'),
  ('nominations', 'id'),
  ('executive_orders', 'document_number'),
  ('scotus_cases', 'cluster_id'),
  ('scotus_outcomes', 'scdb_case_id'),
  ('federal_agency_budgets', 'toptier_code'),
  ('federal_area_spending', 'state'),
  ('federal_mts_lines', 'record_date'),
  ('ballot_questions', 'state'),
  ('state_bill_counts', 'state'),
  ('state_legislators', 'id'),
  ('state_committees', 'id'),
  ('state_committee_members', 'committee_id'),
  ('state_executives', 'id'),
  ('state_sessions', 'state'),
  ('state_court_cases', 'cluster_id'),
  ('state_executive_orders', 'state'),
  ('state_budgets', 'state'),
  ('state_budget_lines', 'account'),
  ('town_budgets', 'town'),
  ('council_districts', 'city'),
  ('city_311_reports', 'city'),
  ('city_budget_lines', 'dept'),
  ('capital_projects', 'proj_id'),
  ('local_capital_documents', 'city'),
  ('local_capital_items', 'city'),
  ('local_committees', 'id'),
  ('local_committee_members', 'committee_id'),
  ('local_matters', 'id'),
  ('local_matter_actions', 'matter_id'),
  ('local_matter_sponsors', 'matter_id'),
  ('local_meetings', 'id'),
  ('local_meeting_items', 'meeting_id'),
  ('local_officials', 'id'),
  ('local_operating_documents', 'city'),
  ('local_operating_lines', 'city'),
  ('local_votes', 'id'),
  ('local_vote_positions', 'vote_id'),
  ('zba_appeals', 'boa_apno'),
  ('zba_decision_counts', 'city')
) as t (tab, grp);

-- The rows of some groups, as JSON.
create or replace function private.public_data_rows(p_tab text, p_keys text[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  grp text;
  typ text;
  result jsonb;
begin
  select t.group_column, format_type(a.atttypid, null) into strict grp, typ
    from private.public_data_tables t
    join pg_catalog.pg_attribute a on a.attrelid = format('public.%I', t.tab)::regclass and a.attname = t.group_column
   where t.tab = p_tab;
  -- The keys take the column's type, so its index is used.
  execute format('select coalesce(jsonb_agg(private.public_data_row(to_jsonb(t))), ''[]'')
                    from public.%I t where t.%I = any ($1::%s[])', p_tab, grp, typ)
    into result using p_keys;
  return result;
end;
$$;
revoke all on function private.public_data_rows(text, text[]) from public, anon, authenticated;

create or replace function private.public_data_counts()
returns table (tab text, n bigint)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  for tab in select t.tab from private.public_data_tables t order by 1 loop
    execute format('select count(*) from public.%I', tab) into n;
    return next;
  end loop;
end;
$$;
revoke all on function private.public_data_counts() from public, anon, authenticated;

-- Queue every row of the next table in line; its name, or null when none waits.
create or replace function private.queue_next_public_table()
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  t record;
begin
  select * into t from private.public_data_tables where copied_at is null order by tab limit 1 for update skip locked;
  if not found then
    return null;
  end if;
  execute format(
    'insert into private.public_data_queue (tab, key) select distinct %L, %I::text from public.%I where %I is not null order by 2
     on conflict (tab, key) do update set mark = excluded.mark', t.tab, t.group_column, t.tab, t.group_column);
  update private.public_data_tables set copied_at = now() where tab = t.tab;
  return t.tab;
end;
$$;
revoke all on function private.queue_next_public_table() from public, anon, authenticated;

-- Send everything again: the repair if D1 ever differs.
create or replace function private.queue_all_public_data()
returns void
language sql
security definer
set search_path = ''
as $$
  update private.public_data_tables set copied_at = null;
$$;
revoke all on function private.queue_all_public_data() from public, anon, authenticated;

insert into private.job_schedule (job, label, every, runner) values
  ('public-data', 'Committees, courts, states and cities in Cloudflare', '10 minutes', 'sync-public-data')
on conflict (job) do update set label = excluded.label, every = excluded.every, runner = excluded.runner;

-- Between sync-federal's runs on the tens and sync-congress-data's four minutes before them.
select cron.schedule('sync-public-data', '3-59/10 * * * *', $$select private.invoke_sync('sync-public-data')$$);
