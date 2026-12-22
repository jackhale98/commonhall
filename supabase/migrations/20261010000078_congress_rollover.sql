-- The change of Congress on January 3, 2027 (docs/decisions.md §134).
--
-- trim_past_congresses, monthly on the 5th, would have run two days into the 120th
-- Congress and deleted the actions and cosponsors of every 119th bill whose status was
-- still "in committee": bills people follow or discuss, and bills a committee had
-- reported, included (CLAUDE.md rule 5). Nothing loads them again. Now:
--   * a Congress counts as past for the trim only two months after it ends, when the
--     syncs stop following it (congressesToSync in packages/congress-client);
--   * bills anyone follows, discusses or asked to discuss keep their history;
--   * so do bills a committee reported, bills on a calendar and bills with a roll call.
--
-- No upstream requests: this reloads nothing and changes no synced data by itself.

drop function private.trim_past_congresses();

create function private.trim_past_congresses(as_of timestamptz default now())
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  -- The Congress in session two months ago (a Congress begins on January 3 of an odd year).
  kept_c integer := (extract(year from as_of - interval '2 months 3 days')::integer - 1789) / 2 + 1;
  actions integer;
  cosponsors integer;
  positions integer;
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
   where v.id = p.vote_id and v.congress < kept_c - 1;
  get diagnostics positions = row_count;
  return jsonb_build_object('congress', kept_c, 'actions', actions, 'cosponsors', cosponsors, 'positions', positions);
end;
$$;

revoke all on function private.trim_past_congresses(timestamptz) from public, anon, authenticated;

-- Only the trim used it.
drop function private.current_congress();
