-- The scheduled jobs that run on Cloudflare (workers/sync, docs/decisions.md §157): what
-- Supabase's sync_state, sync_lock and api_usage hold for the jobs there. No upstream requests.
-- Times are seconds since 1970.
create table sync_jobs (
  job text primary key not null,
  -- Last time the sync Worker said it could run this job and was waiting for Supabase's cursor.
  ready_at integer,
  -- When Supabase handed its cursor over. Until then the job runs there, not here.
  handed_over_at integer,
  cursor text not null default '{}' check (json_valid(cursor)),
  locked_by text,
  locked_until integer not null default 0,
  started_at integer,
  succeeded_at integer,
  failed_at integer,
  error text,
  requests integer not null default 0,
  rows_written integer not null default 0,
  -- What the job last said about its data: newest records, and counts against the source's.
  report text not null default '{}' check (json_valid(report))
) strict;

-- Requests to each upstream API per UTC day ("2027-01-02"). Kept 40 days.
create table api_usage (
  api text not null,
  day text not null,
  requests integer not null default 0,
  primary key (api, day)
) strict, without rowid;

-- Feed events made here are told apart from Supabase's copies by their ids (FIRST_OWN_EVENT in
-- src/jobs.ts), and by this key from ones already there.
create index feed_events_dedupe_idx on feed_events (dedupe_key);
