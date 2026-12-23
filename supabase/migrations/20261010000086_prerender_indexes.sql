-- The lists of bills with a prebuilt page read whole tables to find them: every state bill
-- (74,000 rows with their text) for its latest action, and every federal bill's actions.
-- Whenever those were not in memory that passed anon's 3-second statement timeout, and the
-- site build failed: the nightly builds of December 18 and 19 and the deploy of December
-- 22, 2026 (docs/decisions.md §140). The rows that qualify are now kept in small indexes of
-- their own, and the discussed and followed bills are looked up by id.
--
-- The views return the same rows as before. No rows rewritten, no upstream requests; the
-- indexes hold a few thousand ids each (about 1 MB together).
--
-- Each view's condition must stay the same as its index's, or the index isn't used.

-- Federal bills --------------------------------------------------------------------------

create index if not exists bills_prerender_idx on public.bills (id) include (congress)
 where status not in ('introduced', 'in_committee');

create index if not exists bill_actions_reported_idx on public.bill_actions (bill_id)
 where text ~* '(reported by|ordered to be reported|reported (with|without) amendment|reported an original measure|placed on (the )?(union|house) calendar|placed on senate legislative calendar)';

create or replace view public.bills_prerender
with (security_invoker = true)
as
select b.id, b.congress
  from public.bills b
 where b.status not in ('introduced', 'in_committee')
union
select b.id, b.congress
  from public.bill_actions a
  join public.bills b on b.id = a.bill_id
 where a.text ~* '(reported by|ordered to be reported|reported (with|without) amendment|reported an original measure|placed on (the )?(union|house) calendar|placed on senate legislative calendar)'
union
select b.id, b.congress
  from public.discussions d
  join public.bills b on b.id = d.target_id
 where d.target_type = 'bill' and d.status <> 'draft'
union
select b.id, b.congress
  from public.followed_targets f
  join public.bills b on b.id = f.target_id
 where f.target_type = 'bill' and f.followers >= 2;

-- State bills ----------------------------------------------------------------------------

create index if not exists state_bills_prerender_idx on public.state_bills (id) include (state)
 where (
         state = 'MA'
         and (
           latest_passage_date is not null
           or latest_action_text ~* '(reported|passed|enacted|signed|chapter|ought to pass|accompanied a new draft|third reading|engrossed)'
         )
       )
    or (
         state = 'CT'
         and (
           latest_passage_date is not null
           or latest_action_text ~* '(passed|public act|special act|signed|vetoed|transmitted to the governor)'
         )
       );

create or replace view public.state_bills_prerender
with (security_invoker = true)
as
select s.id, s.state
  from public.state_bills s
 where (
         s.state = 'MA'
         and (
           s.latest_passage_date is not null
           or s.latest_action_text ~* '(reported|passed|enacted|signed|chapter|ought to pass|accompanied a new draft|third reading|engrossed)'
         )
       )
    or (
         s.state = 'CT'
         and (
           s.latest_passage_date is not null
           or s.latest_action_text ~* '(passed|public act|special act|signed|vetoed|transmitted to the governor)'
         )
       )
union
select s.id, s.state
  from public.discussions d
  join public.state_bills s on s.id = d.target_id
 where d.target_type = 'state_bill' and d.status <> 'draft'
union
select s.id, s.state
  from public.followed_targets f
  join public.state_bills s on s.id = f.target_id
 where f.target_type = 'state_bill' and f.followers >= 2;
