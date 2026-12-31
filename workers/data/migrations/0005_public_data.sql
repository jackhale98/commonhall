-- The rest of the public data (docs/decisions.md §149): committees and hearings, nominations,
-- executive orders, courts, state legislators, committees and budgets, and the cities. Columns
-- match Supabase's, minus its bookkeeping times; src/tables.ts lists them and a test compares.
-- Lists and objects are JSON text, booleans 0 or 1. About 150,000 rows, under 80 MB.

create table committees (
  code text not null,
  parent_code text,
  chamber text not null,
  name text not null,
  url text,
  jurisdiction text,
  address text,
  phone text,
  current integer not null,
  primary key (code)
);

create table committee_members (
  committee_code text not null,
  member_id text not null,
  side text not null,
  rank integer not null,
  title text,
  primary key (committee_code, member_id)
);
create index committee_members_member_id_idx on committee_members (member_id);

create table committee_meetings (
  id text not null,
  congress integer not null,
  chamber text not null,
  event_id text not null,
  date text,
  title text,
  meeting_type text,
  status text,
  location text,
  committee_codes text not null,
  committee_names text not null,
  witnesses text not null,
  bill_ids text not null,
  video_url text,
  url text not null,
  source_updated_at text,
  primary key (id)
);
create index committee_meetings_congress_idx on committee_meetings (congress, date);

create table member_finance (
  member_id text not null,
  candidate_id text not null,
  committee_id text,
  committee_name text,
  election_year integer not null,
  period integer not null,
  coverage_start text,
  coverage_end text,
  last_report text,
  receipts real,
  disbursements real,
  cash_on_hand real,
  debts real,
  individual_small real,
  individual_large real,
  pacs real,
  party real,
  self_funding real,
  transfers real,
  by_size text not null,
  in_state real,
  out_of_state real,
  top_states text not null,
  top_employers text not null,
  top_committees text not null,
  primary key (member_id)
);

create table nominations (
  id text not null,
  congress integer not null,
  number integer not null,
  part integer,
  citation text not null,
  description text,
  nominee text,
  position text,
  organization text,
  is_military integer not null,
  received_date text,
  latest_action_date text,
  latest_action_text text,
  status text not null,
  source_updated_at text,
  primary key (id)
);
create index nominations_congress_idx on nominations (congress);

create table executive_orders (
  document_number text not null,
  eo_number integer,
  title text not null,
  president text,
  president_name text,
  signing_date text,
  publication_date text not null,
  citation text,
  html_url text not null,
  pdf_url text,
  abstract text,
  notes text,
  revokes text not null,
  revoked_by text not null,
  primary key (document_number)
);

create table scotus_cases (
  cluster_id integer not null,
  docket_id integer,
  case_name text not null,
  case_name_full text,
  docket_number text,
  date_filed text not null,
  date_argued text,
  term integer not null,
  citations text not null,
  url text not null,
  judges text,
  opinion_types text not null,
  dissents integer not null,
  concurrences integer not null,
  per_curiam integer not null,
  syllabus text,
  revision integer not null,
  opinion_ids text not null,
  syllabus_text text,
  separate_opinions text,
  opinion_lineup text,
  opinions_checked_at text,
  primary key (cluster_id)
);

create table scotus_outcomes (
  scdb_case_id text not null,
  term integer not null,
  docket text,
  us_cite text,
  case_name text not null,
  date_decision text,
  party_winning integer,
  case_disposition integer,
  decision_type integer,
  maj_votes integer,
  min_votes integer,
  release text not null,
  issue integer,
  issue_area integer,
  law_supp integer,
  primary key (scdb_case_id)
);

create table federal_agency_budgets (
  toptier_code text not null,
  name text not null,
  abbreviation text not null,
  slug text not null,
  fiscal_year integer not null,
  fiscal_quarter integer not null,
  budget_authority real not null,
  obligated real not null,
  outlays real not null,
  share real not null,
  justification_url text,
  primary key (toptier_code)
);

