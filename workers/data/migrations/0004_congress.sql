-- Congress (docs/decisions.md §148): members, bills and roll calls, sent from Supabase as
-- they change. One row holds a whole bill: its actions, cosponsors, subjects and committees
-- are JSON lists, because pages read them together and a changed bill then costs one write.
-- The long columns come last, so reading a list never touches them.

create table members (
  bioguide_id text primary key,
  name text not null,
  sort_name text,
  party text,
  party_name text,
  state text,
  district integer,
  chamber text,
  current integer not null default 0,
  photo_url text,
  website text,
  phone text,
  office text,
  contact_form text,
  social text not null default '{}'
);

create table bills (
  seq integer primary key,
  id text not null unique,
  congress integer not null,
  bill_type text not null,
  number integer not null,
  origin_chamber text,
  title text not null,
  short_title text,
  introduced_date text,
  sponsor_id text,
  policy_area text,
  latest_action_date text,
  latest_action_text text,
  status text not null,
  text_url text,
  congress_gov_url text,
  law_number text,
  update_date text,
  cosponsors_count integer not null default 0,
  constitution_refs text,
  -- Gets its own page: past the first committee stage (isMoving in congress-ingest.ts).
  moving integer not null default 0,
  summary_text text,
  subjects text not null default '[]',
  committees text not null default '[]',
  cosponsors text not null default '[]',
  actions text not null default '[]'
);
create index bills_latest_idx on bills (congress, latest_action_date desc, id);
create index bills_introduced_idx on bills (congress, introduced_date desc, number desc);
create index bills_sponsor_idx on bills (sponsor_id, latest_action_date desc);
create index bills_number_idx on bills (bill_type, number, congress);
create index bills_moving_idx on bills (congress, id) where moving = 1;

-- Words in titles and summaries, and three-letter pieces of titles for misspelled searches.
-- Neither keeps a copy of the text.
create virtual table bills_fts using fts5(
  short_title, title, summary, content = '', contentless_delete = 1, tokenize = 'porter unicode61', prefix = '2 3'
);
create virtual table bills_pieces using fts5(
  title, content = '', contentless_delete = 1, tokenize = 'trigram', detail = none
);
create trigger bills_index_insert after insert on bills begin
  insert into bills_fts (rowid, short_title, title, summary)
  values (new.seq, coalesce(new.short_title, ''), new.title, coalesce(new.summary_text, ''));
  insert into bills_pieces (rowid, title) values (new.seq, coalesce(new.short_title, '') || ' ' || new.title);
end;
create trigger bills_index_update after update of title, short_title, summary_text on bills
when old.title is not new.title or old.short_title is not new.short_title
  or old.summary_text is not new.summary_text
begin
  delete from bills_fts where rowid = old.seq;
  insert into bills_fts (rowid, short_title, title, summary)
  values (new.seq, coalesce(new.short_title, ''), new.title, coalesce(new.summary_text, ''));
  delete from bills_pieces where rowid = old.seq;
  insert into bills_pieces (rowid, title) values (new.seq, coalesce(new.short_title, '') || ' ' || new.title);
end;

create table votes (
  id text primary key,
  chamber text not null,
  congress integer not null,
  session integer not null,
  roll_number integer not null,
  date text,
  question text,
  title text,
  vote_type text,
  majority_requirement text,
  result text,
  bill_id text,
  amendment text,
  yea_total integer not null default 0,
  nay_total integer not null default 0,
  present_total integer not null default 0,
  not_voting_total integer not null default 0,
  source_url text,
  source_updated_at text,
  nomination_id text
);
create index votes_date_idx on votes (congress, date desc, id desc);
create index votes_bill_idx on votes (bill_id) where bill_id is not null;
create index votes_nomination_idx on votes (nomination_id) where nomination_id is not null;

create table vote_positions (
  vote_id text not null,
  member_id text not null,
  position text not null,
  party text,
  primary key (vote_id, member_id)
) without rowid;
create index vote_positions_member_idx on vote_positions (member_id, vote_id, position, party);
