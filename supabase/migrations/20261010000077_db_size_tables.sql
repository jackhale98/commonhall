-- The database-size alarm names the largest tables (docs/decisions.md §132), so whoever
-- reads the sync health log or /status/ sees what is taking the space, not just the total.
-- The size check's status row keeps the ten largest tables in its cursor, and its error
-- message names the five largest.
--
-- No upstream requests.

create or replace function private.check_database_size(limit_mb integer default 400)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  size_bytes bigint := pg_database_size(current_database());
  over boolean := size_bytes > limit_mb::bigint * 1024 * 1024;
  largest jsonb;
  largest_text text;
begin
  -- Total size of each table with its indexes and TOAST, largest first.
  select coalesce(jsonb_agg(jsonb_build_object('table', t.name, 'mb', t.mb) order by t.bytes desc), '[]'::jsonb),
         string_agg(format('%s %s MB', t.name, round(t.mb)), ', ' order by t.bytes desc) filter (where t.rank <= 5)
    into largest, largest_text
    from (
      select n.nspname || '.' || c.relname as name,
             pg_total_relation_size(c.oid) as bytes,
             round(pg_total_relation_size(c.oid) / 1048576.0, 1) as mb,
             row_number() over (order by pg_total_relation_size(c.oid) desc) as rank
        from pg_catalog.pg_class c
        join pg_catalog.pg_namespace n on n.oid = c.relnamespace
       where c.relkind in ('r', 'm', 'p')
         and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
       order by pg_total_relation_size(c.oid) desc
       limit 10
    ) t;

  -- Record, don't raise: an exception here would roll this status row back.
  insert into public.sync_state (job, cursor, last_started_at, last_success_at, last_error, last_error_at, updated_at)
  values (
    'db-size',
    jsonb_build_object('bytes', size_bytes, 'mb', round(size_bytes / 1048576.0, 1), 'limit_mb', limit_mb,
                       'largest', largest),
    now(),
    case when over then null else now() end,
    case when over then format('Database is %s MB, above the %s MB limit. Largest: %s',
                               round(size_bytes / 1048576.0), limit_mb, largest_text) end,
    case when over then now() end,
    now()
  )
  on conflict (job) do update set
    cursor = excluded.cursor,
    last_started_at = excluded.last_started_at,
    last_success_at = coalesce(excluded.last_success_at, public.sync_state.last_success_at),
    last_error = excluded.last_error,
    last_error_at = coalesce(excluded.last_error_at, public.sync_state.last_error_at),
    updated_at = now();
  return size_bytes;
end;
$$;