create table federal_area_spending (
  area text not null,
  fiscal_year integer not null,
  state text not null,
  district integer,
  contracts real not null,
  grants real not null,
  other real not null,
  population integer,
  primary key (area, fiscal_year)
);
create index federal_area_spending_state_idx on federal_area_spending (state);

create table federal_mts_lines (
  record_date text not null,
  line integer not null,
  section text not null,
  level integer not null,
  kind text not null,
  label text not null,
  month real,
  fytd real,
  prior_fytd real,
  primary key (record_date, line)
);

create table ballot_questions (
  state text not null,
  election_date text not null,
  number integer not null,
  kind text not null,
  title text not null,
  question text,
  summary text not null,
  yes_vote text,
  no_vote text,
  fiscal text not null,
  argument_for text,
  argument_against text,
  reports text not null,
  full_text text not null,
  notes text not null,
  source_url text not null,
  yes_count integer,
  no_count integer,
  primary key (state, election_date, number)
);

create table state_bill_counts (
  state text not null,
  session text not null,
  reported_total integer not null,
  checked_at text not null,
  primary key (state)
);

create table state_legislators (
  id text not null,
  name text not null,
  party text,
  state text not null,
  chamber text,
  district text,
  title text,
  photo_url text,
  email text,
  openstates_url text,
  current integer not null,
  offices text not null,
  links text not null,
  primary key (id)
);
create index state_legislators_state_idx on state_legislators (state, chamber, district);

create table state_committees (
  id text not null,
  state text not null,
  name text not null,
  chamber text,
  classification text not null,
  parent_id text,
  url text,
  member_count integer not null,
  primary key (id)
);
create index state_committees_state_idx on state_committees (state);

create table state_committee_members (
  committee_id text not null,
  seq integer not null,
  person_id text,
  name text not null,
  role text,
  primary key (committee_id, seq)
);
create index state_committee_members_person_id_idx on state_committee_members (person_id);

create table state_executives (
  id text not null,
  state text not null,
  name text not null,
  party text,
  role text not null,
  photo_url text,
  email text,
  offices text not null,
  links text not null,
  start_date text,
  primary key (id)
);
create index state_executives_state_idx on state_executives (state);

create table state_sessions (
  state text not null,
  identifier text not null,
  name text,
  classification text,
  start_date text,
  end_date text,
  primary key (state, identifier)
);

create table state_court_cases (
  cluster_id integer not null,
  court_id text not null,
  state text not null,
  case_name text not null,
  case_name_full text,
  docket_number text,
  date_filed text not null,
  date_argued text,
  citations text not null,
  url text not null,
  judges text,
  opinion_types text not null,
  dissents integer not null,
  concurrences integer not null,
  per_curiam integer not null,
  summary text,
  opinion_ids text not null,
  keywords text,
  opening text,
  separate_opinions text,
  primary key (cluster_id)
);
create index state_court_cases_state_idx on state_court_cases (state);

create table state_executive_orders (
  state text not null,
  number integer not null,
  title text not null,
  signed_date text,
  governor text,
  revokes text,
  url text not null,
  register text,
  summary text,
  reason text,
  label text not null,
  primary key (state, number)
);

create table state_budgets (
  state text not null,
  newest_year integer not null,
  source_updated_at text,
  checked_at text not null,
  primary key (state)
);

create table state_budget_lines (
  state text not null,
  fiscal_year integer not null,
  account text not null,
  department text not null,
  account_name text not null,
  cabinet text not null,
  category text not null,
  enacted real not null,
  supplemental real not null,
  total_enacted real not null,
  available real not null,
  spent real not null,
  fund text not null,
  primary key (state, fiscal_year, account, department)
);
create index state_budget_lines_account_idx on state_budget_lines (account);

create table town_budgets (
  state text not null,
  town text not null,
  fiscal_year integer not null,
  property_tax real not null,
  state_revenue real not null,
  federal_revenue real not null,
  fund_balance real not null,
  other_revenue real not null,
  total_revenue real not null,
  education real not null,
  debt_service real not null,
  contingency real not null,
  other_spending real not null,
  total_spending real not null,
  mill_rate real,
  mill_rate_vehicles real,
  tax_collection_rate real,
  adopted_on text,
  primary key (state, town, fiscal_year)
);
create index town_budgets_town_idx on town_budgets (town);

