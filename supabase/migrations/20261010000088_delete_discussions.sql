-- Maintainers can delete a discussion, and nothing is left pointing at it (docs/decisions.md §144).
--
-- The "Admins delete" policy has been there since migration 009, but a deleted discussion left
-- its "New discussion" feed event and any follows of it behind. Requests for a discussion of the
-- same item stay: people asked about the item, and it goes back to the waiting list.
--
-- No upstream requests.

create or replace function private.discussion_deleted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.feed_events where dedupe_key = 'discussion_opened:' || old.id;
  delete from public.follows where target_type = 'discussion' and target_id = old.id;
  return old;
end;
$$;

revoke all on function private.discussion_deleted() from public, anon, authenticated;

drop trigger if exists discussions_deleted on public.discussions;
create trigger discussions_deleted after delete on public.discussions
  for each row execute function private.discussion_deleted();

-- How many people follow each discussion, so the admin page can say so before a delete.
-- Counts only, and only for maintainers: follows are private.
create or replace function public.discussion_follower_counts()
returns table (discussion_id text, followers integer)
language sql
stable
security definer
set search_path = ''
as $$
  select f.target_id, count(*)::integer
    from public.follows f
   where public.is_admin() and f.target_type = 'discussion'
   group by f.target_id;
$$;

revoke all on function public.discussion_follower_counts() from public, anon;
grant execute on function public.discussion_follower_counts() to authenticated;
