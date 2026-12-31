-- Maintainers can clear the requests for a discussion of one item (docs/decisions.md §145).
--
-- Tests, and items that won't get a discussion, stayed under "People asked about" on the admin
-- page: maintainers can read requests but not delete other people's, and signed-out ones are in a
-- table nobody can read. Only requests up to the newest one the maintainer saw are cleared, so one
-- that arrives while the page is open isn't lost unread. Anyone can ask again.
--
-- No upstream requests.

create or replace function public.clear_discussion_requests(p_target_type text, p_target_id text, p_until timestamptz)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  signed_in integer;
  signed_out integer;
begin
  if not public.is_admin() then
    raise exception 'Only maintainers can clear requests.' using errcode = '42501';
  end if;
  delete from public.discussion_requests
   where target_type = p_target_type and target_id = p_target_id and created_at <= p_until;
  get diagnostics signed_in = row_count;
  delete from public.discussion_requests_anon
   where target_type = p_target_type and target_id = p_target_id and created_at <= p_until;
  get diagnostics signed_out = row_count;
  return signed_in + signed_out;
end;
$$;

revoke all on function public.clear_discussion_requests(text, text, timestamptz) from public, anon;
grant execute on function public.clear_discussion_requests(text, text, timestamptz) to authenticated;
