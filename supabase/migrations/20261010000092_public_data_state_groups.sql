-- Five tables grouped by a two-letter state code reached D1 empty: format_type without the
-- column's length gives "character", which is character(1), so 'MA' was looked up as 'M'.
-- The daily comparison caught it. Same function as in migration 091 but for that length; the
-- five tables are queued again. No upstream requests.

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
  select t.group_column, format_type(a.atttypid, a.atttypmod) into strict grp, typ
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

update private.public_data_tables t set copied_at = null
  from pg_catalog.pg_attribute a
 where a.attrelid = format('public.%I', t.tab)::regclass and a.attname = t.group_column
   and a.atttypid = 'character'::regtype;
