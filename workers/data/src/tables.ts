/**
 * The public tables copied whole from Supabase (docs/decisions.md §149): what the ingest may
 * write and what the site may read. Everything here is public record; nothing about a user
 * belongs in this list. A test compares it with the migrations and with Supabase.
 */
export type Kind = 'text' | 'int' | 'real' | 'bool' | 'json';

export interface Table {
  /** The column whose value names a group of rows sent and replaced together; none if the copy is made elsewhere. */
  group: string | null;
  key: string[];
  columns: Map<string, Kind>;
}

/** Columns are separated by spaces; "name:kind" for anything but text. */
const table = (group: string | null, key: string, columns: string): Table => ({
  group,
  key: key.split(' '),
  columns: new Map(
    columns.split(' ').map((c) => {
      const [name, kind = 'text'] = c.split(':');
      return [name!, kind as Kind];
    }),
  ),
});

// prettier-ignore
const TABLES: Record<string, Table> = {
  committees: table('code', 'code', 'code parent_code chamber name url jurisdiction address phone current:bool'),
  committee_members: table('committee_code', 'committee_code member_id', 'committee_code member_id side rank:int title'),
  committee_meetings: table('id', 'id', 'id congress:int chamber event_id date title meeting_type status location committee_codes:json committee_names:json witnesses:json bill_ids:json video_url url source_updated_at'),
  member_finance: table('member_id', 'member_id', 'member_id candidate_id committee_id committee_name election_year:int period:int coverage_start coverage_end last_report receipts:real disbursements:real cash_on_hand:real debts:real individual_small:real individual_large:real pacs:real party:real self_funding:real transfers:real by_size:json in_state:real out_of_state:real top_states:json top_employers:json top_committees:json'),
  nominations: table('id', 'id', 'id congress:int number:int part:int citation description nominee position organization is_military:bool received_date latest_action_date latest_action_text status source_updated_at'),
  executive_orders: table('document_number', 'document_number', 'document_number eo_number:int title president president_name signing_date publication_date citation html_url pdf_url abstract notes revokes:json revoked_by:json'),
  scotus_cases: table('cluster_id', 'cluster_id', 'cluster_id:int docket_id:int case_name case_name_full docket_number date_filed date_argued term:int citations:json url judges opinion_types:json dissents:int concurrences:int per_curiam:bool syllabus revision:bool opinion_ids:json syllabus_text separate_opinions:json opinion_lineup opinions_checked_at'),
  scotus_outcomes: table('scdb_case_id', 'scdb_case_id', 'scdb_case_id term:int docket us_cite case_name date_decision party_winning:int case_disposition:int decision_type:int maj_votes:int min_votes:int release issue:int issue_area:int law_supp:int'),
  federal_agency_budgets: table('toptier_code', 'toptier_code', 'toptier_code name abbreviation slug fiscal_year:int fiscal_quarter:int budget_authority:real obligated:real outlays:real share:real justification_url'),
  federal_area_spending: table('state', 'area fiscal_year', 'area fiscal_year:int state district:int contracts:real grants:real other:real population:int'),
  federal_mts_lines: table('record_date', 'record_date line', 'record_date line:int section level:int kind label month:real fytd:real prior_fytd:real'),
  ballot_questions: table('state', 'state election_date number', 'state election_date number:int kind title question summary:json yes_vote no_vote fiscal:json argument_for:json argument_against:json reports:json full_text:json notes:json source_url yes_count:int no_count:int'),
  state_bill_counts: table('state', 'state', 'state session reported_total:int checked_at'),
  state_legislators: table('id', 'id', 'id name party state chamber district title photo_url email openstates_url current:bool offices:json links:json'),
  state_committees: table('id', 'id', 'id state name chamber classification parent_id url member_count:int'),
  state_committee_members: table('committee_id', 'committee_id seq', 'committee_id seq:int person_id name role'),
  state_executives: table('id', 'id', 'id state name party role photo_url email offices:json links:json start_date'),
  state_sessions: table('state', 'state identifier', 'state identifier name classification start_date end_date'),
  state_court_cases: table('cluster_id', 'cluster_id', 'cluster_id:int court_id state case_name case_name_full docket_number date_filed date_argued citations:json url judges opinion_types:json dissents:int concurrences:int per_curiam:bool summary opinion_ids:json keywords opening separate_opinions:json'),
  state_executive_orders: table('state', 'state number', 'state number:int title signed_date governor revokes url register summary reason label'),
  state_budgets: table('state', 'state', 'state newest_year:int source_updated_at checked_at'),
  state_budget_lines: table('account', 'state fiscal_year account department', 'state fiscal_year:int account department account_name cabinet category enacted:real supplemental:real total_enacted:real available:real spent:real fund'),
  town_budgets: table('town', 'state town fiscal_year', 'state town fiscal_year:int property_tax:real state_revenue:real federal_revenue:real fund_balance:real other_revenue:real total_revenue:real education:real debt_service:real contingency:real other_spending:real total_spending:real mill_rate:real mill_rate_vehicles:real tax_collection_rate:real adopted_on'),
  council_districts: table('city', 'city district', 'city district:int name source source_updated geojson'),
  city_311_reports: table('city', 'city', 'city report:json'),
  city_budget_lines: table('dept', 'city kind cabinet dept grouping line fiscal_year basis', 'kind cabinet dept grouping line fiscal_year:int basis amount:real city'),
  capital_projects: table('proj_id', 'city proj_id', 'proj_id plan first_year:int department name scope status neighborhood pm_department total_budget:real spent:real year0:real year1:real years_2_5:real external_funds:real city left_plan_on'),
  local_capital_documents: table('city', 'city fiscal_year stage', 'city fiscal_year:int stage title source_url plan_years:json plan:json'),
  local_capital_items: table('city', 'city fiscal_year stage seq', 'city fiscal_year:int stage seq:int department category title description borrowing:real cash:real new_authorization:real prior_authorization:real grants:real'),
  local_committees: table('id', 'id', 'id city slug name description url'),
  local_committee_members: table('committee_id', 'committee_id seq', 'committee_id seq:int official_id name role'),
  local_matters: table('id', 'id', 'id city matter_id:int file_number title type status body intro_date agenda_date passed_date legistar_url last_modified latest_action_date latest_action_text'),
  local_matter_actions: table('matter_id', 'matter_id seq', 'matter_id seq:int action_date action_name action_text body passed event_id:int'),
  local_matter_sponsors: table('matter_id', 'matter_id official_id', 'matter_id official_id name sequence:int'),
  local_meetings: table('id', 'id', 'id city event_id:int body starts_at date time location agenda_url minutes_url legistar_url status last_modified committees:json'),
  local_meeting_items: table('meeting_id', 'meeting_id seq', 'meeting_id seq:int matter_id file_number title'),
  local_officials: table('id', 'id', 'id city person_id:int name first_name last_name seat district:int title email photo_url start_date end_date current:bool'),
  local_operating_documents: table('city', 'city fiscal_year', 'city fiscal_year:int stage title source_url columns:json'),
  local_operating_lines: table('city', 'city fiscal_year kind seq', 'city fiscal_year:int kind seq:int grp label amounts:json'),
  local_votes: table('id', 'id', 'id city matter_id meeting_id meeting_date question result yea_total:int nay_total:int present_total:int absent_total:int source_url'),
  local_vote_positions: table('vote_id', 'vote_id official_id', 'vote_id official_id position'),
  zba_appeals: table('boa_apno', 'city boa_apno', 'boa_apno parent_apno address neighborhood zip ward zoning_district appeal_type status description received_date hearing_date decision final_decision_date closed_date deferrals:int city'),
  zba_decision_counts: table('city', 'city neighborhood decision', 'neighborhood decision cases:int city'),
  feed_events: table('id', 'id', 'id:int target_type target_id kind member_type member_id occurred_at summary payload:json dedupe_key'),

  // Written by the Congress ingest (§148), readable here.
  members: table(null, 'bioguide_id', 'bioguide_id name sort_name party party_name state district:int chamber current:bool photo_url website phone office contact_form social:json'),

  // Views.
  published_discussions: table(null, 'id', 'id title prompt jurisdiction district:int target_type target_id status residency_required:bool opens_at closes_at created_at'),
  state_bill_coverage: table(null, 'state', 'state session reported_total:int checked_at loaded:int'),
  state_budget_totals: table(null, 'state fiscal_year cabinet category', 'state fiscal_year:int cabinet category accounts:int enacted:real supplemental:real total_enacted:real available:real spent:real'),
  state_budget_accounts: table(null, 'state fiscal_year account', 'state fiscal_year:int account account_name department cabinet category enacted:real supplemental:real total_enacted:real available:real spent:real fund'),
};

export const tableOf = (name: string): Table | undefined => (Object.hasOwn(TABLES, name) ? TABLES[name] : undefined);

/** The tables Supabase's copy fills. */
export const COPIED = Object.entries(TABLES)
  .filter(([, t]) => t.group !== null)
  .map(([name]) => name);
