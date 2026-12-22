-- A job whose steps fail separately (docs/decisions.md) can write rows and still end as
-- failed; that counts as progress, so the site is rebuilt for what did load. No rows
-- change and no upstream requests follow.
comment on column public.sync_state.last_progress_at is 'The last run that wrote at least one row, whether or not it ended as failed.';