create table council_districts (
  city text not null,
  district integer not null,
  name text,
  source text,
  source_updated text,
  geojson text,
  primary key (city, district)
);

create table city_311_reports (
  city text not null,
  report text not null,
  primary key (city)
);

create table city_budget_lines (
  kind text not null,
  cabinet text not null,
  dept text not null,
  grouping text not null,
  line text not null,
  fiscal_year integer not null,
  basis text not null,
  amount real not null,
  city text not null,
  primary key (city, kind, cabinet, dept, grouping, line, fiscal_year, basis)
);
create index city_budget_lines_dept_idx on city_budget_lines (dept);

create table capital_projects (
  proj_id text not null,
  plan text not null,
  first_year integer,
  department text,
  name text not null,
  scope text,
  status text,
  neighborhood text,
  pm_department text,
  total_budget real not null,
  spent real not null,
  year0 real not null,
  year1 real not null,
  years_2_5 real not null,
  external_funds real not null,
  city text not null,
  left_plan_on text,
  primary key (city, proj_id)
);
create index capital_projects_proj_id_idx on capital_projects (proj_id);

create table local_capital_documents (
  city text not null,
  fiscal_year integer not null,
  stage text not null,
  title text not null,
  source_url text not null,
  plan_years text,
  plan text,
  primary key (city, fiscal_year, stage)
);

create table local_capital_items (
  city text not null,
  fiscal_year integer not null,
  stage text not null,
  seq integer not null,
  department text not null,
  category text,
  title text not null,
  description text,
  borrowing real not null,
  cash real not null,
  new_authorization real not null,
  prior_authorization real not null,
  grants real not null,
  primary key (city, fiscal_year, stage, seq)
);

create table local_committees (
  id text not null,
  city text not null,
  slug text not null,
  name text not null,
  description text,
  url text,
  primary key (id)
);
create index local_committees_city_idx on local_committees (city);

create table local_committee_members (
  committee_id text not null,
  seq integer not null,
  official_id text,
  name text not null,
  role text,
  primary key (committee_id, seq)
);

create table local_matters (
  seq integer primary key, -- the row the search index points at
  id text not null,
  city text not null,
  matter_id integer not null,
  file_number text,
  title text not null,
  type text,
  status text,
  body text,
  intro_date text,
  agenda_date text,
  passed_date text,
  legistar_url text,
  last_modified text,
  latest_action_date text,
  latest_action_text text,
  unique (id)
);
create index local_matters_city_idx on local_matters (city, latest_action_date);

create table local_matter_actions (
  matter_id text not null,
  seq integer not null,
  action_date text,
  action_name text,
  action_text text,
  body text,
  passed text,
  event_id integer,
  primary key (matter_id, seq)
);

create table local_matter_sponsors (
  matter_id text not null,
  official_id text not null,
  name text,
  sequence integer,
  primary key (matter_id, official_id)
) without rowid;
create index local_matter_sponsors_official_id_idx on local_matter_sponsors (official_id);

create table local_meetings (
  id text not null,
  city text not null,
  event_id integer not null,
  body text,
  starts_at text,
  date text not null,
  time text,
  location text,
  agenda_url text,
  minutes_url text,
  legistar_url text,
  status text,
  last_modified text,
  committees text not null,
  primary key (id)
);
create index local_meetings_city_idx on local_meetings (city, date);

create table local_meeting_items (
  meeting_id text not null,
  seq integer not null,
  matter_id text,
  file_number text,
  title text not null,
  primary key (meeting_id, seq)
);
create index local_meeting_items_matter_id_idx on local_meeting_items (matter_id);

create table local_officials (
  id text not null,
  city text not null,
  person_id integer,
  name text not null,
  first_name text,
  last_name text,
  seat text,
  district integer,
  title text,
  email text,
  photo_url text,
  start_date text,
  end_date text,
  current integer not null,
  primary key (id)
);
create index local_officials_city_idx on local_officials (city);

