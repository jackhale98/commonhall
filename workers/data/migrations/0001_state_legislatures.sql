-- State legislature data, moved from Supabase Postgres (docs/decisions.md §133).
-- Public, read-only to the site; written only by the sync through the Worker's
-- token-protected ingest endpoint. Mirrors the Postgres tables it replaces, plus:
--  * `filler`: 1 for communications and reports filed like bills (STATE_BILL_FILLER),
--    worked out at write time because SQLite has no regular expressions;
--  * `notable`: 1 for Massachusetts and Connecticut bills worth a prebuilt page (the
--    rule of the Postgres view state_bills_prerender), also worked out at write time;
--  * `subjects` and `classification` as JSON text;
--  * a party on each roll-call position (the legislator's party when the vote was
--    stored), so party unity needs no join to Supabase;
--  * `state_bills_fts`: an FTS5 trigram index for substring search on titles and
--    identifiers (the Postgres pg_trgm indexes it replaces).

create table state_bills (
  id text primary key,
  state text not null,
  session text not null,
  identifier text not null,
  title text not null,
  chamber text,
  classification text,
  first_action_date text,
  latest_action_date text,
  latest_action_text text,
  latest_passage_date text,
  primary_sponsor_id text,
  primary_sponsor_name text,
  openstates_url text,
  updated_at text,
  subjects text not null default '[]',
  abstract text,
  filler integer not null default 0,
  notable integer not null default 0
);

create index state_bills_state_latest_idx on state_bills (state, filler, latest_action_date desc, id);
create index state_bills_state_identifier_idx on state_bills (state, identifier);
create index state_bills_sponsor_idx on state_bills (primary_sponsor_id) where primary_sponsor_id is not null;
create index state_bills_updated_idx on state_bills (state, updated_at);
create index state_bills_notable_idx on state_bills (notable) where notable = 1;

create virtual table state_bills_fts using fts5(
  title, identifier, content = 'state_bills', content_rowid = 'rowid', tokenize = 'trigram'
);
create trigger state_bills_fts_insert after insert on state_bills begin
  insert into state_bills_fts (rowid, title, identifier) values (new.rowid, new.title, new.identifier);
end;
create trigger state_bills_fts_delete after delete on state_bills begin
  insert into state_bills_fts (state_bills_fts, rowid, title, identifier)
  values ('delete', old.rowid, old.title, old.identifier);
end;
create trigger state_bills_fts_update after update of title, identifier on state_bills begin
  insert into state_bills_fts (state_bills_fts, rowid, title, identifier)
  values ('delete', old.rowid, old.title, old.identifier);
  insert into state_bills_fts (rowid, title, identifier) values (new.rowid, new.title, new.identifier);
end;

create table state_bill_sponsors (
  bill_id text not null references state_bills (id) on delete cascade,
  seq integer not null,
  person_id text,
  name text not null,
  is_primary integer not null default 0,
  classification text,
  primary key (bill_id, seq)
);
create index state_bill_sponsors_person_idx on state_bill_sponsors (person_id) where person_id is not null;

create table state_bill_actions (
  bill_id text not null references state_bills (id) on delete cascade,
  seq integer not null,
  action_date text,
  description text not null,
  chamber text,
  classification text not null default '[]',
  primary key (bill_id, seq)
);

create table state_votes (
  id text primary key,
  bill_id text not null references state_bills (id) on delete cascade,
  state text not null,
  vote_date text,
  motion text,
  result text,
  chamber text,
  yes integer not null default 0,
  no integer not null default 0,
  other integer not null default 0
);
create index state_votes_bill_idx on state_votes (bill_id);

create table state_vote_positions (
  vote_id text not null references state_votes (id) on delete cascade,
  seq integer not null,
  person_id text,
  name text not null,
  option text not null,
  party text,
  primary key (vote_id, seq)
);
create index state_vote_positions_person_idx on state_vote_positions (person_id) where person_id is not null;
