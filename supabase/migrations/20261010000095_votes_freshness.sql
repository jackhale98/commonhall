-- Votes in Congress join the datasets whose newest record is watched (docs/decisions.md §156):
-- the Votes page shows it, and the health check flags two months without one. Nothing is
-- rewritten and no upstream request follows. The rest is as migration 060 left it.
create or replace function private.data_freshness()
returns table (name text, label text, newest date, max_age interval)
language sql
stable
security definer
set search_path = ''
as $$
  select 'bills', 'Bills in Congress', max(update_date)::date, interval '7 days' from public.bills
  union all
  -- The longest usual gap: the August recess, or the weeks around an election.
  select 'votes', 'Votes in Congress', max(date)::date, interval '60 days' from public.votes
  union all
  select 'state-bills', 'State bills', max(updated_at)::date, interval '7 days' from public.state_bills
  union all
  select 'executive-orders', 'Presidential documents', max(publication_date), interval '90 days'
    from public.executive_orders
  union all
  select 'scotus', 'Supreme Court decisions', max(date_filed), interval '150 days' from public.scotus_cases
  union all
  select 'court:' || court_id, 'Decisions: ' || court_id, max(date_filed), interval '45 days'
    from public.state_court_cases group by court_id
  union all
  select 'governor:' || state, 'Governor''s orders: ' || state, max(signed_date),
    case when count(*) filter (where signed_date >= current_date - 730) >= 8 then interval '180 days'
         else interval '450 days' end
    from public.state_executive_orders group by state
  union all
  select 'matters:' || city, 'Council items: ' || city, max(coalesce(agenda_date, intro_date)), interval '45 days'
    from public.local_matters group by city
  union all
  select 'meetings:' || city, 'Council meetings: ' || city, max(date), interval '45 days'
    from public.local_meetings where date <= current_date group by city
  union all
  select '311:' || city, '311 requests: ' || city, (report->>'to')::date, interval '4 days'
    from public.city_311_reports
  union all
  select 'zba', 'Boston zoning appeals', max(received_date), interval '30 days' from public.zba_appeals;
$$;

revoke all on function private.data_freshness() from public, anon, authenticated;