create table local_operating_documents (
  city text not null,
  fiscal_year integer not null,
  stage text not null,
  title text not null,
  source_url text not null,
  columns text not null,
  primary key (city, fiscal_year)
);

create table local_operating_lines (
  city text not null,
  fiscal_year integer not null,
  kind text not null,
  seq integer not null,
  grp text not null,
  label text not null,
  amounts text not null,
  primary key (city, fiscal_year, kind, seq)
);

create table local_votes (
  id text not null,
  city text not null,
  matter_id text,
  meeting_id text,
  meeting_date text,
  question text,
  result text,
  yea_total integer not null,
  nay_total integer not null,
  present_total integer not null,
  absent_total integer not null,
  source_url text,
  primary key (id)
);
create index local_votes_matter_id_idx on local_votes (matter_id);
create index local_votes_city_idx on local_votes (city, meeting_date);

create table local_vote_positions (
  vote_id text not null,
  official_id text not null,
  position text not null,
  primary key (vote_id, official_id)
);
create index local_vote_positions_official_id_idx on local_vote_positions (official_id);

create table zba_appeals (
  boa_apno text not null,
  parent_apno text,
  address text,
  neighborhood text,
  zip text,
  ward text,
  zoning_district text,
  appeal_type text,
  status text,
  description text,
  received_date text,
  hearing_date text,
  decision text,
  final_decision_date text,
  closed_date text,
  deferrals integer not null,
  city text not null,
  primary key (city, boa_apno)
);
create index zba_appeals_boa_apno_idx on zba_appeals (boa_apno);

create table zba_decision_counts (
  neighborhood text not null,
  decision text not null,
  cases integer not null,
  city text not null,
  primary key (city, neighborhood, decision)
);
-- Council matter search: every word begins a word of the number or title.
create virtual table local_matters_fts using fts5(
  file_number, title, content = '', contentless_delete = 1, tokenize = 'porter unicode61', prefix = '2 3'
);
create trigger local_matters_index_insert after insert on local_matters begin
  insert into local_matters_fts (rowid, file_number, title) values (new.seq, coalesce(new.file_number, ''), new.title);
end;
create trigger local_matters_index_update after update of file_number, title on local_matters
when old.file_number is not new.file_number or old.title is not new.title
begin
  delete from local_matters_fts where rowid = old.seq;
  insert into local_matters_fts (rowid, file_number, title) values (new.seq, coalesce(new.file_number, ''), new.title);
end;
create trigger local_matters_index_delete after delete on local_matters begin
  delete from local_matters_fts where rowid = old.seq;
end;

-- As the views of the same names in Supabase. SQLite's sums are inexact, hence the rounding to cents.
create view state_bill_coverage as
select c.state, c.session, c.reported_total, c.checked_at,
       (select count(*) from state_bills b where b.state = c.state and b.session = c.session) as loaded
  from state_bill_counts c;

create view state_budget_totals as
select state, fiscal_year, cabinet, category, count(*) as accounts, round(sum(enacted), 2) as enacted,
       round(sum(supplemental), 2) as supplemental, round(sum(total_enacted), 2) as total_enacted, round(sum(available), 2) as available,
       round(sum(spent), 2) as spent
  from state_budget_lines group by state, fiscal_year, cabinet, category;

create view state_budget_accounts as
select state, fiscal_year, account, max(account_name) as account_name,
       max(case when nth = 1 then department end) as department, max(case when nth_cabinet = 1 then cabinet end) as cabinet,
       max(category) as category, round(sum(enacted), 2) as enacted, round(sum(supplemental), 2) as supplemental,
       round(sum(total_enacted), 2) as total_enacted, round(sum(available), 2) as available, round(sum(spent), 2) as spent, max(fund) as fund
  from (select l.*, row_number() over (
                 partition by state, fiscal_year, account
                 order by total_enacted desc nulls first, spent desc nulls first, department collate nocase) as nth,
               row_number() over (
                 partition by state, fiscal_year, account
                 order by total_enacted desc nulls first, spent desc nulls first, cabinet collate nocase) as nth_cabinet
          from state_budget_lines l)
 group by state, fiscal_year, account;
