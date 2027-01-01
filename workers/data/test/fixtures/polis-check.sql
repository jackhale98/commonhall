-- What the Pol.is privacy check needs in CI: an open discussion for Boston residents, about a
-- bill, and a bill each of Congress and a state (the site doesn't build without any).
insert into bills (id, congress, bill_type, number, title, status) values ('119-hr-1', 119, 'hr', 1, 'A bill to test with', 'introduced');
insert into state_bills (id, state, session, identifier, title) values ('ocd-bill/00000000-0000-0000-0000-000000000001', 'MA', '194th', 'H 1', 'A state bill to test with');
insert into discussions (id, title, prompt, jurisdiction, target_type, target_id, status, residency_required, created_at, updated_at, opened_at)
values ('polis-check', 'Should this be private?', 'An example discussion for the privacy check.', 'ma-boston', 'bill', '119-hr-1', 'open', 1,
        '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');
