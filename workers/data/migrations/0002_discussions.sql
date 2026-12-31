-- Discussions (docs/decisions.md §143), with the rules Supabase's table has. Written only by
-- the Maintenance entrypoint (src/main.ts), which the accounts Worker calls for a maintainer.
create table discussions (
  id text primary key not null check (length(id) between 3 and 60 and id not glob '*[^a-z0-9-]*' and id not glob '-*'),
  title text not null check (length(title) between 3 and 200),
  prompt text not null check (length(prompt) between 10 and 2000),
  jurisdiction text not null check (length(jurisdiction) between 2 and 60),
  district integer,
  target_type text,
  target_id text check (length(target_id) between 1 and 200),
  status text not null default 'draft' check (status in ('draft', 'open', 'closed')),
  residency_required integer not null default 0 check (residency_required in (0, 1)),
  opens_at text,
  closes_at text,
  created_at text not null,
  updated_at text not null,
  check ((target_type is null) = (target_id is null)),
  check (closes_at is null or opens_at is null or closes_at > opens_at)
) strict;
create index discussions_target_idx on discussions (target_type, target_id) where target_id is not null;
create index discussions_status_idx on discussions (status, jurisdiction);
