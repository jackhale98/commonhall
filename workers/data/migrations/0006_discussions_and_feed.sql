-- What moves here with accounts (docs/decisions.md §143, §150). Nothing in this file says who
-- someone is: accounts have a database of their own.

-- Discussions, with the rules Supabase's table has. Written only by the Maintenance entrypoint
-- (src/main.ts), which the accounts Worker calls for a maintainer.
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
  -- When it first opened: followers of what it is about see it in their feed then.
  opened_at text,
  check ((target_type is null) = (target_id is null)),
  check (closes_at is null or opens_at is null or closes_at > opens_at)
) strict;
create index discussions_target_idx on discussions (target_type, target_id) where target_id is not null;
create index discussions_status_idx on discussions (status, jurisdiction);

-- What anyone may read: never a draft.
create view published_discussions as
select id, title, prompt, jurisdiction, district, target_type, target_id, status, residency_required, opens_at, closes_at, created_at
  from discussions where status <> 'draft';

-- "Ask for a discussion": one row per browser and item. The token is random, made by the
-- browser for that one item, so two rows can't be tied to one person. Kept 180 days.
create table discussion_requests (
  target_type text not null,
  target_id text not null check (length(target_id) between 1 and 200),
  token text not null check (length(token) = 22),
  asked_at integer not null,
  primary key (target_type, target_id, token)
) strict, without rowid;
create index discussion_requests_asked_idx on discussion_requests (asked_at);

-- What at least one account follows, never who or how many, so the syncs keep it (CLAUDE.md
-- rule 5). Sent by the accounts Worker; only the syncs can read it.
create table followed_targets (
  target_type text not null,
  target_id text not null,
  -- When the accounts Worker last named it (milliseconds). Each hour what it no longer names goes.
  named_at integer not null,
  primary key (target_type, target_id)
) strict, without rowid;

-- Changes to bills and council matters, for the feed: a copy of Supabase's feed_events (180 days).
create table feed_events (
  id integer not null primary key,
  target_type text not null,
  target_id text not null,
  kind text not null,
  member_type text,
  member_id text,
  occurred_at text not null,
  summary text not null,
  payload text not null,
  dedupe_key text not null
);
create index feed_events_target_idx on feed_events (target_type, target_id, occurred_at);
create index feed_events_member_idx on feed_events (member_type, member_id, occurred_at) where member_id is not null;
-- The feed walks roll calls from the newest, whatever the Congress.
create index votes_newest_idx on votes (date desc, id desc);
create index local_votes_newest_idx on local_votes (meeting_date desc, id desc);

-- When the hourly clean-up last finished, for /health.
create table upkeep (
  job text primary key not null,
  finished_at integer not null
) strict;
insert into upkeep (job, finished_at) values ('clean-up', unixepoch());
