-- D1 keeps every state session (docs/decisions.md §146), so lists, search and counts name
-- the session they mean (§147). These indexes replace two that led with the state alone:
-- one for a session's bills by latest action, one that answers the per-session counts
-- without reading the bills. About 227,000 index rows written, once; no upstream requests.
drop index state_bills_state_latest_idx;
create index state_bills_session_latest_idx
  on state_bills (state, session, filler, latest_action_date desc, id);

drop index state_bills_updated_idx;
create index state_bills_session_updated_idx on state_bills (state, session, updated_at);
