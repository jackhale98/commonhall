# Decisions log

Where the build plan proved wrong or underspecified, the change and the reason are
recorded here. Newest last.

## 1. Paginate Congress.gov by offset, not by following `pagination.next`

**Plan:** follow `pagination.next` until absent.
**Finding:** the live API returns malformed `next` links, with the path repeated
inside the query string, e.g.
`https://api.congress.gov/v3/bill/119?/bill/119?limit=3&sort=updateDate desc&offset=3&limit=3&format=json`
(recorded in `packages/congress-client/test/fixtures/congress/bills-list.json`).
**Decision:** `next` is used only as the "more pages exist" signal; the client
requests the next page itself by advancing `offset`. It also stops when
`offset >= pagination.count`.

## 2. List-level `updateDate` is a date, not a date-time

**Finding:** bill list items carry `updateDate: "2026-10-08"` (no time), even though
`fromDateTime` filters on the full timestamp.
**Decision:** the bill cursor is not "max `updateDate` seen". Each run works
through a fixed window `[from, to]` where `to` is the time the window opened. If a
run stops early (budget or time), it stores the window and the IDs already
processed; the next run lists the same window again from the start (one request
per 250 bills) and skips those IDs. When a window completes, the cursor becomes
`to` minus five minutes of overlap.

Resuming by *offset* was tried first and rejected: when an already-processed
bill is updated again it leaves the window, every later item shifts left, and
the bills that shift past the stored offset are skipped for good. A test
(`supabase/tests/sync-bills.test.ts`) covers this case.

## 3. Census geocoder: pin the district layer to the sitting Congress

**Finding:** the default `Current_Current` vintage already returns
"120th Congressional Districts" (mid-decade redistricting). An Austin address is
TX-10 on those lines but TX-37 for the sitting 119th Congress.
**Decision:** the geocoder looks for the layer named for the current Congress and
falls back through older vintages (`ACS2025_Current`, `ACS2024_Current`, …) until
it finds it. State legislative districts keep the newest lines. Federal reps come
from our own `members` table by state and district; state legislators come from
Open States `people.geo` by coordinates.

## 4. House roll-call member positions arrive in one response

**Plan:** fetch `/members` per vote in two pages.
**Finding:** the recorded response for 119-1-17 returns all 434 positions with no
`pagination` block, even with `limit=250`.
**Decision:** the client still loops defensively (by offset) in case that changes,
but expects one request per vote.

## 5. Shared hourly request budget

The backfill (GitHub Actions) and the hourly sync (Edge Function) use the same
Congress.gov key, so per-run caps alone could exceed 5,000 requests/hour together.
**Decision:** every job records its requests in `api_usage` (per API, per clock
hour) and starts with `min(own cap, 4,500 − used this hour)`.

## 6. Job locks are leases, not advisory locks

Edge Functions may connect through a transaction-mode pooler, where session-level
advisory locks are not reliable. `sync_lock` holds a lease with an expiry
(`try_sync_lock` / `release_sync_lock`), so a crashed run's lock frees itself.

## 7. Vote pages use a query-string route

**Plan:** `/votes/[id]/`, client-rendered.
**Decision:** GitHub Pages cannot serve an arbitrary path without a prerendered
file, so the client-rendered vote page lives at `/vote/?id=house-119-2-80`
(mirroring the `/bill/?id=…` fallback).

## 8. `sync-federal` runs every 10 minutes, not hourly

**Plan:** hourly Edge Function, stop at 3,500 requests.
**Finding:** Edge Functions on the free plan stop at 150 s of wall-clock time, so
one run can make only a few hundred requests even with a little concurrency.
**Decision:** pg_cron calls `sync-federal` every 10 minutes. Each run stops after
120 s (`SYNC_TIME_LIMIT_MS`) or 580 requests (`SYNC_FEDERAL_RUN_CAP`), whichever
comes first, syncing three bills at a time; six runs an hour stay near 3,500
requests. "Within one hour of updateDate" still holds.

## 9. A 429 pauses the job instead of retrying

api.data.gov answers 429 when the key's hourly quota is spent, so retrying inside
a run only wastes the run. A 429 is retried only when `Retry-After` is 30 s or
less; otherwise the client throws `RateLimitedError` (a kind of
`BudgetExhaustedError`), marks the budget spent, and the job checkpoints and
resumes on its next run. 5xx and network errors are still retried with
exponential backoff; other 4xx are not retried.

## 10. Jobs connect to Postgres directly; Actions uses the pooler URL

The sync code writes with postgres.js (transactions, conditional upserts) rather
than through PostgREST with the service-role key. Edge Functions get
`SUPABASE_DB_URL` automatically. The backfill in GitHub Actions needs a
`SUPABASE_DB_URL` secret, and it must be the **Supavisor session pooler** URL
(IPv4), because Actions runners cannot reach the IPv6-only direct database host.
`SUPABASE_SERVICE_ROLE_KEY` is not needed by any job so far.

## 11. Backfill walks bill numbers instead of paging the list

Bill numbers are assigned densely in order of introduction, so the backfill
iterates `1..max` per bill type with a cursor of (type, next number). This is
stable while the list endpoint's order is not, and gaps are simple 404s. When it
finishes, it sets the hourly sync's cursor to the backfill's start time minus
the overlap, so changes made during the (day-long) backfill are picked up.

## 12. Scheduled functions authenticate with a shared secret

Gateway JWT verification accepts any valid project JWT, including the public
anon key, so it cannot protect the sync functions. They are deployed with
`verify_jwt = false` and require an `x-sync-secret` header that matches the
`SYNC_SECRET` function secret; pg_cron reads the same value from Vault.

## 13. No Deno lockfile for Edge Functions

Supabase's edge runtime (Deno 2.1-compatible) cannot read lockfiles written by
newer Deno CLIs. `supabase/functions/deno.json` sets `"lock": false` and pins
exact npm versions in its import map instead.

## 14. "Unread" compares when we recorded an event, not when it happened

**Plan:** unread = `occurred_at > feed_reads.last_seen_at`.
**Finding:** `occurred_at` is the upstream date (actions only carry a calendar
date). An action dated today but synced at 3 pm would already look "read" to
someone who checked the feed at noon.
**Decision:** `feed_events` has both `occurred_at` (display and ordering) and
`created_at` (when the sync recorded it); unread is
`created_at > last_seen_at`.

## 15. Feed events can name a legislator

`feed_events.member_type` / `member_id` record the legislator an event is about
(the sponsor of a new bill, a new cosponsor). The `feed` view unions events on
followed targets with events about followed legislators, so following a member
shows their new bills and cosponsorships without per-follower rows. The
Library of Congress's copy of a chamber action ("Passed/agreed to in House: …")
shares a dedupe key with the chamber's own entry, so followers see one event.

## 16. Pending follows live in localStorage; magic links use the implicit flow

**Plan:** remember the intended follow in `sessionStorage`.
**Finding:** magic links usually open in a new tab (or another device), where
`sessionStorage` is empty.
**Decision:** the pending follow is kept in `localStorage` for at most an hour
and cleared once used. Auth uses supabase-js's implicit flow so a link opened
in a different browser or device still signs in (PKCE requires the same
browser that requested the link).

## 17. Account deletion goes through an Edge Function

Deleting a row in `auth.users` needs the service role, so `delete-account`
identifies the caller from their access token and deletes them with the Auth
admin API. Follows, profile and read marker go with them via `ON DELETE
CASCADE`.

## 18. supabase-js loads only for signed-in users

Public pages read Supabase with a ~1 KB PostgREST helper. Islands check for a
stored session (`localStorage['civic-auth']`) before importing supabase-js, so
anonymous visitors never download it. A user can follow at most 500 items.

## 19. House votes: Congress.gov coverage, positions-based totals

The Congress.gov House roll-call endpoints cover votes tied to legislation; the
Clerk's other roll calls (Speaker elections, quorum calls, some procedural
votes) are not in the API, so they are not in v1. Adding them would mean reading
`clerk.house.gov` XML, a new data source, so it is left for the owner to decide.
House totals are computed from the member positions; `scripts/verify-votes.ts`
compares stored totals with the Clerk's XML (and Senate totals with senate.gov's
XML and vote menu). Senate totals are taken from each file's `<count>` block.

## 20. Senators who leave mid-Congress

Senate XML identifies senators by LIS ID, and congress-legislators' *current*
file drops senators as soon as they leave (two did in 2026). The backfill
also reads `legislators-historical.json` (13 MB) to store exact LIS IDs for
anyone who served this Congress; the daily Edge Function skips that file and
the vote sync falls back to last name + state among senators in `members`.

## 21. Followed members' votes are computed, not stored per member

As the plan specifies, the `feed` view joins `vote_positions` for followed
members, so there are no per-member vote events. Each vote on a bill writes one
`feed_events` row for that bill. Vote-with-party rates come from the
`member_vote_stats` view (majority of the member's own party among yea/nay
votes; not shown for independents).

## 22. Open States: daily budget, rotation, and no page offsets

Open States does not publish its free-tier limits, and they are low. `sync-state`
runs several short times each night (pg_cron, 1–6 a.m. Eastern), spends at most
`OPENSTATES_DAILY_BUDGET` requests per UTC day (default 450, shared through
`api_usage`), spaces requests `OPENSTATES_MIN_INTERVAL_MS` apart (default
1.1 s, 7 s since §153), and caps pages per state per run. States that users follow or saved in
their profile go first, then the least recently synced. The first full load of
all 51 legislatures therefore takes several nights; after that, each night is
incremental.

Bills are requested oldest-update first with `updated_since` set to the last
`updated_at` seen, always page 1, so bills that change mid-run cannot be skipped.
A page full of identical timestamps steps through pages at that timestamp. When
a state starts a new session, its previous session's bills are deleted (the plan
keeps only the current session). New-bill feed events are written only after a
state's first full load, so the initial import does not create tens of thousands
of events.

## 23. Find my reps

Census Geocoder → districts for the sitting Congress (see §3) → senators and
House member from our `members` table → state legislators from Open States
`people.geo` by coordinates, falling back to matching the Census state-district
numbers in `state_legislators`. Legislators returned by `people.geo` are upserted
so they can be followed. Addresses are never stored or logged server-side;
`people.geo` results are cached by coordinates rounded to about 100 m for 30
days, and uncached Open States lookups are capped at 120 per hour (30 since #139). A signed-in
user can save the matched address and districts to `profiles`; the account page
then lists their representatives from our own tables without calling any API.

State bills and legislators have no page of their own on the site (the plan
calls for trimmed state data); they link to Open States and can be followed.
(Superseded for state bills by #27: notable and followed state bills now have
pages.)

## 24. Acceptance checks as scripts

`npm run verify:votes` (Phase 4) and `npm run verify:reps` (Phase 5) run the
acceptance checks against a real database. During development they passed for
17 roll calls (1 House, 16 Senate; the House sample was limited by DEMO_KEY)
and for 11 addresses in 10 states and DC (federal members; state legislators
need an Open States key).

## 25. Demo build without a database

So the site can be tried before any keys exist, a build with no Supabase
configuration and `PUBLIC_DEMO=true` (set automatically by the Pages workflow when
the `PUBLIC_SUPABASE_URL` variable is empty) reads `site/src/data/demo.json`, a
snapshot of the seed database, instead of PostgREST. Vote pages, normally
client-rendered at `/vote/?id=…`, are prerendered at `/votes/{id}/` in this mode
because there is no live database to query; bill search filters the sample in
the browser; follow buttons, the feed, accounts and Find my reps are hidden.
The snapshot is read only at build time and is not shipped to browsers.

## 26. Build guide rev2: one pull request, existing package names

Rev2 of the build guide (Massachusetts, Boston, discussions, hybrid rendering)
asks for one pull request per phase. This work was developed on a single
designated branch, so it lands as one pull request with a section and acceptance
evidence per phase. The Legistar client lives in `packages/congress-client` next to
the other typed clients rather than in a renamed `packages/clients`, to avoid
churn in every import.

## 27. Hybrid rendering: only notable items are prerendered

Prerendering every bill of a Congress (15,000+) and every state bill would push
the site past the 300 MB budget. The database decides what is notable, in three
id-only views that the build reads with the anon key:

- `bills_prerender`: current-Congress bills past introduction and committee
  (status, or an action text showing a committee report or calendar placement),
  plus any bill with a published discussion or at least one follower.
- `state_bills_prerender`: Massachusetts bills that were reported, passed or
  enacted, plus any state bill that is discussed or followed. Other states get
  pages only when discussed or followed (state bills had no pages before; they
  linked to Open States).
- `local_matters_prerender`: council matters that are discussed or followed.
  Council business is mostly resolutions adopted the day they are filed, so
  "reported by committee" does not apply.

The views are not `security_invoker`: they count follows across users but expose
ids only. Everything else is served by client-rendered fallbacks
(`/bill/?id=`, `/state-bill/?…`, `/boston/matter/?id=`, `/discussion/?id=`).
The 404 page forwards clean URLs to them, and each fallback reads
`/prerendered.json` and goes back to the clean URL if the item has a page (for
example after a rebuild), so shared links settle on the URL with the better
preview. The deploy workflow fails above 300 MB. With the seed data the real
build has 632 pages (14 MB); the demo prerenders everything in its snapshot.

## 28. Boston: Legistar has no council seats

Legistar's office records say who is on the City Council but not which seat they
hold. Seats come from `supabase/data/boston-council-seats.json` (Legistar person
id → district or at-large), checked against boston.gov in October 2026 (District
7 is Miniard Culpepper since January 2026; the Analyze Boston district layer still
names his predecessor). `sync-boston` logs any sitting councilor missing from the
map so the file is updated after elections and vacancies.

## 29. Boston: no roll-call votes in Legistar

Boston records roll calls in meeting minutes (PDF), not as Legistar votes: no
event item has `EventItemRollCallFlag` set and `/votes` is empty for the council.
`local_votes` and the vote ingest exist and are tested, so votes appear if the
Clerk starts recording them, but the guide's "five Boston votes" acceptance check
cannot be met from Legistar. Matter pages say so and link to Legistar. Parsing
minutes PDFs would be a new data source and is left for the owner to decide.

## 30. Boston: only legislative matter types

The council's Legistar body also holds agendas, minutes, reports, communications
and appointments. `sync-boston` keeps ordinances, resolutions, orders, hearing
orders, home rule petitions and similar (`LEGISLATIVE_TYPES`) and skips the rest
without fetching their histories, which keeps the nightly run small.

## 31. Feed: `new_item` alongside `new_bill`

The guide renames the new-legislation event to `new_item`. Existing rows and code
use `new_bill`, so both kinds are allowed: federal and state syncs keep writing
`new_bill`, Boston writes `new_item`, and the feed shows both as new legislation.

## 32. Council districts from Analyze Boston, loaded by script

`npm run load-districts` loads the 2023-2032 council districts from Analyze
Boston into PostGIS (`council_districts`); `council_district_at()` answers
point-in-polygon lookups for Find my reps. Tests and the seed use a copy
simplified to about 20 m (20 KB), which can misplace addresses within a few
metres of a boundary; production loads the full file. Reload after redistricting.

## 33. Find my reps: the Census match is not always the typed address

The Census geocoder returns the address it matched, which can differ from what
was typed (for example "24 Beacon St 02133" matched an address in Hyde Park).
Districts are computed for the matched address, and the result shows it so
users can tell. The Boston acceptance script uses addresses that match exactly.

## 34. Pol.is embed privacy

By default `embed.js` sends `window.location` (query string and fragment
included) as `parent_url` and `document.referrer`. The island sets
`data-parent_url` to the clean URL, reduces `document.referrer` to the site
origin before loading the script, and sets `data-xid` (a random per-user UUID)
only for users who may take part; others get the embed with `ucv`/`ucw` off.
`npm run check:polis` verifies this in a real browser (docs/discussions.md).

## 35. Seed: Massachusetts legislators, no Massachusetts bills

`supabase/seed-local.sql` (generated by `scripts/make-local-seed.ts`) holds real
Boston data from a Legistar sync, the simplified districts, current
Massachusetts legislators from the public-domain openstates/people repository
(the data behind Open States) and two clearly labelled example discussions.
Massachusetts bills need an Open States key, which was not available while
building this, so the seed and demo have none and MA bill pages were checked with
test rows only. They fill in on the first nightly `sync-state` run, which now
handles Massachusetts first.

## 36. Clearing a saved address keeps the profile row

Find my reps used to delete the profile when a user removed their address. The
profile now also holds the user's Pol.is id, so removing the address nulls the
address and district fields instead; deleting the account still removes the row.

## 37. Member photos are hotlinked, not stored

Photos load in the visitor's browser straight from their source; none are
downloaded, committed or copied into the build. Members of Congress use the
Congress.gov image URL from the members sync, falling back to the public-domain
[unitedstates/images](https://github.com/unitedstates/images) portrait for the
bioguide id (the project behind congress-legislators, which we already use), then
to initials. A small handler in the page head swaps in the fallback when an image
fails, so it also works on prerendered pages without hydration. State legislators
use the Open States image. Boston councilors have no photo source in Legistar;
using boston.gov photos would be a new data source and needs the owner's approval.

## 38. Navigation: Boston lives under "States & local"

A top-level "Boston" tab made a single city look like a peer of Congress. The
navigation is now Bills, Members, Votes, States & local, Discuss. Boston pages sit
under States › Massachusetts › Boston, the Massachusetts page has a "Local
government" card, the states index features Massachusetts and Boston, and the home
page shows the levels side by side (Congress, Massachusetts, Boston, all states).
More cities can be added the same way.

## 39. Charts are static SVG rendered at build time

Charts (chamber seats, bill pipeline, vote and party splits, policy areas, the
state tile map, the Boston district map, member and councilor stats) are small
Preact components that render to plain SVG or HTML with no chart library and no
client JavaScript; the same components work inside islands. Party colours appear
only as data marks; the site's brand colour is a neutral teal. Every chart has a
text equivalent (aria-label, legend or a table behind "Show as a table").

## 40. Dark mode for the Pol.is embed

Pol.is has no theme option (`embed.js` reads no colour or theme attribute) and its
pages ignore `prefers-color-scheme`. The frame is cross-origin, so its styles
cannot be changed. In dark mode the site inverts the frame with
`filter: invert(0.92) hue-rotate(180deg)`, following both the system setting and
the site's own theme toggle. Text, buttons and the agree/disagree icons keep their
meaning; any photos inside the embed would look inverted, but conversations here
use Pol.is's generic avatars. If Pol.is adds a dark theme, switch to it.

## 41. Campaign finance from OpenFEC, aggregates only

Approved by the owner. Member pages show FEC data for the member's current
campaign: totals (raised, spent, cash, debt), sources (small and large individual
donations, PACs, party, the candidate's own money, transfers), donation sizes,
in-state versus out-of-state itemized money, the employers donors list, and the
largest PAC contributions. FEC candidate IDs come from congress-legislators
(`id.fec`, matching the member's chamber); the election year is the last year of
the current term.

- Only aggregates and committees are stored and shown. Individual donors' names
  and addresses are never stored, even though the FEC publishes them.
- "Top donor employers" is labelled as personal donations grouped by employer,
  because companies cannot give to candidates directly.
- PAC contributions use itemized receipts on line 11(c) of Form 3 (other
  political committees), summed per committee. ActBlue/WinRed conduit rows, the
  candidate's own joint fundraising committees and bank interest are excluded.
- `sync-finance` runs hourly, refreshes members whose data is over 7 days old
  (never-fetched first, then followed members), 6 requests per member, under an
  hourly cap well inside the 1,000/hour key limit. `updated_at` changes only when
  the numbers do.

## 42. Votes sync newest first

Both chambers load the newest roll calls first, and the Senate (capped per run)
runs before the House, so a partial load already shows recent votes and neither
chamber waits for the other to finish. Stored roll calls are skipped by checking
the database, so the order does not affect resuming.

## 43. Executive orders and nominations

Approved by the owner. `/executive/` shows executive orders (Federal Register API,
no key) and presidential nominations (Congress.gov, the existing key), refreshed
hourly by `sync-executive`.

- Orders since 2009 are shown; the table holds whatever the Federal Register lists
  (1994 onward, about 1,600 rows). Terms are runs of consecutive orders by one
  president, so a second, non-consecutive term counts separately. "Revokes" and
  "Revoked by" come from the Federal Register's disposition notes, read in both
  directions.
- Nominations come from the list endpoint only (one request per 250), which
  carries the description, organization, civilian or military flag and latest
  action. Status is read from the latest action text. Nominee and position are
  parsed from the description for civilian nominations; military promotion lists
  are counted, not listed.
- Senate roll calls on a nomination store `votes.nomination_id` from the vote's
  document (`PN615-2` → `119-pn615-2`), so confirmations link to the recorded vote.
- New tables are read with a fallback at build time: when a migration has not
  reached the database yet, the section shows as not loaded instead of failing
  the build. The site also rebuilds after each Supabase deploy.

## 44. The Supreme Court has its own page

Approved by the owner. The Court is a separate branch, so it has its own page and
menu item ("Court"), not a section of the executive page. Decisions come from
CourtListener's v4 search API (`court_id:scotus`), one row per opinion cluster,
the last five October Terms, refreshed hourly; each run re-reads the last month
because citations and separate opinions are added after release. The token is a
Supabase secret and is sent in a header, never in the URL.

- Opinion types come from CourtListener's index (`lead-opinion`, `dissent`, …).
  Many Supreme Court decisions are stored as one `combined-opinion` document, so
  dissents and concurrences are shown only when listed separately, and the site
  never labels a decision unanimous.
- Nominations to the Court come from the nominations table, so a vacancy and its
  confirmation show up on the Court page too.

## 45. Discussions on orders and rulings; local first

Approved by the owner. Discussions and discussion requests can target an
executive order (Federal Register document number) or a Supreme Court decision
(CourtListener cluster id), alongside bills, Massachusetts bills and Boston council
matters. Each order and decision has its own page (`/executive/orders/{doc}/`,
`/court/cases/{id}/`) carrying the usual "Ask for a public discussion" control, and
the executive and court lists mark items with a discussion. Both are national
(`federal` jurisdiction).

Local discussions come first: the discussions page groups open discussions as
Boston, Massachusetts, then national; the Boston page always has a "Have your say"
section, and the Massachusetts page lists open state and Boston discussions.

## 46. Committees

Approved by the owner. Committees, subcommittees and rosters (with chair and
ranking member) come from congress-legislators, the public-domain source we already
use for member details; the Congress.gov API has no membership data. Its codes map
to Congress.gov system codes (`HSAG` → `hsag00`, subcommittee `15` → `hsag15`).

- Which committees a bill went to is read from the bill's own actions, which name
  their committees, so it costs no extra requests for bills synced from now on.
  Bills loaded earlier are caught up 60 an hour (one actions request each),
  most recently active first. "Reported" is the first action naming the committee
  whose text says it reported the bill.
- Hearings and markups come from Congress.gov's committee-meeting endpoints: the
  list (newest updates first) and one detail request per new or changed meeting.
  The first run reads the last 60 days of updates, which includes everything
  upcoming. The live API names the id `eventId` (the spec says `eventid`).
- `sync-committees` runs hourly within its own cap of Congress.gov requests;
  rosters refresh once a day and are not replaced if the upstream file shrinks
  by more than half. Committees have no top-level menu item (the menu is full);
  they are linked from Members, member and bill pages, the footer and search.

## 47. Open participation in discussions, for now

Requested by the owner. Until the site has a following, anyone may vote and add
statements without an account, and anyone may ask for a discussion. Signed-out
participants are anonymous to this site: no identifier is sent to Pol.is, which
keeps their votes together with its own cookie. "Residents only" is shown as a
request. Signed-out discussion requests use a random per-browser id and a
site-wide cap of 300 an hour. `PUBLIC_OPEN_PARTICIPATION=false` restores sign-in
and residency checks without a code change.

Draft discussions are visible only to maintainers, so the client-rendered
discussion page retries with the signed-in session when the public lookup finds
nothing; that lets maintainers preview a draft (and create its Pol.is
conversation) before opening it.

## 48. Search that finds what people type

Whole-word full-text search missed acronyms and partial words ("EA" did not find
the EARA, but did find summaries mentioning an "EA") and ignored bill numbers.
`search_bills` now: treats a bill number in any common form ("H.R. 677",
"hr677", "s 5") as a lookup; ranks short titles that equal or start with the query
first, then titles containing every word as a word prefix, then ordinary
full-text matches (summaries included); and, only when nothing matches, falls back
to titles whose words are spelled like the query's (pg_trgm word similarity), so
typos work without adding noise to good searches. `search_local_matters` gets the
same prefix matching and docket-number lookups ("2026-1882", "#1882", "1882").

Short titles "for portions of this bill" are no longer chosen as a bill's title
when a whole-bill title exists (H.R. 1 showed as "FEHB Protection Act of 2025").
`bills.titles_rev` records which rule picked each title; `sync-committees`
re-checks older bills 60 an hour.

## 49. Boston loads meetings first and recent matters first

The first Boston load walked every council matter *modified* since January 2024,
oldest first, and only then read meetings. Old matters are touched constantly, so
that was 32,691 matters (about 65,000 requests), re-listed on every run, and with
four short runs a night meetings never arrived. Now each run reads meetings first
(six months back plus everything upcoming on the first run, then changes); the
first matters load walks only matters *introduced* since the start date, newest
first, one page of 100 at a time (about 3,000 legislative matters); afterwards it
follows changes since the load began and ignores older matters that were only
touched. The job runs every 15 minutes; a quiet run costs two list requests.

## 50. The committees page is an explorer with activity charts

The committees page leads with what committees are doing: stat tiles, a weekly
column chart of hearings, markups and other meetings (16 weeks back, 3 ahead,
scheduled weeks lighter), and the busiest committees as stacked bars (subcommittee
meetings counted toward their committee). Both charts are static HTML/CSS with
hover and keyboard tooltips, a legend, and a "Show as a table" view. Meeting types
use their own three colours (`--cat-hearing`, `--cat-markup`, `--cat-other`),
validated for colour-blind separation, lightness, chroma and contrast in light and
dark mode; the site's brand colours failed those checks for this job.

Below the charts, an explorer filters committees and meetings together by search
(committee names, hearing titles, witnesses), chamber, committee (with its
subcommittees), meeting type and time (coming up, last 30 days, this Congress). It
opens on "coming up" only when something is scheduled, otherwise on the last 30
days. Field hearings' addresses arrive from Congress.gov as JSON; they are now
shown as "building, city, state".

## 51. The header search covers orders, hearings, nominees, cases and Boston

The prerendered search index now includes executive orders, Supreme Court
decisions, committee hearings and markups (the past year and anything scheduled),
civilian nominations and recent Boston council matters, alongside members, states
and pages. It is about 66 KB gzipped. Bills are too many to prerender, so while
you type the palette also asks `search_bills` for the top matches (debounced, two
characters or more) and lists them after the instant hits, followed by "Search all
bills".

## 52. Supreme Court decisions load a month at a time

The first load asked CourtListener for every decision since October 2020 in one
paged query, and production stopped at 100 (June 2025 onward). The load now asks
for one calendar month per request, oldest first, recording each finished month
in the cursor (`filledThrough`), so it resumes where it stopped and no query
comes near a paging limit. About 73 requests (CourtListener's limits have since
tightened; see §74). Existing installs have no `filledThrough` yet, so their next run
fills the missing years. After the load, each run re-reads the last 30 days as
before.

## 53. The finance job fills missing FEC ids itself

Members' FEC candidate ids come from congress-legislators through the daily
members sync, which also needs Congress.gov requests and can lose them to a
running backfill. After the finance feature shipped, no member had an id yet, so
finance had nothing to fetch. Once a day, when any current member lacks an id,
`sync-finance` now reads `legislators-current.json` (a static file outside every
request budget) and fills only the missing ids and election years.

## 54. The project is named CommonHall

The site moved to commonhall.org and the default site name is now CommonHall
(`PUBLIC_SITE_NAME` still overrides it). The repository is renamed
`jackhale98/commonhall`; the footer link, the user agent sent to data providers and
the docs use the new name. Internal names stay as they were: the `@civic/*`
workspace packages and the `civic.*` browser storage keys, since renaming them
would churn every import and sign visitors out or reset their saved choices.

## 55. A calmer home page; search and filters for orders and decisions

The home page lost its repeated parts: the "Find your representatives" button (the
lookup is further down), the topic chips (the bills page has topics), and the "Every
level of government" cards (the header has every section). Its search box now opens
the full header search (bills, people, hearings, orders, cases, Boston) and falls back
to the bill search without JavaScript. The numbers row covers all three branches:
bills, new laws, votes, executive orders this term, decisions in the latest Supreme
Court term and committee hearings in the last 30 days. On phones the bill, discussion
and vote lists are shortened.

The executive and court pages get the same search-and-filter pattern as the bills
page. Each prerenders its latest items and loads a compact list built with the site
(`executive/orders.json`, about 33 KB gzipped; `court/cases.json`) for instant
filtering: orders by president's term, year, revoked or not, and having a
discussion; decisions by term, opinion author, argued or not, and having a
discussion. CourtListener delivers most decisions as one combined document, so the
court filters use the author and argument date rather than dissent counts.

## 56. A shorter phone home page; the pace of executive orders

The home page drops the parts that repeated others: the open-discussion card in the
hero (the discussions band follows), the "Latest votes" list (the hero shows the
latest vote) and "Where bills stand" (on the bills page). On phones the hero shows
two "Latest" cards and the footer folds into two columns with the data sources on
one line. The phone home page went from about 8,500 px to about 3,800 px tall.

The executive page replaces its two bar lists with one chart: executive orders
signed over each four-year term since 2009, counted from Inauguration Day. It is an
emphasis chart (current term in the accent colour, earlier terms in grey, labelled
at their ends), with a month-by-month readout on hover, tap or arrow keys, and a
table (first 100 days, first year, whole term).

## 57. Who won at the Supreme Court comes from the Supreme Court Database

CourtListener says when a case was decided and by whom, but not who won. The
Supreme Court Database (Washington University, now hosted at Penn State) codes
every decision: the winning party, the disposition and the vote split. It is the
scholarly standard and free. The "Load Supreme Court Database" workflow
(`scripts/load-scdb.ts`, monthly and on demand) finds the newest release, downloads
the case-centered CSV organised by citation (it checks the file name), and replaces
`scotus_outcomes` with every case from 2009. The 2026 release covers through the
2025–26 term; the database codes a term after it ends and leaves out most emergency
applications, so those show no outcome rather than a guess. SCDB's ideological
"direction" codes are deliberately not loaded.

Decisions are matched by term and any shared docket number. The court page shows,
per term, who won (petitioner, respondent, mixed) and how divided the Court was
(unanimous to 5–4), and the list can be filtered by both.

CourtListener sometimes publishes a corrected opinion as a second cluster named
"… Revisions: 7/01/26" (13 of the first 187 decisions). The sync strips the suffix,
marks the row as a revision and drops it once the original decision is stored.

## 58. A short home page; search hints that fit a phone

The home page is now the hero (search and "Latest"), the numbers row, the
representatives lookup and "Moving in Congress". The discussions band and "Congress
at a glance" are gone (the discussions and members pages carry them). "Latest" lists
the newest vote and law, the newest executive order and Supreme Court decision when
they are from the last 30 days (with who won, once coded), the next Boston council
meeting (desktop only) and, last, an open discussion.

Search boxes use short hints ("Keyword or bill #", "Topic or EO #", "Search
everything") that fit a 390 px phone; the labels and help text carry the detail.
The Supreme Court outcome charts start folded on phones.

## 59. Nominations are searchable

The executive page's two fixed lists ("Recently confirmed", "Awaiting the Senate",
20 each) became one explorer over every civilian nomination this Congress: search
by name, position or agency, and filter by where it stands (awaiting the Senate,
confirmed, withdrawn/returned/rejected, all) and agency. Like the orders, it
prerenders the first page and loads a compact list built with the site
(`executive/nominations.json`, about 33 KB gzipped). When Congress.gov gives no
separate nominee or position, both are read from the description ("Keith Heffern,
of Virginia, …, to be Ambassador … to the Gabonese Republic."); the header search
uses the same split.

## 60. Prerender views run with the caller's rights

The three prerender views (`bills_prerender`, `state_bills_prerender`,
`local_matters_prerender`) ran as their owner (SECURITY DEFINER) so they could see
every user's follows, which RLS limits to their owner. Supabase's security linter
flags such views because they bypass RLS for anyone who queries them. Now a trigger
on `follows` keeps `followed_targets` (target type and id only, never a user id),
the views read that table, and they run with `security_invoker = true`. What the
public can learn is unchanged: that an item has at least one follower. Anonymous
callers still cannot read `follows` at all.

The discussions band returned to the bottom of the home page; it lists the open
discussions after the one shown in "Latest".

## 61. State and local pages are short, tabbed and not repeated

`/states/` lost its list of 56 links: the tile map is the picker, with a select for
phones and the territories in one line. A state page is an overview: hemicycles
side by side, a compact Congress delegation (senators and six House members, the
rest folded), recent bills ten at a time, and legislators as a searchable list
(chamber chips, ten at a time) instead of card lists. Massachusetts links to Boston
rather than repeating Boston's district map.

Boston is four linked pages sharing a sticky tab bar: **Overview** (find your
councilor, meetings, the latest matters, 311 at a glance, the next zoning hearings,
discussions), **Council** (matters and meetings), **Neighborhoods** (311 by district,
zoning appeals) and **Budget** (Capital Plan). Each block appears in one place; the
Overview shows a few items and links to the tab that has them all. Lists show five
items on phones and ten on wider screens.

## 62. Consent-agenda resolutions are hidden by default

About 70% of Boston's council matters are consent-agenda resolutions
(congratulations, commendations, memorials). Council lists, counts and the
Overview leave them out unless the reader turns on "Include consent agenda" or
chooses that type; the list of hidden types is one constant
(`HIDDEN_MATTER_TYPES`), and `local_matter_facets` takes it as `p_exclude_types`.
Councilor pages count them separately.

## 63. Boston data from Analyze Boston: 311, zoning and the Capital Plan

Three City of Boston datasets, read from Analyze Boston's CKAN API (no key; the
owner approved each):

- **311** (`sync-boston-311`, daily). Only summaries are stored: per day (Boston
  time), council district, request type and system, the number opened, closed so
  far and closed on time, and the median hours to close. No request, address or
  photo is read. The city runs two systems for different departments (the "NEW
  SYSTEM" for Public Works, Parks and others; the legacy per-year table for
  Transportation and Inspectional Services); they hold different cases, so they are
  added together. The legacy system publishes a day later, so the 30-day window
  ends on the last day both have. The last 14 days are re-read each run because
  requests close late; the first run backfills 90 days, saving its place after each
  fortnight; days older than 120 are dropped (about 25,000 rows). "Typical time to
  close" is the median of each group's median weighted by how many closed — an
  approximation, labelled "typically". A backlog snapshot was dropped: the legacy
  system carries thousands of years-old open cases, which would mislead.
- **Zoning Board of Appeal** (`sync-boston-zba`, daily): open appeals and those heard
  in the last year (about 1,100). The applicant's name (`contact`) is never read.
  The city's table repeats a case number when a hearing is rescheduled; the latest
  row wins. Decision codes become plain words (AppProv → Approved with provisos).
- **Capital Plan** (`sync-capital-plan`, weekly): the current plan's ~325 projects,
  rewritten only when the city's file changes.

The portal's firewall refuses some SQL words (`substr`, `extract`, aggregate
`FILTER`); the queries use `left()`, `date_part()` and `sum(case …)`.

## 64. Zoning cases leave the site once heard

Zoning appeals are public hearings, and the city publishes each one's address and
project so neighbors can testify; listing upcoming hearings serves that. A
searchable archive of decided cases did not: most are ordinary homeowners (a
mudroom, a roof deck), and a permanent list by address mostly lets people look up
their neighbors' renovations. So:

- `zba_appeals` holds only cases with a hearing still to come; each row (address and
  description) is deleted once its hearing date passes or the hearing is cancelled.
- The last 12 months of decisions are kept only as counts per neighborhood and
  outcome (`zba_decision_counts`), shown as totals and an approval rate.
- The Neighborhoods page is `noindex`, so an address on it does not surface in web
  searches; zoning cases are not in the site search; there are no per-case pages.
- Applicants' names were never read. The page points to the city's own records
  for past decisions.

Individual zoning cases cannot be the subject of a discussion, for the same reason.

## 65. Discussions on Boston capital projects

Each Capital Plan project has its own page (`/boston/projects/<id>/`: scope, status
and money by year) with the usual "Ask for a public discussion" button, and
discussions can be about a project (`target_type = 'capital_project'`, target id the
city's project id, e.g. CCC25057). Maintainers open them from the admin page like
any other, usually with Boston (or the project's district) as the jurisdiction.

## 66. Capital Plan figures are checked against the city's own definitions

An audit of every published amount against the city's FY27–31 file and its data
dictionary (October 2026) found the amounts right and four labels wrong, now fixed:

- "Expended" is actual spending *before Year 0*, so it reads "spent through FY25",
  not "spent so far"; Year 0 (FY26) is "budgeted", the plan's years are "planned".
- What remained of a total after the spending columns is External Funds (grants not
  run through the city's capital fund), not "not yet scheduled". For every project,
  expended + year 0 + year 1 + years 2–5 + external funds equals the total budget;
  the sync logs any project where that stops holding, and the page would show the
  difference as "not broken down by the city".
- Negative amounts (reductions) are listed, not dropped; the bar draws the positive
  parts and says so. A −$1 leftover is treated as rounding.
- Headline totals are the sum of total project budgets, which is how the city's own
  Table 1 counts the plan. The city's announced $4.4 billion (322 projects) is the
  April recommended plan; the adopted plan on Analyze Boston has 325 projects and
  $4.47 billion. The Budget page says so. "Under construction" counts the same
  statuses everywhere (In Construction and Implementation Underway: 104).

Money is rounded half up from whole dollars ($2,150,000 → $2.2M); `toFixed` on a
float had rounded some halves down. A script compared all 1,249 non-zero amounts on
the 325 project pages, the Budget headlines and department totals, and the Overview
with the city's CSV: no differences.

## 67. What a Supreme Court case is about: the syllabus and SCDB topics

Two neutral, official sources describe each decision, and nothing is paraphrased:

- **Topic**: the Supreme Court Database's issue area (14, e.g. Criminal Procedure)
  and specific issue (e.g. search and seizure), from the file the SCDB loader already
  reads. Labels are SCDB's codebook wording, cut to their first clause; "miscellaneous"
  codes show no label. Recent decisions have none until SCDB's next release.
- **Background**: the part of the Court's syllabus before "Held:" — prepared by the
  Reporter of Decisions, "no part of the opinion of the Court" — word for word, read
  once per case from the opinion text CourtListener stores (one request per case,
  then re-checked daily for a month). Only re-flowed: page headers, footnotes and
  line-end hyphens are removed (a hyphen is kept when the opinion spells the word
  with one elsewhere). The holding is left out; the outcome line already says who won.

The syllabus summarizes the majority opinion and uses its wording, so the page names
its author and says it is not part of the opinion. Text with lost ligatures (some
PDFs turn "filed" into "fled", "first" into "frst") is rejected rather than shown:
those cases show their topic only. Lists show the first 180 characters; case pages
show the opening sentences with the rest folded.

## 68. Boston's operating and revenue budgets

The Budget tab now covers the whole city budget, not only the Capital Plan: the
adopted operating budget (what the city spends to run departments) and the revenue
budget (where the money comes from), from Analyze Boston's "operating-budget" and
"revenue-budget" files (owner approved; found with Boston's open-data MCP server, which
wraps the same API the sync calls directly). `sync-city-budget` runs weekly and reads a
file only when the city has changed it.

The files name their year columns ("FY24 Actual Expense", "FY26 Appropriation",
"FY27 Budget"), so columns are recognised by pattern and stored one row per line and
year in `city_budget_lines`; next year's file needs no code change. "#Missing" cells
are left out, not counted as zero. The operating file ends with a grand-total row
(every label blank) that would double the budget; total rows are skipped and the site
adds the lines itself. Checked against the city: FY27 spending and revenue both total
$4,942,387,983 (+$29 million, 0.6%, on FY26), property tax 73% and state aid 11% of
revenue, as the city states. Department changes compare with the prior year as
appropriated (amended), which is what the city's file gives.

## 69. Saved locations keep no street address

Find my reps used to save the matched street address with a user's districts, to show
it back to them. Nothing needs it: the feed and discussion residency use the districts.
Now only the town, state and ZIP are kept ("Washington, DC 20500"). The browser saves
that form, and a trigger on `profiles` (`private.area_label`) cuts every write to it,
so an old cached page cannot store a street; when a street cannot be told apart from
the place, nothing is kept. The migration rewrote existing labels the same way. The
privacy page says so. Addresses still go to the Census Geocoder for the lookup and are
never stored or logged by us.

## 70. State bills: legislators first, a fair share, newest bills first

Open States' free key allows about 500 requests a day and returns 20 bills a page.
The first version read one state at a time, oldest-updated bills first, with
Massachusetts always first, so other states waited for Massachusetts to finish and a
state's page showed its oldest bills for weeks. Now `sync-state`:

- loads legislators for every state (a few requests each) before any bills, so every
  state page has its legislature after one night;
- reads bills in rounds that alternate first-class states (Massachusetts) with each
  other state in turn: Massachusetts gets about half the requests and every state
  moves forward every night;
- loads a state newest-updated first (page by page, saved after each), so its recent
  bills appear after one request. It records the newest timestamp when the load
  begins; when the load ends it switches to the existing catch-up (oldest first from
  that timestamp, always page 1), which gets anything updated during the load. Paging
  newest-first can only repeat a bill (when one is updated and moves to the top), never
  skip one. A state part-loaded by the old oldest-first load stops when it reaches
  the bills it already has.
- checks loaded states for changes once a day (Massachusetts every run), so those
  checks don't use the budget first loads need.

Open States' bulk downloads need a signed-in account and are monthly, so they are
not used. A higher API limit, which Open States grants civic projects on request,
would finish the first load in days.

`sync-state` runs hourly at :07 (it ran ten times between 06:00 and 10:30 UTC). The
daily budget resets at midnight UTC, so the 00:07 run starts each day's requests about
six hours sooner; runs after the budget is spent stop at once.

## 71. Party unity and campaign-money leaderboards

The members page shows two things in folded sections (they began on their own page, `/members/insights/`, which now redirects; see §72).

**Party unity** (view `member_party_unity`) uses the usual CQ definition. A party-line
roll call is one where most voting Democrats and most voting Republicans took opposite
sides. A member's score is the share of those roll calls where they voted with their own
party's majority. Only yea and nay votes count. The page ranks current members only, and
only those who voted on at least half of their chamber's party-line roll calls, so a
member who joined late or missed many votes doesn't top or bottom a list on a handful of
votes. Independents have no party majority to measure against and aren't ranked. The
score describes how members voted, not their ideology.

**Campaign money** adds up each member's FEC report. For each member the finance sync
keeps the 25 largest PAC contributors (built from the 100 largest PAC receipts) and the
25 employers whose workers gave the most (from the top 40). Until 9 October 2026 it kept
10 of each, and rows refresh weekly. It already fetched these rows, so keeping more costs
no extra requests. Totals are summed
across members and split by the recipient's party. Because each member contributes only
a top-25 list, every total is a floor. Employer totals are gifts from people who work
there, not from the company. Retired, self-employed and blank employers are skipped. The
page states how many members' reports have loaded.

Also: the orange Massachusetts tile on `/states/` was labelled "Full coverage", which
read as "fully loaded". It now says "Featured state". All states sync the same data; the
featured state's bills sync first and get their own pages.

## 72. Members page: find first, list on demand

On a phone the members page listed all 539 members in 56 state cards, about 33,700px,
and the search box sat below the first screen. Visitors come to find one person, their
own members, or a state's delegation, so the page now leads with the ways to find them:

- A search box that matches names, states ("Texas", "TX") and seats ("MA-7", "ny 14"),
  with state, party and chamber filters. It stays pinned under the header while
  results show. Results are rows of 44px, 25 at a time with "Show more".
  A state's members are listed by seat (senators, then districts); everyone else by
  name.
- "Find your representatives" by address (the shared lookup; signed-in visitors with a
  saved address see theirs), and the members they follow.
- A grid of state codes; a tap shows that state's members, linking to its state page.
- Party unity and campaign money, folded by default.

Filters live in the URL (`?q=`, `?state=`, `?party=`, `?chamber=`), so a state's
delegation or a search can be linked. Every member is still in the HTML, so search
engines and readers without JavaScript see the full list; with JavaScript, only
results show. The chamber charts appear on wider screens; phones get one line of seat
counts. The page is about 2,500px tall on a phone before a search.

## 73. Navigation by level of government

The header had seven flat links, Committees didn't fit, and Massachusetts and Boston
were only reachable through States & local. The top bar is now grouped:
**Congress** (Bills, Members, Votes, Committees), **Executive**, **Court**,
**States & local** (All states › Massachusetts › Boston), and **Discuss**.

- Congress and States & local open a small menu on click, not on hover. Hover menus
  are unreliable on touch screens and for keyboard and screen-reader users. Without
  JavaScript the menus open on focus, and the footer still lists every page.
- Pages in a group show its items as a row of tabs under the header, so sibling pages
  stay one tap apart and the active one is marked. For States & local the row reads
  as a trail, which replaces the Massachusetts and Boston breadcrumbs.
- Phones get their own menu (`PHONE_NAV`): every page sits under a heading (Congress;
  White House and courts; States & local; Take part), one link per row, all the same
  size, with nothing to open, so any page is one tap from the menu. An earlier version
  reused the header's groups, mixing headed groups with bare links that looked like
  headings.
- There's no Congress landing page; the home page already does that job.
- `lib/nav.ts` holds the structure. A page's group and tab come from its path, so pages
  don't declare them.

## 74. CourtListener's limits: 5 a minute, 50 an hour, 125 a day

The sync assumed CourtListener's old 5,000 requests an hour. A standard account now
gets 5 a minute, 50 an hour and 125 a day, over rolling windows. On 9 October the
re-read of five terms used the day's allowance in one afternoon. After that, every
hourly run's first request got a 429 asking for about a minute's wait, and the client,
which gives up on any wait over 30 seconds, ended each run without loading anything.

The Supreme Court sync now:

- spaces its requests at least 13 seconds apart, and waits out a Retry-After of up
  to 65 seconds rather than giving up;
- takes at most 10 requests a run, 45 in a clock hour and 110 in any 24 hours,
  counted in `api_usage` (`DAILY_LIMITS` in `job.ts`);
- when a longer wait is asked for, records it in the cursor and sends nothing until
  the wait has passed.

At about 110 requests a day, the remaining month re-reads take about a day and the
syllabi (one request per case) about five more. New decisions afterwards need only a
few requests a day. A Free Law Project membership raises the limits; we haven't
taken one.

## 75. A loading animation from the logo

Page-level waits (the vote, member, bill, discussion, council matter and state bill
pages that load in the browser, the feed, and the Following list) show `Loader`: the
logo's seven seats fill in one at a time, the amber dot arrives and "strikes" like a
gavel, and a short line rotates through roll-call phrases ("Calling the roll…",
"Checking for a quorum…"). Buttons show the mark alone, beside their own text.

- Screen readers hear a single "Loading …" status naming what is loading. The rotating
  phrases are hidden from them, so nothing is re-announced every few seconds.
- It fades in after a quarter of a second, so fast loads never flash it.
- With reduced motion, the seats still fill in turn but nothing moves or bounces.
- No phrase suggests the visitor has done something they haven't ("Casting your
  ballot…" became "Taking our seats…").
- Short status lines inside lists ("Loading every order…") stay as text.

## 76. State legislators' details and committees from openstates/people

The Open States API is the state sync's only source, and its free allowance (about
500 requests a day) goes on bills. Legislators held just name, party, seat, email
and photo, and only for the states the sync had reached (3,048 of about 7,400). No
committees at all.

Open States publishes the data behind its API as a public-domain (CC0) GitHub
repository, `openstates/people`: one YAML file per legislator (offices, phones,
links) and per committee (members and their roles). The owner approved it as a
source on 10 October 2026. The "Load state people and committees" workflow
downloads the repository archive weekly and runs `scripts/load-state-people.ts`.
It uses none of the API allowance and runs in GitHub Actions, not an Edge Function,
because parsing about 10,000 files is too much work for an Edge Function's CPU limit.

- Legislators now come only from this load. The API sync stopped fetching them (a
  few requests per state a week), so its whole allowance goes on bills. A new
  legislator appears within a week, not a day. The load adds offices and links,
  fills a missing email or photo, and marks as former those who left the
  repository's legislature folder (only when the state's list looks complete,
  more than 20 people).
- Each state's committees are replaced on every load (`state_committees`,
  `state_committee_members`). Congress's files (`data/us`) are skipped; Congress has
  its own committee data.
- The state bill sync now keeps every sponsor (`state_bill_sponsors`), not only the
  first. It was already reading them. Bills stored earlier fill in as they change.
  Until then, legislator pages also count the bills where they are the main sponsor.
- Legislator (`/state-legislator/?id=`) and committee (`/state-committee/?id=`)
  pages are rendered in the browser, like other state pages, so 7,400 people and
  2,800 committees don't add to the build. Like Congress's Committees tab, each
  state with committees gets an Overview / Committees tab row and a prerendered
  page per state (`/states/ny/committees/`) listing every committee by chamber
  with its chairs. Chamber names follow the state ("Assembly" in New York,
  "House of Delegates" in Virginia). Legislator names across the site link to
  their page.

## 77. Massachusetts in full, other states slim, and trimming past Congresses

The database must stay under 400 MB. On 10 October 2026 it was 142 MB, and the
national state-bill backfill alone could add 70–100 MB, plus 50–90 MB if every
state's co-sponsors were kept. So:

- **Massachusetts (first-class) bills** keep everything: every sponsor, the full
  action history (`state_bill_actions`), roll-call votes with each legislator's vote
  (`state_votes`, `state_vote_positions`) and the summary. The detail comes in the
  same Open States requests (`include=actions,votes,abstracts`), so it costs no extra
  requests. Its bills were read once more to fill in the history.
- **Other states' bills** keep one row each: title, latest action, main sponsor and
  topics (subjects, all states, about 5–10 MB at full load). Their co-sponsors are
  no longer kept, and those already stored were deleted. Each bill links to its full
  history on Open States.
- **State party unity** (`state_party_unity`) uses the same method as Congress's
  (§71), from Massachusetts roll calls. Legislator pages show it after at least five
  party-line votes, with their recent votes.
- **Session dates** (`state_sessions`, from the Open States jurisdictions request the
  sync makes daily, one request for every state) give each state page a line such as
  "In session: 194th General Court, January 2025 to December 2026." Open States often
  leaves a session's end open, or gives the end of the two-year term, so a session
  with no bill action in 30 days reads "2026: no bill action since June 4, 2026"
  instead. Nothing is set by hand.
- **Statewide officials** (`state_executives`: governor, lieutenant governor, attorney
  general, secretary of state, treasurer, auditor) come from the same weekly
  openstates/people load, `data/{state}/executive`. Under 1 MB.
- **Past Congresses.** `private.trim_past_congresses()` runs monthly. For bills and
  votes before the current Congress it deletes action histories, co-sponsors and
  member-by-member positions, and keeps the bills and vote totals. Congress.gov keeps
  the full record. It does nothing until the 120th Congress begins in January 2027;
  without it the federal tables (about 75 MB) would double every two years.

Expected size once everything has loaded: about 290–325 MB, rising to about 370–405 MB
by the end of the 120th Congress now that the last Congress's vote positions are kept
(§94, rechecked in §108).

## 78. Senate amendment votes link the bill they amend

senate.gov's roll-call file names the amendment as the document for amendment
votes (and for cloture, tabling and budget-waiver motions on amendments), so those
votes were stored with no bill: the vote page showed no bill link and the bill page
left them out. The sync now falls back to the file's `amendment_to_document_number`
("S. 4668"), which names the underlying bill even for second-degree amendments.

Migration 037 repairs what was stored. Where the question names the bill ("… to
S. 4668 (…)") it sets the link directly. Budget-waiver motions ("… Re: Schiff Amdt.
No. 5740") don't, and stored roll calls are never re-read, so the current session's
unlinked amendment votes are deleted and the next federal sync (every 10 minutes)
fetches them again with the link. All 29 such votes were in the current session.

## 79. A state's pages as tabs

A state's page had grown into one long scroll: the legislature, statewide officials,
the delegation in Congress, recent bills, discussions and every legislator. It is now
a row of tabs, each its own page: **Overview** (where the session stands, the
legislature at a glance, statewide officials, the latest three bills), **Legislature**
(state lawmakers, searchable), **Bills**, **Committees**, **Congress** (the state's
U.S. senators and representatives) and **Local** (cities we cover).

- Tabs with nothing behind them are left out rather than shown empty: territories
  have no legislature tabs, and Local appears only where we cover a city (Boston,
  under Massachusetts), so other states never show an empty "cities" tab.
- State and federal lawmakers are told apart by place, not long labels: the tabs
  read Legislature and Congress, and headings say "State legislators", "U.S. Senate"
  and "U.S. House"; each tab's footnote points to the other.

## 80. Boston committee hearings

Boston's Legistar has no committee bodies; the council's committee hearings are
filed as City Council meetings, with the committee named only in the location text
("Ways & Means Committee Hearing on Dockets #1829-1838"). The sync now reads the
committee from that text (`committeesFromLocation`, which settles spellings like
"&"/"and" and older short names on the 22 standing committees and splits joint
hearings) into `local_meetings.committees`, and keeps each meeting's agenda items
that are council matters (`local_meeting_items`). Meetings stored earlier are read
again once (`meetingsVersion`), which costs one agenda request per meeting.

Boston gets a Committees tab: upcoming hearings, every committee with its next or
last hearing, and a page per committee listing its hearings and the dockets on each
agenda. Agenda lines point at Legistar's "matters recently heard" records, whose
titles lead with procedure ("On the message and order, referred on …, Docket #1829,
to …"); pages show the docket's own title when we hold it, the cleaned line
otherwise, and link to Legistar for matters we don't keep. Legistar lists no
committee members, so the pages don't either.

## 81. On-demand cache lifetimes and the Congress.gov ceiling

Bills fetched on demand (ones we don't store) are cached 30 days when from a past
Congress and 1 hour when from the current one. Past Congresses' bills no longer
change, so a long cache serves later visitors at no cost; current bills gain actions
and cosponsors daily, so a long cache would show stale status. A current bill is
also only fetched on demand until the regular sync stores it, which soon makes the
cache moot.

The syncs' Congress.gov ceiling drops from 4,800 to 4,500 requests an hour, so the
syncs (4,500) and visitors' on-demand lookups (capped at 300) together stay under
the key's 5,000.

## 82. Worcester, the second city

Worcester is the state's second-largest city and its records are readable, though
not through Legistar, so it gets its own sources (approved by the owner):

- **PrimeGov** (worcesterma.primegov.com), the city's agenda system, has a public
  JSON feed of meetings with their agendas and minutes. `sync-worcester` keeps
  City Council and standing committee meetings hourly; boards, commissions and
  school councils on the same feed are left out. Joint meetings appear once per
  committee there and once on our pages.
- **The city's website** lists the eleven councilors (seat, email, photo) and, unlike
  Boston's Legistar, each standing committee's chair, vice-chair, members and
  description. Parsed weekly; a page that reads short (under nine councilors or
  five committees) fails the job instead of emptying the city.
- **Worcester open data** has the council district map (2020 Census, in use since
  2022), loaded in the migration, and the capital budget, which is published only
  as a PDF. The "Load Worcester budget" workflow reads it monthly with `pdftotext`,
  places amounts by column (some cells are blank, not "-"), and refuses a document
  unless every department's projects add up to its printed sub-total. The five-year
  plan's area totals are only reported: the FY26 plan prints a Facility
  Improvements total $1.4M above its own rows. FY24 and FY25 use older layouts the
  parser doesn't read; it loads the newest two years, preferring adopted to proposed.

Councilors have no numeric id, so `local_officials.id` now also allows
`{city}-{name slug}` (worcester-khrystian-king), and `person_id` is optional. The
address lookup matches any city's district map. Worcester's pages mirror Boston's
tabs (Overview, Council, Committees, Budget) and sit under Massachusetts' Local tab.
Agenda items and roll-call votes aren't in a structured form yet (agenda pages only);
311 work orders are on the open data site for a later phase.

## 83. Worcester's operating budget and project pages

- **Operating budget:** the same PDF series has an annual operating budget (455
  pages). We keep only its "Revenue Summary" and "Expenditure Summary" tables
  (24 revenue lines in six groups, 41 spending lines in three), with every column
  the book prints (FY27: FY25 actuals, FY26 budget, FY27 budget). The book prints
  these tables more than once and in parts, so the loader takes the first copy that
  reaches the grand total with every group adding up (within $10 of rounding; the
  city's FY25 City Services total is $3 off its lines). The Budget tab shows it as
  Boston's does: total and change, the property tax share, revenue by group and
  spending by line.
- **Project pages:** Worcester's PDF has no project ids, so a project is keyed by
  department and title ("public-works-resurfacing"). A program funded every year
  keeps one page, which lists each budget's amounts, and one discussion. Discussions
  reuse the `capital_project` target with the id `worcester-{slug}`.
- **Discussions in Worcester:** `worcester` is a discussion jurisdiction (with an
  optional council district, 1–5); the residency check compares the saved address's
  city with the discussion's. The admin form now defaults a capital project request
  to its city (it had defaulted Boston projects to "United States").

## 84. City keys and one set of city pages

- **Keys carry the state.** A city's key is its state and slug (`ma-boston`,
  `ma-worcester`), so two towns with one name in different states can't collide.
  The key is the `city` column on every local table, the prefix of every id that
  belongs to the city (`ma-boston-p324`, `ma-worcester-gary-rosen`,
  `ma-boston-CAR24715`), and the jurisdiction of its discussions. Migration 041
  renamed existing rows in place (foreign keys among local tables cascade on
  update) and rewrote the ids that follows, feed events and discussions point at.
  The Boston-only datasets (311, zoning, Capital Plan, operating budget) gained a
  `city` column defaulting to `ma-boston`, so every page reads by city.
- **One skeleton.** Pages live under the state: `/states/{st}/{city}/` with
  council, committees, neighborhoods, budget, councilor, committee, project and
  matter pages, built for every city in the registry (`site/src/lib/cities.ts`:
  name, council, seats, what a committee session is called, sources). Loaders
  turn each city's sources into shared shapes (`site/src/lib/city.ts`): Boston's
  line-item operating budget and Worcester's printed summary both become an
  operating summary; Boston's five-year plan and Worcester's annual budgets both
  become a list of projects. A tab and its pages exist only when the city has data
  for them; sections without data are left out rather than shown empty.
- **Old addresses** (`/boston/…`, `/worcester/…`) redirect from the 404 page,
  which already sends uncached pages to their fallbacks; Boston councilor pages
  moved from the Legistar person id (`/boston/councilors/324/`) to the id within
  the city (`…/councilors/p324/`).
- Boston's 22 standing committees are now rows in `local_committees` like
  Worcester's (without members: Legistar doesn't list them), so committees have
  one model.

## 85. Member stats are stored, not computed per read

`member_vote_stats`, `member_party_unity` and `member_cosponsor_counts` were views
over every vote position and cosponsorship. The site build reads them in pages, so
each page re-ran the whole aggregate; with a full Congress of roll calls one read
passed the anon statement timeout and failed a deploy. They are now materialized
views with unique keys, refreshed concurrently by pg_cron every 30 minutes
(`private.refresh_member_stats()`). Member pages can lag new roll calls by up to
half an hour, which the nightly rebuild absorbs anyway.

## 86. Governor's orders and the state high court (Massachusetts first)

- **Supreme Judicial Court:** from CourtListener (already a source for the U.S.
  Supreme Court), court id `mass`, decisions since January 2024 into
  `state_court_cases`. Titles, dates, citations, dissent counts and a link to the
  opinions; no opinion text. The free tier (50 requests an hour, 125 a day) is
  shared with `sync-scotus`, so `sync-state-courts` runs every three hours with at
  most eight requests (and only what the shared hourly and daily limits leave): the
  first load is a month per request, newest month first so recent decisions appear
  at once (an early version loaded oldest first and showed only early 2024 for its
  first day), then one request a run.
  More states are a line in `STATE_COURTS` and `STATE_COURT_NAMES`.
- **Governor's executive orders:** from the Trial Court Law Libraries' list on
  mass.gov (approved by the owner as a new source). mass.gov answers plain requests
  with "Not allowed", so a weekly GitHub Action reads the pages in headless Chromium:
  the two newest index pages (orders 500 and up), and each new order's page for its
  date, governor and what it revokes. It refuses a read of fewer than 20 orders
  rather than load nothing. About 150 rows; a handful a year after that.
- Each has its own state tab, Governor and Courts, listed like the Bills tab:
  searchable, filtered by year (and "With a dissent" for decisions), ten to a page, shown only when there is something
  on file, with the latest of each on the state Overview. Every order and decision
  has its own page (`states/ma/governor/635/`, `states/ma/courts/{cluster}/`) where
  people can ask for a discussion: target types `state_order` (`ma-635`) and
  `state_court_case` (`ma-{cluster id}`), migration 045. The first version's single
  `executive/` tab redirects to Governor.

## 87. Worcester's agenda items as council matters

- **Source:** PrimeGov, already approved. Agendas up to mid-2026 have an HTML
  version; later ones are PDF only (the "HTM Agenda" template is a PDF too, and the
  portal's preview needs a login), so a daily GitHub Action reads the PDF with
  `pdftotext -layout`, like the budget loader. Edge Functions can't run poppler.
- **What an item is:** numbered sections ("12. ORDERS") of lettered items ("12a."),
  with a line before a run of items saying what the council is asked to do ("9a -
  9k Refer to Traffic and Parking Committee"). Types come from the item's wording
  ("ORDER of …", "PETITION of …") or its section: orders, resolutions, petitions,
  hearings, City Manager communications, other communications, committee reports,
  ordinances ("TO BE ORDAINED"). Procedure (pledge, roll call, minutes, public
  participation, "Number Not Used") is left out.
- **Sponsors:** "ORDER of Councilor A and Councilor B - …", "Councilor A on behalf
  of …" or a closing "(Rivera)". Full names give the official id directly (former
  councilors too); a surname must match exactly one councilor.
- **Ids and carried items:** a matter is `ma-worcester-{meeting id × 1000 +
  position}`, cited as "Item 12a, Oct 6, 2026". Orders, resolutions, ordinances and
  communications are held and tabled from meeting to meeting with the same wording;
  a later appearance updates the first matter (one page, one discussion) and adds an
  action, so its page shows each meeting it was on. Hearings and petitions repeat
  wording for separate requests, so each stays its own matter.
- **Not yet:** outcomes (adopted, referred, filed) are in the minutes PDFs. The list
  shows what the council was asked to do; reading minutes is a later step.
- A city now says how its matters are cited (`docketPrefix`), what its record link
  is called and what its Council tab calls them; the consent-agenda toggle shows only
  where that type exists.


## 88. Yours first, and how much of each state we hold

- **Your representatives, then what you follow, at the top of each list.** For a
  signed-in visitor with saved districts (Find my reps), a state's Congress tab, its
  Legislature tab and a city's Council tab open with their own members, legislators
  and councilors (district and at-large), then anyone else on the page they follow.
  The federal bills page, a state's Bills tab and a city's Council tab open with the
  bills or council items they follow. All of it is read in the browser from the
  visitor's own profile and follows (RLS), and nothing shows when signed out. The
  members page already opens with the saved representatives (Find my reps), so its
  "Members you follow" leaves those out.
- **Coverage.** Open States' bill listing reports how many bills a session has
  (`pagination.total_items`). sync-state records it on the first page of a state's
  first load, then about weekly with one request per state (about seven a day across
  states, from the same daily budget), in `state_bill_counts`; the
  `state_bill_coverage` view adds how many we hold. A state's Bills tab shows "X of Y
  bills in the session on file", and the states index the total with a table by
  state. Only the current session is counted: earlier sessions aren't loaded.

## 89. Supabase egress: fewer, smaller builds

The free plan includes 5 GB of egress a month. A production site build downloaded
about 57 MB of JSON (about a sixth of that on the wire: PostgREST responses are
gzipped), and a push could build the site twice: once on the push and again after
Deploy Supabase. Now:

- A push that touches `supabase/`, `packages/` or the Supabase workflow builds only
  after Deploy Supabase finishes; docs, scripts and loader workflows don't build.
- The full bill list reads list columns only; summaries, links and the other page
  fields are read just for bills with their own page (bills 20 → 13 MB).
- A councilor's page reads light rows for all their matters and full rows only for
  the ten it shows (council sponsors 4.7 → 1.5 MB).

A build is now about 47 MB uncompressed. The nightly rebuild plus a few deploys a day
stays well within the allowance; Supabase's usage page splits egress by service if it
climbs.

## 90. What a court decision is about

CourtListener's search results don't describe a case, but Massachusetts opinions
open with the reporter's subject keywords ("Homicide. Evidence, Hearsay.") and the
opinion's first paragraph says what the appeal is about. `sync-state-courts` reads
each decision's opinion text once (up to six a run, newest first, from whatever is
left of the shared CourtListener budget) and keeps only those two pieces
(`keywords`, `opening`); `text_checked_at` marks it read. The Courts list shows the
subjects under each case name (and searches them); a decision's page shows them as
chips with the opening paragraph. The parser follows the slip-opinion layout and
gives null for text that doesn't match (rescripts, damaged text).

## 91. What a governor's order says

Each order's page on mass.gov carries its Massachusetts Register number and its
text: the WHEREAS clauses, then what the governor orders, often in numbered
sections. The Load governor orders workflow already opens each order's page, so it
keeps the register number and a short summary in the order's own words: "What it
does" (the first paragraph of the first section that orders something, skipping
definitions and lead-ins to lists, clipped to about 280 characters) and "Why" (the
first WHEREAS clause, about 200). The full text stays on mass.gov, one link away;
the site only needs enough to tell people what an order is about. Orders that only
amend another have no WHEREAS; their summary comes from the text after the header
fields. Migration 048 added `register` and `body`; migration 049 replaces `body`
with `summary` and `reason`, and orders stored without either are re-opened once.

## 92. Knowing when a source stops arriving

An audit found two sources had quietly stopped: the Massachusetts SJC held 50
decisions, all from early 2024, and Worcester's council items ended in October 2025.
Nothing noticed, because every layer reported success:

- `serveJob` answered 200 even when `runJob` returned `status: 'error'`, and pg_cron
  records only that it queued the request.
- A run that wrote nothing because its request budget was zero counted as a success.
  The state courts were starved this way: sync-scotus (hourly, up to 10 requests) runs
  first each hour and took everything CourtListener's rolling 110-a-day window freed.
- No request had a timeout, so a hung upstream used up a run and left no error.
- The GitHub Actions loaders didn't write `sync_state` at all. Worcester's agendas
  had run once, by hand, and hit the workflow's 20-minute limit in October 2025.

What changed:

- **Failures are failures.** `serveJob` answers 500 when any job in its result
  failed. `HttpClient` aborts a request after 60 s (retried like a network error), and
  network errors are rethrown with API keys redacted (Deno puts the URL in them).
- **Daily shares.** `DAILY_SHARES` gives each job sharing an API's daily limit its
  own part (CourtListener: Supreme Court 60, state courts 50). A job's usage is
  charged under the API and under `{api}:{job}` (`jobBudgets`), so the existing
  `api_usage` table counts both.
- **Loaders record runs.** Each GitHub Actions loader runs inside `runJob` through
  `scripts/lib/record-run.ts`, so it has a lease, a last success and a last error like
  the scheduled jobs. Worcester's agenda loader writes each meeting in a few batched
  statements (it made several round trips per item) and stops after 18 minutes; the
  next run continues. It fails when every agenda it read parsed as too short.
- **Health check** (migration 050). `private.job_schedule` lists every job and loader
  with how often it runs. `private.data_freshness()` reads each dataset's newest
  record, per city, court and state, so a new one is covered without editing it, with
  generous limits (recesses are normal). `private.sync_health()` lists jobs whose last
  run failed, that are overdue (twice their interval plus an hour), or that started
  over an hour ago and never finished, and datasets with nothing new for longer than
  their limit. The daily **Sync health** workflow fails on any, which is how GitHub
  emails the owner. `public.data_status()` is the same list without error text or
  runner names, shown at `/status/` (linked in the footer) and refreshed on load.
- `sync_state.last_progress_at` records the last run that wrote rows.

GitHub disables scheduled workflows after 60 days without commits, the health check
included; docs/deployment.md says to re-enable them.


## 93. Audit fixes: phones, finding things, clearer lists

From the October 2026 audit (phones at 390 px, desktops at 1366 px):

- **Photos.** Officials' photos stay hotlinked (never copied), but some were huge (a
  10 MB lieutenant governor portrait on the Massachusetts page; 700 KB PNGs shown at
  40 px). The weekly people loader checks each photo once (`state/photos.ts`) and
  records in `private.photo_variants` what to show instead: the source's own smaller
  copy (Wikimedia's 240 px thumbnail, WordPress's 300 or 150 px crop), the original if
  it is at most 250 KB (600 KB with no smaller copy), or nothing (initials). A trigger
  (migration 051) applies the choice on every write, so the hourly state sync, which
  writes the original URL, can't bring the heavy one back.
- **Tabs.** A state's eight tabs are wider than a phone; the current tab now scrolls
  into view, and the edges fade where more tabs are hidden.
- **Your representatives** has its own page (`/reps/`) and a menu entry; search sends
  a ZIP code or street address there (`?address=`, looked up on arrival); on the home
  page the lookup sits right under the latest items (three on phones). A failed lookup
  says so in words and offers browsing by state.
- **Votes say what they were on.** Lists showed only the question ("On Passage").
  Each vote now carries the bill's number and short title, or the subject of its
  official title (a nominee), from `voteSubject` (lib/votes.ts). Member pages read it
  live from `member_votes.bill_title` (migration 052). `/votes/` is one searchable,
  filterable list (chamber, outcome, close votes) from `votes/votes.json`, replacing
  two 40-item columns 14,000 px tall on a phone.
- **Long summaries** (H.R. 1's runs to tens of thousands of words) show their first
  paragraphs, about 1,200 characters, and "Read the full summary"; the page went from
  120,000 px to under 5,000 on a phone.
- **Bill pages** read the bill's current status once for both live sections, and
  re-read its actions only when there is a newer action than the build had.
- **Asking for a discussion** is a full-size button below an item's facts, not a
  small link above its title, and makes one request (`discussion_request_state`,
  migration 053) instead of three.
- **Search** also finds governors and statewide officials, governors' orders, state
  court decisions (in the instant index) and state legislators (live, by name; there
  are about 7,500). Entries are unique by page.
- **Supreme Court duplicates.** CourtListener sometimes holds one decision as two or
  three clusters; builds keep one per docket and date (`dedupeScotus`).
- **Lists lead with what matters.** "Moving in Congress" shows bills past committee
  (simple resolutions, mostly commemorative, only to fill); a state's latest bills
  leave out communications and reports and bills with no action yet. Titles published
  in capitals (Delaware) show in title case (`tidyTitle`).
- **Smaller fixes.** Party names on a vote's "By party" bars are plain text, so red
  means nay there, not Republican; filters on phones wrap two to a row instead of
  scrolling sideways; signed-out Feed and Following pages explain following and
  suggest where to start; footer and agenda links are tap-sized; the states page
  lists every city in the registry; the 404 page offers search; explorers say "The
  latest N" until their script runs instead of "Loading…"; "consent agenda" is
  explained where it is hidden; a state's Legislature tab loads its legislators from
  one file (`legislators.json`) instead of embedding them twice (New Hampshire's page
  went from 420 KB to 41 KB).

## 94. Keeping the history of bills that moved

`trim_past_congresses` (§57 and migration 036) dropped every past bill's actions and
cosponsors, and every past roll call's member positions, once a new Congress began.
In January 2027 that would have emptied the timelines of 2025's laws. Migration 054
keeps actions and cosponsors for any past bill that left committee (passed a chamber,
was agreed to, vetoed or became law) and drops them only for bills introduced and
referred and never acted on, most bills, whose status and latest action stay. Members'
roll-call positions are kept for the Congress just ended and trimmed after that.

Also in 054: feed events older than 180 days are deleted daily (the feed shows recent
activity, and the table gains about 300 rows a day); two indexes nothing used are
dropped; and the member statistics (a full read of every vote position and
cosponsorship) are rebuilt only when the votes or bills sync wrote something since
the last rebuild (`sync_state.last_progress_at`), not every 30 minutes regardless.

## 95. Settings, not copies: room for more cities and states

The page side already scaled by registry (§80: one page tree for every city). The
data side and a few pages didn't:

- **Legistar cities.** The Boston sync had its city key, Legistar client, council
  body, matter types, committees and feed wording as constants. They are now a
  `LegistarCity` (`BOSTON` is the only one) passed to the sync (`syncLegistarCity`);
  another Legistar city is settings, a seat map and a small Edge Function. Matter
  types that aren't loaded are remembered in the cursor (`otherTypes`) and logged, so
  a new kind of legislation is noticed instead of silently skipped.
- **States in depth.** Massachusetts was named in the menu, the states page, the
  bills tab (discussions) and the bill view (its legislature's link). Those come from
  `STATE_FEATURES` (site/src/lib/states.ts) now.
- **Worcester's meetings** log titles they don't recognize and fail when none is,
  rather than look like a quiet month.
- **docs/extending.md** is the checklist for a city, a state in more depth, and any
  new job.

Not done: the PrimeGov sync and the Worcester agenda and budget loaders are still
Worcester's own; a second PrimeGov city should start by lifting their settings the
same way.

## 96. Field checks at each source

Responses were cast to TypeScript types, so a renamed field upstream became
`undefined`, then NULL columns: pages would quietly lose titles or dates and no job
would fail. `shape.ts` (congress-client) adds a light check, no library:

- `checkShape(source, records, shape)` throws a `ShapeError` when a required field is
  missing from **every** record in a batch (a rename; an empty value is fine), or when
  more than a tenth of a field's non-null values have the wrong type. Optional fields
  (`?`) are only type-checked, since some APIs leave empty fields out.
- An empty string counts as empty, like null: Open States sends `""` for a bill
  with no action yet, which first failed the state sync as a "wrong type".
- `checkKept(source, read, kept)` throws when a mapper had to skip most of a batch of
  ten or more.

A ShapeError fails the job like any error, so the daily Sync health check reports it
and the stored data is left as it was. Checked at the client: Legistar (matters,
histories, sponsors, meetings, agenda items, votes, office records; Legistar returns
every field, so the ones we read are required), PrimeGov meetings, CourtListener
clusters, Federal Register orders, Open States bills and people, Congress.gov lists
(bills, members, hearings, nominations, House votes, actions, cosponsors) and single
bills and votes. In the syncs: the Capital Plan and budget tables' columns (read by
name) and skipped rows for the Capital Plan and zoning appeals. Analyze Boston SQL
names its columns, so a rename there already fails. Shapes list only fields we read,
and were checked against the live keyless sources (Legistar, PrimeGov, Federal
Register, Analyze Boston) as well as the recorded fixtures.

## 97. 311: store the report, not the counts

We never stored individual 311 requests, but we kept 120 days of counts per day,
district and request type (about 23,500 rows, ~5 MB, for Boston), and the site only
ever showed two 30-day windows from them. A city like Somerville would have added
~60,000 such rows a year. Now the sync reads the 62 days of counts it needs from the
city each morning (five queries, about two seconds) and stores only the finished
report (`report311` in congress-client's `report-311.ts`, shared with the site): one
row per city in `city_311_reports`, about 1.5 KB. Requests that close late are picked
up because each run starts over; a failed run leaves yesterday's report in place and
the health check flags it after four days. Migration 055 drops `boston_311_daily`.

Trade-off: there is no 311 history to chart over months. If we want that later, a
monthly count per district (about 120 rows a year per city) is enough.

## 98. Somerville

Somerville is the second Legistar city (`SOMERVILLE` in
`packages/sync/src/local/somerville.ts`, job `somerville`, every 15 minutes) and the
first on Socrata (311, job `somerville-311`, daily). No new tables: everything goes
into the city-keyed `local_*` tables and `city_311_reports`.

- **Legislation.** Loaded: Order, Resolution, Ordinance, Zoning Ordinance, Mayor's
  Request and Home Rule Petition (about 770 a year). Mayor's requests are most of the
  council's votes (appropriations, grants, appointments, loan orders), so they are in.
  Left out: License, Grant of Location and Small Wireless Facility (about 400 permits
  a year that would bury the legislation; they can be added later as a hidden type),
  and communications, minutes, committee reports, citations and remembrances. The
  cursor's `otherTypes` still logs a new type. Matters are cited "File #26-1303".
- **Seats without a seat map.** Somerville's office records name the seat ("Ward Three
  City Councilor", "City Councilor At Large"), so `LegistarCity.seatFromTitle` reads
  it and no JSON needs editing after an election. A seat map entry still wins; Boston
  has no `seatFromTitle` and is unchanged.
- **Committees are bodies.** Boston files hearings under the council and names the
  committee in the location (§80); Somerville gives each committee its own Legistar
  body and puts "Virtual" in the location. `LegistarCity.committeeBodies` (body name →
  the name shown, "Finance Committee" → "Finance") makes the sync read the council's
  and those bodies' meetings in one request (`(EventBodyId eq 138 or …)`) and file each
  under its body. The ten active committees that met in the last year are listed;
  inactive bodies (the old special committees) are not read. Body ids are looked up
  once and kept in the cursor; a renamed body is logged. Boston, without
  `committeeBodies`, makes the same request as before.
- **No votes.** Somerville's Legistar records no roll calls, as in Boston.
- **311 on the portal's side.** One SoQL query a day asks data.somervillema.gov for
  service requests (classification "Service"; information calls and feedback are not
  requests for work) of the last 62 days, counted per day, ward and type (about
  6,000 groups). The dataset has no closed date: a request whose latest status is
  "Closed" closed at that status's date, and SoQL's `median()` gives the hours to close
  per group. SoQL has only whole-day differences (`date_diff_d`), so hours are whole
  days × 24 plus the minutes between the clock times. Dates are text in local time and
  compare in order. No request is read or stored, only the report.
- **No "on time".** The city sets no target times, so the report carries
  `onTime: false` and the pages show the share closed so far instead of "Closed on
  time" (Boston's reports are unchanged).
- **Wards.** MassGIS Wards and Precincts (2022) publishes Somerville as 28 precincts.
  `load-districts.ts` now dissolves features that share a district into one shape
  (`st_union`), so the source is the state's ArcGIS query for the town, with 7 wards.
  The city's own "Wards" download is a zipped shapefile.
- Pages say "ward" where the city does (`districtWord`): the map, the address
  lookup, the councilor filter and the 311 menu.

## 99. Cambridge

Cambridge is the fourth-largest city in Massachusetts and the first we cover whose
council is elected entirely citywide (nine councillors, proportional representation;
the council picks the mayor). Its records are open but spread over three systems, all
public and keyless (approved by the owner: the IQM2 portal, the city's Socrata portal
and Census TIGERweb; Cambridge's PrimeGov, the same vendor and kind of source as
Worcester's, was approved by the owner once the move below was found):

- **The council moved systems in January 2026.** Until then it used IQM2 / Accela
  Legislative Management (cambridgema.iqm2.com); since then PrimeGov
  (cambridgema.primegov.com). IQM2 still answers, but its last agenda is from
  February 2026 and its meeting list stops in April. So `sync-cambridge` reads both:
  the IQM2 archive for meetings from 2025-01-01 to the end of 2025, once (newest
  first, a meeting at a time, with checkpoints; about 1,500 requests at roughly one a
  second, so a few runs), and PrimeGov every 30 minutes for 2026 on. IQM2's member
  list is still current and gives the councillors, weekly.
- **IQM2.** The JSON API under `/api/` is undocumented; every response is checked
  (`checkShape`) and a renamed field fails the job. Meetings come per body
  (`ListWithMeetingType?Range={year}&Group={id}`), each agenda from `Outline`. Sponsors
  and votes are only on each file's public page (`Detail_LegiFile.aspx`): the
  sponsors line and each meeting's "RESULT: … [4 TO 5]" with YEAS, NAYS, ABSENT and
  PRESENT by name. A page without a file number throws.
- **PrimeGov.** Each council meeting has an "HTML Final Actions" page once the clerk
  publishes it (two days or so after the meeting): every item with its sponsors
  ("COUNCILLOR NOLAN"), its result and roll call ("RESULT: Order Adopted [8-0-1]",
  "YEAS: Councillor Al-Zubi, …"), or "[VV9]" for a voice vote with no names. Before
  that the agenda is read (items and sponsors, no results). A page is read again only
  when the city republishes it (template id and publish date in the cursor). Committee
  agendas list topics rather than filed items and aren't read; their meetings are.
- **One matter across both systems.** IQM2 cites "POR 2025 #171", PrimeGov
  "POR 2026-185". Both become one key, kind × 10⁸ + year × 10⁴ + number
  (`ma-cambridge-220250171`), shown as "POR 2025-171" (`docketPrefix` is empty). An
  order filed in 2025 and acted on in 2026 is one page. Actions carry their meeting
  in `event_id` (IQM2's id, or 1,000,000 + PrimeGov's), and each write replaces only
  its own source's actions, then renumbers by date; the newest record's wording and
  link win.
- **What is kept.** Policy orders (POR), City Manager items (CMA), ordinances (ORD),
  committee reports (CC) and resolutions (RES, congratulations and condolences
  adopted together, typed "Consent Agenda Resolution" so the existing toggle hides
  them). Left out: public communications (COM, residents' letters by name; PrimeGov
  bundles them per meeting), applications and petitions (APP: one resident's curb cut
  or sign, by address), other officers' communications (COF) and the clerk's
  awaiting-report lists (AR).
- **Roll calls.** Named votes go to `local_votes` (`ma-cambridge-ei{matter}{date}`),
  so following a councillor shows their votes in the feed; resolutions' votes aren't
  stored. Names are matched to councillors by full name or last name, allowing one
  typo ("SIDDIQUII", "AL-ZUB") and a hyphen printed as a space when only one
  councillor is that close. Councillors named in 2025's records who have left (two)
  are added as former officials so their votes are theirs. Feed events (new items,
  new actions) start after the first full read of each source.
- **Open data** (`sync-cambridge-data`, daily, data.cambridgema.gov): 311 from the
  city's SeeClickFix table, four columns of the last 62 days (when opened and closed,
  category, status; never addresses, descriptions or photos), counted here and stored
  as the report (§97). The city sets no target times, so the report carries
  `onTime: false` and pages show the share closed instead of "closed on time".
  Operating budget and revenues: adopted budgets summed on the portal per department,
  division and category, the newest three years, into `city_budget_lines`. Capital:
  the five-year plan folded into `capital_projects` (year 1, years 2–5, total); the
  city publishes no spending to date, so project pages show the year being adopted
  against the five-year total (`planSources.spending: false`).
- **Tables keyed by city.** `capital_projects`, `city_budget_lines`, `zba_appeals` and
  `zba_decision_counts` were keyed by Boston's ids alone; migration 057 adds `city` to
  their primary keys, and Boston's syncs now delete only Boston's rows (they deleted
  every row not in Boston's file, which would have emptied any other city's).
- **Not loaded: zoning appeals.** The city's Board of Zoning Appeal table (urfm-usws)
  has no hearing dates (only legal deadlines) and no decisions, and few cases since
  2025 (43 in 2025, 21 so far in 2026), so it supports neither the upcoming-hearings
  list nor decision counts. The board's agendas are on PrimeGov, a possible later
  source.
- **Map.** With no districts, `council_districts` holds the city's boundary as
  district 0 (Census TIGERweb incorporated places, GEOID 2511000), so an address in
  Cambridge finds all nine councillors. The Council tab draws no district map and
  offers no "find your district" for a city with `districts: 0`.

First full load (October 2026): 218 meetings (123 from IQM2), 1,313 matters (774 from
2025), 2,501 actions, 1,629 sponsors and 790 named roll calls (66 split) with 7,100
positions, in about 20 minutes; a rerun writes nothing. 311: 2,073 requests in the
last 30 days. Budget: FY25–27 operating and revenue lines ($1.03B in FY27); capital:
56 projects in the FY27–31 plan.

## 100. Bristol and Middletown, Connecticut

The first cities outside Massachusetts, and two new kinds of source. Both are
keyless and approved by the owner.

- **Bristol: CivicClerk.** `bristolct.api.civicclerk.com/v1` is public OData JSON:
  events (15 a page, `@odata.nextLink` for the next), the boards ("categories") and
  each agenda as a tree of sections and numbered items ("2026-2402"). The firewall
  turns some scripted user agents away, so `CivicClerkClient` sends a browser-like
  one. Start times are the city's wall clock written with a "Z"; they are read as
  local. `sync-bristol` (hourly) keeps the City Council, its joint meetings with the
  Board of Finance and the council's Ordinance, Real Estate and Salary Committees
  (the other fifty-odd boards are left out), found by name so a renamed board fails
  the job. Each numbered item is a matter, `ct-bristol-{year × 100,000 + number}`,
  cited as "Item 2026-2402", with an action for each meeting it is on (like
  Worcester's, §87); procedure (call to order, minutes, public participation) is
  left out. Agendas are read once, and again while their meeting is within two
  weeks. CivicClerk has vote fields, but Bristol leaves them empty: outcomes stay in
  the minutes PDFs, which are linked.
- **Bristol's districts.** Two councilors for each of three districts, plus the
  mayor. The district map is a PDF street index, not shapes, and we don't guess
  polygons. "Load council districts" loads the city's whole boundary from the Census
  Bureau's TIGERweb (Incorporated Places, by GEOID) as district 0, so an address in
  Bristol finds the whole council; the roster gives each councilor's district for
  their page. A city can now say `districtMap: false`, and the pages never draw
  district 0 as a district.
- **Middletown: a CivicPlus Agenda Center.** The council's postings come from the
  listing form (`/AgendaCenter/UpdateCategoryList`, category 14), the agendas are
  text PDFs (a few are plain text), so this is a daily GitHub Action like
  Worcester's agenda loader, which also reads the members' page. Matters are the
  items under Resolutions and Ordinances, Old Business and Appropriations;
  resolutions are numbered only once adopted, so new items are cited "Item 11A,
  Oct 5, 2026", and items the agenda cites by number ("Resolution No. 81-26",
  "Ordinance No. 2-26") keep that number and one matter across meetings, as do items
  carried with the same wording. Public hearings, reports and grant confirmations
  are left out. A regular agenda that reads as fewer than eight items is skipped
  and retried; the run fails when every regular agenda read is that short.
- **Not yet: Middletown's minutes.** They record each vote with a named roll call
  ("approved unanimously with 10 Aye votes. (AYE: Councilmembers …)") and the
  resolution number given on adoption, but they run past 100 pages, repeat the
  resolution text, and number items differently from the agenda. Matching votes to
  agenda items reliably needs more work than this first step; the minutes are
  linked from each meeting.
- **Middletown 311: SeeClickFix.** The public API v2 lists issues for the place
  ("middletown", about 450 a year). The job reads the last 62 days (a page or two,
  at most one request a second), counts them in memory by day and request type, and
  stores only the report (§97); no issue, address or description is kept.
  SeeClickFix has no deadlines, so the report says `onTime: false` and the pages show
  how many closed instead of a share closed on time. Bristol barely uses
  SeeClickFix, so it has no 311.
- **Pages.** Both cities use the shared pages; CT's Local tab lists them. A city
  can name its full council's meetings (`councilBody: 'Common Council'`). Find my
  reps says "the whole council" for an address matched to a city's boundary rather
  than a district.

## 101. Connecticut in depth

Connecticut is the second state covered like Massachusetts (approved by the owner:
Open States detail, CourtListener's `conn`, and the Governor's orders on
portal.ct.gov). It is settings and one loader, following docs/extending.md.

**Bills.** `CT` joins `FIRST_CLASS_STATES`. Its bill requests ask for actions, votes
and abstracts in the same request (`include=`), so the detail costs no extra
requests per page. What changes in the Open States budget (450 a day, at most 200 a
run, hourly):

- Steady state: a first-class state is checked every run (others once a day), so
  Connecticut adds one catch-up request an hour, about 24 a day, plus pages when bills
  move (about 10 a day at the height of a session). Before: about 24 (Massachusetts) +
  51 (one check per state) + 7 (weekly session counts) ≈ 82 a day; now about 106,
  leaving about 340 a day for first loads.
- Fairness: a round used to put every first-class state before each other state, so
  two first-class states would have taken two thirds of a round. Now first-class
  states take turns in the odd slots (`billRound`): together about half the requests,
  each about a quarter, and every other state still moves every night.
- Bills already stored slim: Connecticut's 2026 session (1,283 bills) was loaded
  without detail and has ended, so nothing would update it. A first-class state whose
  stored session has no histories is read once more, newest first, with the detail
  (`detail` in its cursor; Massachusetts, which has its histories, is not re-read):
  about 65 pages, under a day.
- Session rollover is unchanged: Connecticut's sessions are annual ("2025", "2026"),
  so each January the previous year's bills, histories and roll calls are dropped and
  the new session loads as bills are filed. Storage therefore never holds more than one
  Connecticut session.
- Votes: only floor votes are stored (`isFloorVote`: a vote whose organization is a
  chamber or a one-house legislature; a vote with no organization is kept, which is
  how Massachusetts behaves). Connecticut records committee votes on most bills; they
  would roughly double the vote rows and the site shows chamber votes.

**Storage.** Floor roll-call positions dominate. A short session (1,283 bills in 2026,
about 9 actions a bill, about 400 floor roll calls of 36 senators or 151
representatives, about 110 positions each): actions about 11,500 rows (2–3 MB),
sponsors and abstracts 2–3 MB, roll calls 45,000–90,000 positions (5–10 MB), with
indexes about **17–25 MB**. A long session (about 4,000 bills, 1,000+ roll calls):
**40–60 MB**. Against §77's 400 MB limit (expected 290–325 MB) the long-session peak
leaves little room; the yearly rollover bounds it, and dropping committee votes keeps
it there.

**Pages.** Connecticut bills that passed a chamber or became law (latest passage date,
or a latest action saying passed, Public Act, Special Act, signed, vetoed or
transmitted to the Governor) get prerendered pages, like Massachusetts bills that
moved; bills still in committee (most of them) open from the shared fallback page.
That is a few hundred pages a session at about 30–40 KB each, well under 20 MB of the
300 MB site budget. Bill pages link to the bill's status page on cga.ct.gov
(`ctLegislatureUrl`: `cgabillstatus.asp?selBillType=Bill&which_year=2026&bill_num=5001`;
the number alone picks HB or SB, checked live). The CGA's CSV files were approved too,
but Open States has what the pages need, and cga.ct.gov sends an incomplete TLS chain
(a server would have to bundle the GoDaddy G2 intermediate), so they are not used.

**Supreme Court.** `{ court: 'conn', state: 'CT', since: '2024-01-01' }` in
`STATE_COURTS`. CourtListener math, state-courts share 50 a day (of 110), runs every
three hours with at most 8 requests: steady state is one listing request per court per
run (16 a day for two courts) plus one opinion text per new decision (Massachusetts and
Connecticut together about 1 a day). The first load is one request a month since
January 2024 (34), done in a day, then about 280 opinion texts at up to six a run,
about 9 days from what the share leaves. The share does not need to change. The
Appellate Court (`connappct`, several hundred decisions a year) is left out: its texts
would outrun the share. The opinion-text reader was written for Massachusetts slip
opinions; on Connecticut's it will mostly find the opening paragraph and no subject
keywords (untested on real Connecticut text: CourtListener needs a key we don't have
here). Page titles name the court once ("Connecticut Supreme Court").

**Governor's orders.** The Governor's office list (portal.ct.gov, plain requests work)
has every order since 1971 with its date, a one-line description and a link to the
signed PDF. Numbering doesn't fit an integer: Governor Lamont's first orders run 1 … 7,
7A … 7ZZ, 7AAA … 7OOO, 9A … 14F, then by year ("26-3", the third of 2026); earlier
governors' numbers repeat his. So (migration 060):

- `label` (text, unique per state, case-insensitive) is what the order is called; its
  page is `states/ct/governor/26-3/` and its discussion id `ct-26-3`. Massachusetts'
  labels are its numbers, so its addresses and discussion ids don't change.
- `number` stays the integer key and sorts: year-numbered orders as YYYY×100 + n
  (202603), the early series as base×100 + letters (A…Z 1–26, AA…ZZ 27–52, AAA…ZZZ
  53–78: 7OOO is 767). The site lists orders by date.
- Only governors' own folders are read (Lamont's 141 orders); earlier governors'
  ("others") collide with his numbers and are left out. A new governor whose labels
  repeat Lamont's fails the loader with a message rather than overwriting.
- Title: the office's one-line description (always clean). Summary and reason: from
  the PDF (`pdftotext`), as for Massachusetts (§91), only when its text reads cleanly.
  Many PDFs are scans: some have no text, some OCR text with errors ("inf01med"),
  which is not quoted. On the live run 107 of 141 orders had a summary.
- `scripts/load-ct-orders.ts` (weekly, "Load CT governor orders"): about five list
  pages, and a PDF only for a new order or a changed file (its URL carries a revision).
  It fails on fewer than 100 orders.
- Health: Connecticut issues one to three orders a year, so a 180-day limit would
  flag it most of the time. A state with fewer than eight orders in two years may go
  450 days (`data_freshness`, migration 060).

The Governor and Courts tabs, the state's Overview, search, Data status, the menu and
the states page pick Connecticut up from data and `STATE_FEATURES`; discussions can be
opened on its bills, orders and decisions (jurisdiction `ct`, already allowed).

## 102. Site size budget: 500 MB

With Somerville, Cambridge, Bristol, Middletown and Connecticut merged, a production
build came to 298 MB (6,463 pages; bill pages are 137 MB of it), against the deploy
check's 300 MB, before any of the new places had data. The check is our own margin
under GitHub Pages' 1 GB limit, so it is raised to 500 MB. Prerendering stays limited
to notable items (§41). If the site nears 500 MB, the next saving is bill pages, which
carry their actions twice (in the HTML and in the timeline island's props).

## 103. Ballot questions

Statewide ballot questions are shown with the state's own write-up, not ours. For
Massachusetts that is the Secretary of the Commonwealth's "Information for Voters"
guide (the booklet mailed to every household, approved as a source in October 2026),
which has one web page per question with fixed sections: the Attorney General's
summary, what a yes and a no vote do (Attorney General and Secretary), the fiscal
consequences (Administration and Finance), the 150-word arguments for and against
(each written by its own side, or by the Secretary when no side files one), the
Legislature's committee reports and the full text.

- **Stored as published.** `ballot_questions` keeps every section as plain paragraphs,
  with each section's own line on who wrote it (`notes`), so the site can show the
  text verbatim and say whose words they are. Under 1 MB a year.
- **Even-handed layout.** A question's page shows a yes and a no vote side by side,
  then the summary and fiscal note, then the two arguments side by side in equal
  boxes with their authors' names and websites (the guide's street addresses and
  phone numbers are left out), then the reports and full text folded. Results show
  in a neutral chip once certified counts are on file (`yes_count`, `no_count`).
- **Reading the guide.** sec.state.ma.us turns away plain requests and headless
  browsers that say so, and after a few pages it turns away a browser too for a
  while. The "Load MA ballot questions" workflow reads the pages in Chromium with a
  desktop browser's user agent, five seconds apart, and retries a blocked page in a
  fresh session after a pause of one minute or more. A full run took about 25
  minutes in testing (seven pages turned away once or more); the workflow allows 90. The parser
  (`congress-client/src/ma-ballot.ts`) takes paragraphs from tags and from blank
  lines (some of the guide's HTML is bare text), finds an authors block with or
  without its "Authored by" label, and fails when a page has no question heading or
  lacks the summary, the yes and no statements or the full text.
- **When.** Weekly, to pick up corrections; in an odd year, or before the guide is
  published, a run writes nothing and succeeds.
- **Connecticut** has no citizen initiatives; voters see only constitutional
  amendments the legislature refers (none in 2026; the next scheduled question is
  the 2028 convention question). The Secretary of the State publishes those with
  explanatory text from the Office of Legislative Research, which fits the same
  table when one is on the ballot. Local questions (town bond votes and the like) are
  posted town by town in different forms and are not loaded.

## 104. Supreme Court: who wrote what

CourtListener keeps recent Supreme Court decisions as one combined document (the
slip opinion with every separate opinion in it), so its concurrence and dissent
counts were zero for every case we hold, and case pages named only the opinion of
the Court. The opinion text the scotus sync already reads for the syllabus names
the rest:

- each separate opinion opens with a heading, in slip opinions and orders alike
  ("JUSTICE THOMAS, with whom JUSTICE GORSUCH joins, dissenting."), giving its author,
  its kind and who joined (`separate_opinions`);
- argued cases end the syllabus with the Reporter's lineup ("Roberts, C. J.,
  delivered the opinion of the Court, in which …"), kept word for word with names
  in their usual case and report page references dropped (`opinion_lineup`).

Case pages list each concurrence and dissent with who joined, and the lineup; the
list's dissent and concurrence counts come from the same text (an opinion that
dissents in part counts as a dissent). Each case is read once, newest first, from
the scotus job's share of the CourtListener budget, so the 650 cases on file fill
over two to three weeks, the last full term within a few days.

The state high courts get the same, with fixes to what they showed before:

- **Openings.** Slip opinions are double-spaced (a blank line after every line), so
  the opening paragraph stopped at its first line: Massachusetts pages showed
  fragments such as "This appeal involves the intersection of". A paragraph now ends
  at an indented line, not a blank one; page numbers, footnote markers and line-end
  hyphens are removed; and it is cut at a sentence end (not after "State v." or
  "G. L. c."). Text extracted without the layout works too.
- **Connecticut.** Its author line ("MULLINS, C. J.") is now recognized, and the
  court's opinion is read rather than whichever opinion CourtListener listed first
  (Connecticut files concurrences and dissents as their own documents). Its
  syllabus is copyrighted by the Secretary of the State and is not used.
- **Who wrote separately.** Massachusetts headings ("KAFKER, J. (concurring, with
  whom Wendlandt, J., joins).") fill `state_court_cases.separate_opinions`, and its
  dissent and concurrence counts, which were zero for the combined documents.

Migration 063 marks every state decision to be read again (about 600, newest
first, six per three-hourly run, so about two weeks).

## 105. Safe links, a Content Security Policy and Pol.is in its own frame

From the October 2026 review (`CLAUDE.md`):

- **Sign-in redirects.** `safeNext` resolves the return path against the site's
  origin and keeps it only when it stays there; `/\evil.com` (which browsers read as
  `//evil.com`) and `//evil.com` are refused.
- **Upstream URLs.** `safeUrl()` (`congress-client/src/safe-url.ts`, shared by the
  syncs and the site) keeps only absolute http(s) URLs. The syncs apply it where an
  upstream string becomes a stored link or photo (Congress.gov, Federal Register,
  Open States and openstates/people, Legistar, IQM2, city sites), and every page
  applies it again where such a value becomes an `href` or image `src`; a value that
  fails renders as text without a link.
- **Content Security Policy**, as a `<meta>` tag from Astro's `security.csp` (GitHub
  Pages can't send headers): scripts only from this site or hashed by Astro at
  build, no plugins, frames only from pol.is, connections only to this site and
  Supabase, images from any https source (photos come from many government sites).
  Style attributes stay allowed. The few scripts that must run before the page is
  drawn (theme, the "scripts run" mark, photo fallbacks), the menu and the 404
  redirect are small files in `site/public/js/` rather than inline code.
- **Pol.is.** The site builds the Pol.is iframe itself (the same address
  `embed.js` built: `/{site_id}/{page_id}?…`) instead of loading `embed.js` into the
  page, so no Pol.is script can read the page or the session in localStorage. The
  frame is sandboxed, sends only the site's origin as its referrer, and grows to the
  height Pol.is reports.

## 106. Per-client limits, locked profile ids, pinned workflows

From the October 2026 review (`CLAUDE.md`):

- **Per-client limits.** `private.rate_limits` counts hits per bucket and client in
  fixed windows (`private.hit_rate_limit`). The client is a SHA-256 of the caller's
  IP address with the date mixed in, so no address is stored and keys can't be
  linked across days; rows are purged after a day (`purge-rate-limits`). Limits:
  anonymous discussion requests 20 an hour per address and 20 per browser id, on top
  of the site-wide 300; `fetch-on-demand` 60 lookups an hour and `geocode` 20 an hour
  per client, on top of their shared API budgets (`withinClientLimit` in
  `packages/sync/src/rate-limit.ts`). The privacy page says so.
- **Retention.** Anonymous discussion requests older than 180 days are purged
  (`purge-discussion-requests-anon`), like feed events.
- **Signed-in requests** are capped at 300 per user, like follows (500).
- **profiles.** Signed-in users may insert and update only their own address
  fields; `polis_xid`, the random id Pol.is sees, is set by the database and can't
  be changed. TRUNCATE (which row-level security doesn't cover) is revoked from users
  on the per-user tables.
- **Workflows.** Every action is pinned to a commit SHA (the tag in a comment), the
  Supabase CLI to 2.120.0 and Deno to 2.9.7. Secrets are set on the steps that use
  them, and workflow inputs reach shell commands only through `env:`, quoted.

## 107. Database jobs in the health check; warnings apart from failures

From the October 2026 review (`CLAUDE.md`):

- **The size alarm.** `private.check_database_size` wrote its status row and then
  raised, which rolled the row back, and `db-size` wasn't in `private.job_schedule`:
  the alarm could never fire. It now records the error and returns, and is
  registered (weekly, warns above 400 MB).
- **Database-only jobs** (the purges, the member-stats refresh, the monthly trim)
  run through `private.run_db_job`, which records each run's start, success or
  error in `sync_state` (the job's own work is rolled back on error; the record
  stays), and each is registered in `private.job_schedule`, so `health_rows()` and
  the Data status page see one that stops or fails. A DB test checks that every SQL
  cron job is wrapped and registered.
- **Warnings and failures.** The daily Sync health check fails only on job
  problems (failed, overdue, died mid-run, never ran). A dataset with nothing new
  for longer than usual is a warning: listed, annotated on the run and in its
  summary, but not failing it, so one quiet source doesn't keep the alert
  permanently red and hide a real failure.
- **A second channel.** When the `HEARTBEAT_URL` secret is set, each run pings it
  (adding `/fail` when the check failed), for a dead-man's-switch service that
  alerts when the checks fail or stop running (GitHub disables scheduled workflows
  after 60 days without commits). Which service is the owner's choice.

## 108. Prebuilt pages for followed items; the size projection rechecked

From the October 2026 review (`CLAUDE.md`):

- **Followed items.** Every followed bill, state bill and council item got its own
  prebuilt page, so one account following 500 bills added 500 pages to the site
  (§102's budget). `followed_targets` now counts followers (still no user ids), and
  the prerender views take a followed item only with two or more followers. One
  follower's item opens from the client-rendered fallback page, as items newer than
  the last build already do.
- **State bills of a past session** are no longer deleted when a new session starts
  if someone follows them, a discussion is about them or someone asked for one
  (`sync-state.ts`, CLAUDE.md rule 5).
- **Database size, rechecked.** §77 expected 290–325 MB once loaded, with each past
  Congress trimmed to bills and vote totals. §94 (migration 054) now keeps the
  member-by-member positions of the Congress just ended. Measured in October 2026:
  383,646 positions for 1,591 roll calls of the 119th Congress so far (about 241 a
  roll call), about 180 bytes each with indexes; a full Congress is about 450,000
  positions, **about 80 MB**. From January 2027 the 119th's stay while the 120th's
  grow, so the peak, at the end of 2028, is about **370–405 MB**: under the 500 MB
  free tier, but at the size alarm's 400 MB. If the alarm fires, the planned step is
  to keep the last Congress's positions only for final votes (passage, conference
  reports, suspensions, veto overrides) and nominations, about 40% of roll calls,
  which cuts the 80 MB to about 32 MB. Members' pages for that Congress would then
  show their votes on final passage, not every procedural vote.

## 109. Estimated counts and an index for state bill search

From the October 2026 review (`CLAUDE.md`): `selectWithCount` asked PostgREST for an
exact count on every browser query, so a search counted every match, and it skipped
the build-time retries `select` has. In the browser it now asks for an estimated count
(exact up to PostgREST's 1,000-row limit, the planner's estimate above), and the bill
list says "About 12,300 bills" above that; at build time counts stay exact and
requests are retried. The state Bills tab's title and number search (`ilike
'%term%'`) read every bill of the state; trigram indexes on `state_bills.title` and
`identifier` (migration 067, a few MB at 30,000 bills) serve it. Federal bills and
council items already search with full-text indexes.

## 110. Loaders in packages/sync, with database tests

From the October 2026 review (`CLAUDE.md`): the GitHub Actions loaders kept their
database logic in `scripts/`, untested, each with its own copy of the PDF reader and
user agent, and the Worcester budget loader didn't check HTTP status on PDFs. Now:

- Each loader's logic is a `loadX(sql, options)` function in
  `packages/sync/src/loaders/` (Connecticut and Massachusetts governor's orders,
  Massachusetts ballot questions, Worcester agendas and budget, Middletown agendas),
  exported from `@civic/sync/loaders`, a Node-only entry point that the Edge
  Functions never import. Fetching, PDF text, the clock and (for the headless-browser
  loaders) page reading are passed in; Playwright stays in the scripts.
- One `pdfText` (`loaders/pdf.ts`), one set of user agents (`USER_AGENT`,
  `BROWSER_USER_AGENT`, `DESKTOP_USER_AGENT` in congress-client's `http.ts`), and
  every request through `HttpClient` (status checked, retried; `post()` added for the
  Middletown listing form).
- Each has a DB test against recorded fixtures: a first load, a quiet rerun, and its
  guards (minimum counts, changed layouts, a failed download).
- Behaviour is unchanged, with two small differences: the Worcester agendas loader
  now records a failed meeting listing in `sync_state` (it used to fail before the
  run was recorded), and Middletown's requests use the shared browser-like user
  agent.

Kept as they were, worth tightening later: the Worcester budget loader treats an
empty search result as nothing to load and deletes all of Worcester's operating rows
when it loads one year; the Middletown loader counts each listed meeting as written
even when unchanged.


## 111. Your government on the home page, without an account

A review of the site as a reader trying to keep up found that the most useful thing it
knows, who represents you, was forgotten after every lookup unless you made an
account, and the home page was the same for everyone: a reader had to go looking for
their own representatives each visit. Now:

- **Remember on this device.** After a Find my reps lookup, a signed-out visitor can
  keep the result in the browser's local storage (`commonhall-area`,
  `site/src/lib/my-area.ts`): the town, state and ZIP and the districts, the same
  fields a saved profile holds, never the street address. Nothing new is stored on
  the server; Forget removes it. Signed-in visitors still save to their account.
- **The account's districts first, then the device's.** `savedDistricts()` (auth.ts)
  returns the account's when there are any, else the device's, so the pinned "Your
  representatives" on the Congress, Legislature and Council tabs (decision 88) now
  work for signed-out visitors too. This reverses "nothing shows when signed out";
  follows still need an account.
- **Your government** (YourArea) replaces the address form on the home page once
  districts are known: the representatives (members of Congress, state legislators,
  district councilor), the four latest roll calls the visitor's members of Congress
  voted in with each one's position (only the newest vote on a bill or nomination),
  and the city's glance (next meeting, 311, budget). It reads our own tables only:
  four small selects and one of `member_votes`. head.js marks `html[data-area]` before
  first paint so a returning visitor doesn't see the address form flash.
- **The home page's number tiles are gone** (bills this Congress, roll calls, orders
  this term and so on). They were counts, not news, and took a phone screen; each
  section page still shows its own. On phones "Latest" shows four items and no longer
  hides the ballot.

## 112. Lists that open on what matters, and less to scroll past

From the same review (decision 111), the list pages put charts, filters and noise
between a reader and the list:

- **Bills open on bills that moved past committee** (passed a chamber, sent to the
  President, vetoed or law), latest action first, 25 to a page with a pager. Most of
  each day's activity is new bills referred to committee, which buried the rest. "Show
  all activity" (`?scope=all`) lists everything; any search or filter searches all
  bills, so links like `?sponsor=` and `?policy=` are unchanged. "Where bills stand"
  and "Most active topics" stay above the list (the owner wants the overview first),
  a little tighter on phones. On phones chamber, party, sort and
  "Has a discussion" sit behind "More filters" unless one is set, and long official
  titles end after three lines in lists.
- **A state's latest bills leave out agency reports** filed like bills ("A
  communication from the Comptroller…", "…Audited Financial Statements"), which filled
  Massachusetts' list. The pattern (`lib/state-filler.ts`) runs in the query
  (`not.imatch`, so the limit and count are of bills) and again in the page; a search
  on the Bills tab still finds them.
- **The states page leads with the picker**: the state menu and map first (with a
  shortcut to the visitor's own state when it is remembered on the device), then one
  card per in-depth state listing its city councils, replacing eight large cards. A
  state's Overview lists its city councils as rows instead of cards.
- **Search** shows the best three instant matches, then bills from full-text search,
  then the rest, so a topic word ("housing") reaches bills before a list of
  committees; on phones each result's kind sits above a two-line title.
- **The phone menu starts with Yours** (your representatives, feed, account), and
  the footer's 21 data sources fold under "From 21 public sources".

## 113. Detail pages: your members first, and what a vote was on

From the same review (decisions 111 and 112):

- **Bill pages** say what the visitor's own members of Congress did on the bill, when
  their districts are saved (YourRepsOnBill, prebuilt and live bill pages alike):
  sponsored or cosponsored it, and Yes, No, Present or didn't vote on each of its
  roll calls in their chamber; a chamber with no roll call says so, since bills often
  pass by unanimous consent. It is one read of `members` and one of `vote_positions`
  (the bill's vote ids and the two or three members). On phones the status tracker
  is two short columns instead of a six-row list, so the summary starts sooner.
- **Vote pages** lead with what the vote was on ("Keith Sonderling to be Secretary of
  Labor") with the formal question ("On the Nomination PN1129") under it, and show
  how the visitor's senators or representative voted above the party breakdown,
  read from the positions the page already loads. Vote lists (a member's votes, the
  votes page) put the same subject first and the question and tally second.
- **Member pages** put Call the office and Write to them (or Website) beside Follow,
  add jump links (Votes, Bills, Committees, Contact, Money), show recent votes before
  sponsored bills, show five sponsored bills with a link to all of them, and move
  campaign money after committees and contact on phones. On wide screens committees
  and contact stay beside both.

## 114. State budgets: Massachusetts from the Comptroller's CTHRU

The owner approved four budget sources (October 2026): the Massachusetts
Comptroller's CTHRU, data.ct.gov, the Treasury's Fiscal Data API and USAspending.
Massachusetts comes first, as a Budget tab on the state's pages like Boston's.

- **Source.** CTHRU's "Budget_Actual_With_Other_Spending_Authorizationv3_Gen2"
  (cthru.data.socrata.com, kv7m-35wn), the dataset behind CTHRU's budget pages,
  refreshed daily: every appropriation account by fiscal year since 2005 with the
  original enacted budget (the GAA), supplemental budgets, the total enacted, the
  total available for spending and total expenses. `sync-state-budget` runs daily,
  reads the dataset's `rowsUpdatedAt` first and skips an unchanged dataset, and
  otherwise reads three fiscal years summed on the portal in one or two requests.
  It fails when a column it needs is gone and keeps the stored budget when the newest
  year reads fewer than 700 accounts with money (FY27 has 930 in October).
- **Accounts by department.** An account's enacted amount sits with the department it
  was appropriated to and its spending with the department that spends it (Chapter
  70 school aid is enacted under Education and paid by the Department of Revenue).
  Summing by account alone and labelling each with one department put $4.4 billion
  under a $38 million office, so `state_budget_lines` keeps one row per account and
  department, as the Comptroller reports them; `state_budget_totals` adds them up by
  secretariat and category (the Comptroller's appropriation classes), and
  `state_budget_accounts` adds each account back together under the department with
  the most enacted, for the line-item search. Rows with no amount are left out:
  about 4,500 rows, 1.3 MB.
- **What the page says.** "Enacted" is the total enacted (GAA and supplementals),
  "Spent so far" is total expenses, with how much of the year has gone, and last
  year's spending beside what was available. The Comptroller's definitions of each
  column are quoted on the page word for word, and account names keep their initials
  (MBTA, DCF) when put in title case.
- **Build cost.** The tab reads the totals view (a few hundred rows) and the newest
  year's accounts (about 930 rows), and serves those as `budget.json` for the search;
  only states with a budget get the tab.

## 115. The federal appropriations tracker, from bills we already hold

The second part of the budget work (decision 114): a Budget page under Congress
(`/budget/`) showing how the year's federal funding stands. It needs no new source.

- **Which bills.** The twelve regular appropriations bills are recognised by title
  ("Department of Defense Appropriations Act, 2027", or "Making appropriations for …
  for the fiscal year ending September 30, 2027") and matched to the twelve
  Appropriations subcommittees by name, the House's "National Security, Department of
  State" bill counting as State and Foreign Operations. A bill naming several
  subcommittees, or a "Consolidated Appropriations Act", is a package; the
  subcommittees it funds come from its title and the divisions named in its CRS
  summary. Continuing resolutions are titles with "continuing appropriations". Rules
  for floor consideration (H.Res.), supplementals, advance appropriations and
  authorization acts are left out. All of it runs at build time over the bill list
  the Bills page already loads; only packages and stopgaps fetch their summaries.
- **Where each stands.** Congress.gov's status, with "Reported by committee" for a
  bill on the House Union Calendar or the Senate Legislative Calendar (Congress.gov
  still calls it in committee). A subcommittee counts as funded when its own bill or
  a package covering it became law.
- **Stopgaps.** The end date of a stopgap comes from its CRS summary ("through the
  earlier of December 4, 2026, or …") and the page says so. With no law for the year
  under way, the page says that no spending bill or stopgap has become law, and when
  the fiscal year began; it doesn't call it a shutdown, which the bill data alone
  can't establish.
- **Which years.** The fiscal year under way, and from April to September the next
  one too, whose bills the committees write over the spring and summer. The home
  page's "Latest" carries a funding card while any of the year's twelve is unfinished.

## 116. Federal spending: the Treasury's monthly statement and USAspending

The third part of the budget work (decision 114), from two sources the owner approved,
both public and without a key: the Treasury's Fiscal Data API and USAspending.gov.
One daily job, `sync-federal-budget`, in three parts that stand alone, so a renamed
field in one doesn't stop the others.

- **Money in and out.** The Monthly Treasury Statement's Table 9: receipts by source
  and outlays by budget function for the fiscal year to date, with the same months of
  the year before. It is read only when a new statement is out, and each one is
  checked: both totals must be there and the lines must add up to them. Two
  statements are kept, the newest and, while a year is under way, the last one of the
  year before, so the Budget page shows a whole year beside the months of the new one.
  The two lines that reduce outlays (offsetting receipts, credit repayments) are named
  under the chart rather than drawn as bars.
- **Agencies.** USAspending's agency list: each agency's budget authority, obligations
  and outlays for the year under way, one request a day. Agencies link to their
  USAspending page by slug, checked and passed through `safeUrl`.
- **Awards by place.** USAspending's geography search, by place of performance, for
  each state and congressional district, in three groups: contracts (A–D), grants
  (02–05) and other assistance (06–11). The year shown is the newest that ended at
  least four months earlier (FY2025 until late January 2027), so agencies' late
  reports are in; it is reread weekly, and only one year is kept. Six requests, all
  read before anything is written, so a run that stops partway keeps the stored year.
- **What is shown where.** "Other" assistance turned out to be almost all direct
  payments (in Connecticut $83 billion of $103 billion is direct payments for a
  specified use), counted where they are recorded, and districts' amounts don't add up
  to their state's. So districts show contracts and grants only, states show direct
  payments separately, and every place that shows them says how they are counted.
  Each state's Congress tab lists its districts beside the members who represent
  them; the home page shows the visitor's own district.
- **Size.** About 650 rows, under 300 KB; at most nine requests a day.

## 117. Connecticut's state budget and town budgets, from data.ct.gov

The last part of the budget work (decision 114), from data.ct.gov, which the owner
approved. Both datasets are read by `sync-state-budget`, which now runs in parts that
stand alone (Massachusetts, Connecticut, Connecticut's towns), each only when its
dataset's rowsUpdatedAt has changed.

- **The state budget.** The State Comptroller's "State of CT Expense Data 2012 –
  Present" (43fc-9893), the data behind its OpenBudget site: one line per fund, agency
  and program, summed on the portal. Only the funds the General Assembly appropriates
  are kept (fund types General, Transportation and Other Budgeted): FY2027 comes to
  $28.45 billion in about 700 lines. Federal and other restricted funds,
  capital projects and pension funds are left out; their "recommended" amounts are
  multi-year authority (in FY2026 the Infrastructure Improvement fund shows $9 billion
  "recommended" against $1.2 billion spent), not the year's budget.
- **What the amounts are.** The Comptroller publishes no definitions. The page calls
  "Recommended Amount" budgeted, because OpenBudget compares spending with it as "what
  was budgeted", and says so in its own words under "What the numbers mean"; "Actual
  Amount" is spent. The data is refreshed after each monthly close, so the page gives
  the date of the Comptroller's update rather than a date spending runs through, and
  leaves out the share of the year gone.
- **Where it is stored.** In `state_budget_lines` beside Massachusetts', one account
  per fund, agency and program, the agency as the grouping (Massachusetts'
  secretariat) and the service area as the category, with a new `fund` column. The
  Budget tab's Massachusetts wording (enacted, secretariat, account numbers, the
  Chapter 70 note) moved into each state's entry in `site/src/lib/states.ts`.
- **Towns.** The Office of Policy and Management's "Summary Financial Information from
  Adopted Municipal Budgets" (pcg4-s5rc) into a new `town_budgets` table: all 169
  towns and the City of Groton, six years kept (about 1,000 rows). The Connecticut
  Budget tab lists every town; Bristol's and Middletown's Budget tabs show their
  adopted budget, revenue by source, the four spending parts the summary gives and
  the mill rate, through the same summary the city pages already use for Boston's and
  Worcester's operating budgets.

## 118. Linking to Res Publica: the clauses a bill's sponsor cites

Res Publica (respublicalibrary.org) is CommonHall's sister library of founding texts;
the two link by shared refs (`Constitution.1.8.3`), never by copying texts. The owner
approved two links to start, ahead of the Supreme Court links that wait on Res
Publica's case import:

- **Site-wide.** "Founding texts: Res Publica" in the footer, and a short section at
  the end of the home page.
- **Bills.** Every House bill and joint resolution is introduced with a constitutional
  authority statement (House Rule XII, clause 7), printed in the Congressional Record
  and returned by Congress.gov with the bill as `constitutionalAuthorityStatementText`
  (documented for the bill item in its BillEndpoint documentation, though its OpenAPI
  document lists it only for laws). The bill sync reads it from the detail it already
  fetches, so it costs no requests; `packages/sync/src/federal/authority.ts` turns the
  numbered provisions into refs and `bills.constitution_refs` stores them. Sponsors
  write them every way there is ("Article 1, section 8", "Clause 18 of section 8 of
  Article I", "Art. 1 Sec. 8 Cl. 1", "Amendment XVI"), so the parser reads the parts in
  any order; it was checked against every statement in four days of the Record (201
  statements, two without a numbered provision). Only what the sponsor numbered is
  read: clause names ("the Commerce Clause") are not turned into numbers, and most
  statements cite only "Article I, Section 8". Bills stored before are caught up by
  `sync-committees`, 60 an hour (about 11,000, so about eight days).
- **How the page says it.** "Constitutional authority the sponsor cites:" and the
  provisions, each linked to its text on Res Publica: the statement is the sponsor's,
  not ours. A cited clause Res Publica doesn't have links to its section or article.
- **Reading Res Publica.** Its `/data/refs.json` (every ref with its label and page) is
  read once per build, and the Constitution's provisions (191) are kept: for
  prerendered bill pages, and copied to this site's `/data/constitution.json` for bill
  pages that load on request, so visitors' browsers never call the other site. Each
  link must stay on respublicalibrary.org and passes `safeUrl`. When the index can't be
  read or has changed shape, the site builds without the links rather than fail.


## 119. Layout styles are global, to keep the site under its size budget

Adding the Res Publica footer link and home section (decision 118) took the built
site to 501 MB, over the deploy guard's 500 MB, and the deploy stopped. Most of every
page is shared chrome: the header alone was about 18 KB, and the layout's scoped
styles put a `data-astro-cid-…` attribute on each of its elements (137 in the header).
The layout's `<style>` in `Base.astro` is now `is:global`: every selector in it is a
layout class (`.site-header`, `.footer-col`, …) used nowhere else, apart from
`.badge` and `.is-current`, which it only matches inside its own elements. That saves
about 5 KB a page, about 57 MB across the site's 11,300 pages, with no visible change.
The header still carries its menu twice (phone and desktop); folding that into one is
the next saving if the site nears the budget again.

## 120. A bill's actions in its page once

Decision 102 named the next saving: a prerendered bill page carried its actions twice,
as the timeline's HTML and again as the timeline island's props (JSON escaped into an
attribute). The timeline needs no JavaScript (its earlier actions sit in a `<details>`),
so the page now renders it once as static HTML in the island's slot; the island takes
only the number of actions the build had, and replaces the timeline only when the bill
has a newer action than the build (or the build had none). Sampled on the live site, the
copy was about 3 KB of a 41 KB bill page: about 9 MB across 2,776 prerendered bills, and
much more on long bills (H.R. 1). Most of every page is still the shared header, footer
and scripts, about 25 KB, of which the header's two copies of the menu are the largest.

## 121. CourtListener: a small share for CommonHall, the rest for Res Publica

Res Publica's import of landmark cases (its decisions 39–43) reads CourtListener with
the same token as CommonHall: CourtListener's terms allow one account per person, so a
second token isn't an option. Its default allowance is 5 requests a minute, 50 an hour
and 125 a day, and CommonHall's two jobs could take up to 110 a day. They now take at
most 20 (`sync-scotus` 12, `sync-state-courts` 8, and no more than 10 in an hour;
`packages/sync/src/job.ts`), and run less often: the Supreme Court every 6 hours, the
state courts once a day (migration 072, which also changes their expected intervals in
`private.job_schedule` so the health check doesn't call them overdue). That covers the
usual flow of decisions: a few a week from each state court, and on the Supreme Court's
busiest June days still within a day or two. When Res Publica needs less, the caps and
schedules can go back up in the same two places.


## 122. The members search loads its members as a file

The members page used to carry every member's row in its HTML, hidden until a search
showed it: 535 rows, about 330 KB of a 440 KB page and 3,000 of its 4,300 elements,
which an older iPad took about five seconds to parse and lay out. The rows now come from
`/members/members.json` (about 30 KB, 10 KB compressed, one short array per member),
fetched once the page is up, and the browser builds only the rows a search shows. The
page is about 100 KB with 1,500 elements. Without JavaScript, the states in "Browse by
state" link to each state's page, which lists its delegation, instead of the page
listing every member.

## 123. The roll call plays while the next page loads

Every page is a separate static file, so following a link leaves the old page on screen
until the new one arrives, and on a slow device or connection that can look like a hang.
`site/public/js/navigating.js` shows a small badge at the bottom of the screen with the
roll-call loader and "Loading…" when a link to another page on the site is followed. It
fades in only after 0.3 seconds, so fast loads never show it. It is built in the browser
from the footer logo's mark, so pages carry no extra markup, and it is removed when the
Back button restores a page, or after 20 seconds if a load is stopped.

## 124. CourtListener: back to CommonHall's usual share

Res Publica's import of landmark cases (§121) is done, so CommonHall's CourtListener
jobs go back to what they had before: up to 110 requests a day (`sync-scotus` 60,
`sync-state-courts` 50, no more than 45 in an hour), the Supreme Court hourly and the
state courts every 3 hours (migration 073, which also restores their expected intervals
in `private.job_schedule`). That leaves about 15 a day of CourtListener's 125 for Res
Publica's own updates on the shared token. If Res Publica needs more again, lower the
same two places as §121 did.

## 125. Linking Supreme Court decisions to Res Publica

The last two links planned in §118, now that Res Publica has imported its landmark
cases:

- **The provision a case turned on.** The Supreme Court Database codes the legal
  provision the Court considered in each case (`lawSupp`); codes 100–241 are the
  Constitution's articles and amendments. The SCDB loader now stores it
  (`scotus_outcomes.law_supp`, migration 074), and a decision's page shows SCDB's own
  description of it, word for word from the codebook ("Fourteenth Amendment (due
  process)"), linked to that text on Res Publica. The table from code to Res Publica
  ref is in `site/src/lib/respublica.ts`; a test checks every ref is in the library.
  SCDB numbers paragraphs where the Constitution has clauses (the same divisions), and
  three codes give no article (151–153) and are left out. Statutes (300 and above)
  get no line. About a third of the decisions since the 2020 term have one; the rest
  turned on statutes or rules (124 of 377 in the 2026_01 release). Decisions newer
  than the latest release have none until the next one.
- **Landmark cases.** Res Publica's `refs.json` names each case it holds as
  `Case.<CourtListener cluster ID>`, the same ID CommonHall's decisions are stored
  under, so no separate `cases.json` is needed: a decision Res Publica holds gets a
  short note linking to its page there. Res Publica's cases go back to the founding
  and CommonHall's start with the 2020 term, so few overlap today (Dobbs, Kennedy v.
  Bremerton, Americans for Prosperity Foundation v. Bonta); more will as it adds
  recent cases.
- **Reading the index.** `refs.json` is fetched once per build for both the
  Constitution's refs and the cases; each part is checked for shape and a minimum
  count on its own, and the site builds without that part's links if it fails.

## 126. Every data section says how current it is

People couldn't tell how recent a page's data was: `/status/` listed every source, but
nobody browsing a bill list or a council page would look there, and most pages are
rebuilt once a day while parts of them refresh in the browser.

- **When a source last updated.** Each data section has a line under its heading
  (`DataFreshness`): "Updated from Congress.gov 12 minutes ago." It is the time its
  update job last finished without an error, from `public.data_status` (the same rows
  as `/status/`); for a section fed by several jobs, the oldest. City pages already had
  a line naming each source and how often it is checked (`SourceNote`), so there the
  time is added to that line ("Last updated 5 minutes ago.") instead of a second one.
  The sections' jobs are listed once in `site/src/lib/freshness.ts`; a database test
  checks each is in `private.job_schedule`.
- **When it is behind.** When the health check flags one of a section's jobs (failed,
  overdue, stopped), the line says "Updates from CourtListener are delayed; last
  updated on Oct 19." in the warning colour, with a link to `/status/`.
- **When whole records are missing.** Only missing records are reported, not details
  still being added to records we already hold (committee referrals, clause
  references): those are filled in quietly, as the owner asked. Where a source
  publishes a total, `public.data_coverage()` compares it with what we hold: state bills
  from Open States' session counts (§88, whose "X of Y on file" line this replaces) and
  federal bills from Congress.gov's count, which `sync-federal` reads once a day (one
  request) into `public.source_totals` (migration 075). Below 98% of a total counted in
  the last week, the section says "Still loading: 1,200 of 4,100 bills in the 2026
  session so far.", and `/status/` lists it under "Still loading". Above 98% the gap is
  the day's new records (19,696 of 19,716 bills when this was written), not a load.
- **Build time and live.** The line is written at build time with the date and time
  (a page may be read a day after it was built), then a small script updates every note
  on the page with "minutes ago" from one call to each function, kept for five minutes
  in the tab so browsing doesn't repeat them. The footer says when the page was built.
- **Where.** The national list pages (bills, votes, members, committees, budget,
  executive actions, the Supreme Court), a state's bills, legislators, budget, courts
  and governor's orders, and a city's council, 311, zoning and budget sections.
  Individual bills, votes and cases keep their own dates (latest action, decided) and
  get no line, to keep the many prebuilt detail pages small.

## 127. Passkeys beside the email link

The owner asked for passkeys. They are added to the email link, not instead of it:
Supabase registers a passkey for an account that is already signed in
(`registerPasskey()` needs a session), so a first sign-in needs the email link, and the
email link is how someone gets back in after losing the device a passkey was on.
Passkey-only accounts (an anonymous sign-in, then a passkey) would lose their follows
and discussions with the device, and need a CAPTCHA against abuse.

- **Signing in.** The sign-in form keeps "Email me a sign-in link" and adds "Sign in
  with a passkey". Where the browser supports it, the email field also offers the
  site's passkeys in its autofill (WebAuthn Conditional UI, `autocomplete="email
  webauthn"`); its challenge expires after five minutes while the autofill waits, so
  it asks for a new one. Closing the prompt says nothing, and so does an autofill that
  fails before anyone picks a passkey (offline, blocked); a passkey the server refuses
  gets a message pointing to the email link.
- **The account page** has a Passkeys card: add one ("Add a passkey" after the first
  email sign-in), each listed with the kind of device it was made on ("iPhone", read
  from the user agent and stored as its name), when it was added and last used, and
  a way to remove it. Deleting the account deletes its passkeys
  (`auth.webauthn_credentials` cascades from `auth.users`).
- **Switched on in the dashboard.** Supabase Auth does the WebAuthn ceremonies; the
  project enables passkeys and names the relying party (`commonhall.org`) in the
  dashboard (docs/deployment.md, sign-in step 5), and `supabase/config.toml` does the
  same locally (`localhost`; passkeys need a domain, not 127.0.0.1). Until they are
  on, the site shows no passkey controls: it reads `passkeys_enabled` from Auth's
  public settings once per page.
- **Privacy.** We store a passkey's public key, its device name and its dates; the
  private key and any fingerprint or face stay on the device (the privacy page says
  so). No new service: passkeys are part of Supabase Auth.
- **Tested** end to end against local Supabase in Chromium with a virtual
  authenticator: add a passkey after an email sign-in, sign in with it from the button
  and from the autofill, remove it, and no controls when passkeys are off.

## 128. Cambridge special meetings: a second PrimeGov layout

The health check failed on October 29, 2026: `sync-cambridge` stopped with "no AGENDA ●
or FINAL ACTIONS ● heading" on the final actions of the October 28 special meeting. The
shape check did its job; the page was a layout the parser didn't know. Special meetings
put the date on the line under "FINAL ACTIONS" (no "●"), and list their items without
numbers or sections under "AGENDA ITEMS": the item's text (after a note such as "Charter
Right"), its citation, then the result and roll call, and sometimes "FINALIZED IN
COUNCIL …". The order of business above lists the same citations and is skipped.
`parseCambridgeActions` now reads both layouts (fixtures of the special meeting's agenda
and final actions, image data and scripts removed). It also found that special-meeting
agendas, which do have the "●" heading, had been read as having no items; they now have
them. The roll call stops at the first line that isn't a councillor's name, and an
arrival time ("– 5:40 PM") is dropped from the name. Final actions that still don't read
keep failing the job.

## 129. Runner images pinned; the status call kept under anon's time limit

Two failures on November 2, 2026:

- **Load governor orders** failed before it ran: GitHub moved `ubuntu-latest` to Ubuntu
  26.04, and the pinned Playwright (1.56.1) can't install Chromium there. CI and the
  ballot-question loader use Playwright too and would have failed on their next run.
  Every workflow now runs on `ubuntu-24.04` (the project pins its tools, and the runner
  image is one of them). Moving to a newer image is a deliberate change: update
  Playwright and the image together and let CI prove it.
- **`public.data_status()` timed out now and then** ("canceling statement due to
  statement timeout"). It finds each source's newest record; for state bills that was
  `max(updated_at)` over all 74,000 rows, which from a cold cache took over 3 seconds,
  anon's limit. Since §126 visitors' browsers call it for the freshness notes, so a
  failure meant notes without times and an empty `/status/`. Migration 076 indexes
  `state_bills.updated_at`, so that maximum comes from the index alone.

## 130. Sync health every 6 hours

The heartbeat check reported "down" on November 2, 2026 while every job was healthy.
Sync health was scheduled once a day at 13:13 UTC, but GitHub starts scheduled
workflows late when it is busy: the four runs before ran between 17:40 and 18:56 UTC,
and that day's had not started by 21:30. A once-a-day ping that drifts by most of a
day looks like an outage to a dead-man's switch. The check now runs four times a day
(01:13, 07:13, 13:13 and 19:13 UTC), so one late or dropped run leaves others to
ping, and docs/deployment.md gives the heartbeat check's settings: period 6 hours,
grace 12 hours. The cost is a minute of Actions time per run, and while something is
broken, up to four failure emails a day instead of one.

The same day showed a gap: Load governor orders failed while installing Chromium,
before its script ran, so nothing was written to `sync_state` and the health check
couldn't see it (it would only have called the loader overdue about two weeks later).
Each loader workflow now notes when it started and ends with a step that runs only on
failure: it writes an error to the job's `sync_state` row with `psql` (part of the
runner image, so it works when `npm ci` was what failed), unless the loader already
recorded its own error during this run, which is kept.

## 131. Worcester's 2025 agendas, and a too-short check that only looks at new ones

Load Worcester agendas failed on November 4, 2026: "Every agenda read (5) parsed as too
short". The loader reads again every council agenda it has never loaded, and five had
always come out short; until then each run also read a recent agenda that parsed, so
the check (fail when every agenda read is short, which is what a layout change looks
like) never fired. With no new agenda that week (Election Day), only the five were read.

- **Three were real gaps.** March 11, July 15 and August 19, 2025 were published from a
  Word document, a second PrimeGov layout the parser didn't know: section headings are
  tables marked `data-sectionid`, items tables marked `data-itemid`, and an item's number
  is either the start of its text or a cell of its own, sometimes followed by what the
  council is asked to do with a run of items ("5a – 5c Adopt"). `parseAgendaHtml` falls
  back to that layout when the usual one finds nothing (76, 201 and 200 items; recorded
  fixtures of March and the start of July).
- **Two are really short:** June 24, 2025 and June 30, 2026 are one-item meetings (the
  City Manager's evaluation). They are still read again each run and warned about.
- **The check** now fails only when every *recent* agenda read (within the 14 days an
  agenda can still be revised) is too short: a changed layout shows on new agendas,
  while old short ones would otherwise be all there is to read in a quiet week.

## 132. The current session for every state, and a size alarm that names its tables

The database reached 450 MB in December 2026, above the 400 MB alarm and close to the
free tier's 500 MB. The national state-bill load is what grew: 112,700 bills, up from
74,400 in October. That load is almost finished (Open States lists about 121,800 bills
for the sessions we follow), so pausing it would save little. Two things were wrong
instead:

- **Four states were on the wrong session.** `currentSession` kept only sessions
  classified "primary", but Open States classifies Texas's as "regular" (only the 2021
  one is "primary"), so Texas was held on its 87th Legislature: 10,000 bills from 2021.
  It also counted a session with no end date as running for ever: Missouri's 2018
  session has none, so Missouri was held on 2018 (2,342 bills). Alaska and Tennessee were
  held on undated sessions with no bills. A regular session is now "primary", "regular"
  or unclassified; an open-ended session is current only while it is the latest to have
  started; an undated one is never current. Checked against every state's session list
  on December 17, 2026: only these four change. When they move to their current session
  the sync drops the old session's bills as it always has, keeping any that someone
  follows or discusses (rule 5): about 12,000 rows. No extra Open States requests beyond
  the normal first load of the new sessions, which are only starting.
- **The size alarm only gave the total**, so nobody could see what was taking the space
  without database access. It now keeps the ten largest tables (with their indexes) in
  its status row and names the five largest in its error message, which the sync health
  check prints.

The longer-term fix for size is moving bulky, read-mostly public data (state bills and
roll-call positions) to Cloudflare D1, which the Workers Paid plan includes with 5 GB of
storage; that is the next decision.

## 133. State legislature data in Cloudflare D1, behind a read-only Worker

The Supabase database is limited to 500 MB on the free tier and was at 450 MB in
December 2026 (§132). The national state-bill load (about 120,000 bills, with
Massachusetts and Connecticut histories and roll calls) is the bulk that grows, and
reading it also caused the nightly build's statement timeouts. The maintainer took
Cloudflare's Workers Paid plan ($5 a month), which includes D1 with 5 GB of storage,
so the state legislature tables move there.

- **What moves:** `state_bills`, `state_bill_sponsors`, `state_bill_actions`,
  `state_votes` and `state_vote_positions`. Everything people write (accounts,
  follows, discussions, feed events) and every other source stays in Supabase. No
  foreign key ties user data to these tables: follows and discussions refer to a
  state bill by its Open States id, so nothing can be orphaned by the move.
- **Why D1 and not KV or R2:** the site queries these tables (a state's bills by
  latest action with paging and a count, substring search, a legislator's sponsored
  bills and votes, party unity). KV and R2 store whole values by name and would need
  every list prebuilt and rewritten on each change.
- **The Worker** (`workers/data`, at `data.commonhall.org`) serves public, read-only
  JSON that matches what the PostgREST queries returned, cached at the edge for five
  minutes and rate-limited to 120 uncached reads a minute per client IP (rule 7).
  Writes come only from the state sync, through `/v1/ingest/...` with a bearer token
  (`STATE_DATA_TOKEN`), which lives in GitHub, Supabase and Worker secrets, never in
  the site (rule 2). D1 has no row-level security: the Worker is the boundary, and it
  has no write path without the token.
- **Writes stay idempotent (rule 4).** The Worker writes a bill only when a column
  changed and replaces its children only when they differ, as `upsertIfChanged` did,
  and ignores a bill older than the one it holds (Open States' `updated_at` only moves
  forward), so the one-time copy and the hourly sync can run together. A failed write
  fails the sync run before its cursor moves, and the next run writes the page again;
  the failure reaches the health check through the `state` job (rule 6).
- **Worked out at write time** because SQLite has no regular expressions: `filler`
  (STATE_BILL_FILLER) and `notable` (the prebuilt-page rule of
  `state_bills_prerender`). Each roll-call position carries the legislator's party
  when it was stored, so party unity needs no join to Supabase. Search uses an FTS5
  trigram index in place of `pg_trgm`.
- **Old sessions** were to be dropped in D1 exactly as in Postgres. Reversed in §146: D1
  keeps them.
- **In phases.** (1) The Worker is deployed, the sync writes to both databases, and
  the "Copy state data to D1" workflow copies what Postgres holds. (2) The site and
  its build read from the Worker. (3) The Postgres tables are dropped, and the
  freshness and coverage checks read counts the sync records. Each phase ships on its
  own, so the site keeps working throughout.

## 134. The change of Congress: both are followed for two months

An audit in December 2026 found that on January 3, 2027 every federal job would have
dropped the 119th Congress at once, the site would have switched to an all but empty
120th, and the monthly trim would have run two days later.

- **Syncs follow both.** `congressesToSync` gives the current Congress and, until March
  1, the one that just ended: bills passed in its last days are signed and numbered as
  laws in January. The bill sync moves its cursor to `previous`, unfinished window
  included, starts the new Congress from the same moment, and gives the old one the first
  quarter of each run's time and requests, so the thousands of bills introduced in
  January can't crowd out the last signatures. Hearings and nominations follow both too;
  votes follow the old Congress's second session for two weeks (`votePeriods`).
- **The site waits.** `shownCongress` keeps the previous Congress on the site until the
  new one has 500 bills and 10 roll calls, or until March 1.
- **senate.gov serves the old session's vote list under the new address.** The sync took
  it as the new one, asked for votes that don't exist and failed before reaching the
  House. The list's own Congress and session are now checked. No list is normal for a
  session's first 45 days; after that, and for any other error, the job fails, but only
  after the House has run.
- **New senators.** A vote with a senator not yet in `members` was stored without that
  position for good. It is now read again once a day for up to a month.
- **Near-empty files.** Members (under 80% of the stored count), committee seats (under
  half) and campaign figures (a new election cycle with nothing filed) keep what is
  stored. The first two report an error until the source fills up.
- **The trim** (§94, migration 078) starts two months after a Congress ends and spares
  bills anyone follows, discusses or asked to discuss, and bills that were reported, put
  on a calendar or voted on (rule 5).

## 135. Tighter limits on searches, lookups and the data Worker's cache

- **Search** reads at most 200 characters and 12 words, and compares spellings only for
  queries of up to six words (migration 079). A 300-word query had taken 11.7 seconds on
  17,000 bills.
- **IPv6 callers are counted by /64 network**, the smallest block a home is given: one
  device can use any address in it, so counting single addresses limited nothing.
- **Client hashes are keyed** with a random secret made in the database. The plain daily
  hash (§106) could be undone for IPv4 by trying every address.
- **`archive_cache` keeps 20 MB**, newest first. Visitors could fill the database by
  asking for old bills.
- **The data Worker caches by the parameters a read uses**, in a fixed order, so made-up
  ones can't send every request to D1.

## 136. Stay on Supabase for accounts, finish moving bulk public data to D1

The question was whether to leave Supabase now that the maintainer pays for Cloudflare's
Workers plan. No: Supabase holds what D1 has no equal for (sign-in, row-level security
on follows and discussions, `pg_cron`, the Edge Functions), and that data is small. What
fills the 500 MB is public, read-only data that could be loaded again, so §133's plan
stands and can go on to other bulky tables if the size alarm returns.

- **Room on the plan.** It includes 5 GB of D1 storage, 25 billion rows read and 50
  million written a month, shared by every app on the account. CommonHall needs a small
  part of each. D1 bills use past those amounts and doesn't stop. One database holds at
  most 10 GB.
- **Phase 1 had never happened.** The December 17 "Deploy data Worker" run was green
  because it skipped every step: the Cloudflare secrets were not in GitHub. The Worker
  didn't exist and the database had no tables. The workflow now fails without its
  secrets, except on a fork.

## 137. The look: seats in a hall

The site had grown five visual layers on top of each other and looked like many others:
tinted cards everywhere, gradients, pills, capital-letter labels above each heading,
Inter. The new look has one idea, taken from the logo: a vote is a hall of seats.

- **Seats.** A solid seat is yea, an open one nay, a small one absent. This is the same on
  the home page, in vote lists, on vote pages and in a bill's progress. It needs no colour,
  so it reads the same to colour-blind visitors and in print, and yea never looks like
  "good".
- **Amber means here or you**: your representatives' seats, the page you are on, where a bill
  stands, unread counts. It is not used for decoration.
- **Rules, not cards.** Thin lines separate things. A tinted panel is for a notice or
  something to act on. Corners are 3px; there are no gradient fills, glows or lift on hover.
- **Type.** Besley for headings and large figures, Public Sans for the rest. Both are
  self-hosted under the SIL Open Font License, so nothing is requested from a third party.
- **Party colours are only for party.** Other charts use green, then plum, then ochre, then
  blue (`--data-1` to `--data-4`), checked for contrast and colour-blind separation in both
  themes.
- **One layer of CSS.** `global.css` holds the tokens and shared pieces once; the older
  layers and their unused tokens are gone.

## 138. Dates are Eastern

Dates shown to readers are Eastern, and a value stored without a time is shown as written.
An evening vote had shown the next day's date to some and in the static pages. Discussions
open at the start and close at the end of an Eastern calendar day; migration 085 repairs
the ones already saved. `easternInstant` in `packages/sync` turns an Eastern time into an
instant with that day's offset; feed events had used the winter offset all year.

## 139. City syncs fail in parts, and items keep their identity

- **Parts.** Each part of a city's sync (council, agendas, budget and so on) runs on its
  own. One that fails is reported and the job ends as failed, but the others still load.
- **Agenda items.** Worcester's and Middletown's were numbered by their place on the agenda,
  so a revised agenda moved follows and discussions to another item. Items are matched to
  the stored ones by citation, then by type and wording. One taken off the agenda is kept
  and marked "Off the agenda" if anyone follows, discusses or asked to discuss it. An agenda
  that comes back with under half of its items drops nothing.
- **Capital projects** that leave a city's plan are kept, with `left_plan_on`, if they have
  a discussion or a request for one.
- **January.** Cambridge and Worcester also read last year's archive in January and February.
- **State sessions** count from their start date (amends §132), so a state keeps its bills
  until the next session begins. A state that has already moved ahead stays there.
- **Legislators.** The weekly people load decides who a legislator is. A missing party or
  district never blanks a stored one.
- **Open States.** Of the 450 requests a day, 75 are kept for address lookups, at most 30 an
  hour, and the bill sync has 375 (amends §23).

## 140. The build's bill lists come from indexes of their own

The deploy of December 22, 2026 failed as the nightly builds of December 18 and 19 had: a
query ran past the 3 seconds the public role is given. `state_bills_prerender` tested the
latest action of all 74,000 state bills, and `bills_prerender` every federal bill's
actions, which is slow whenever the tables are not in memory. Migration 086 keeps the
qualifying bills in three small partial indexes and looks up discussed and followed ones
by id. On test data of that size the lists take 2 and 7 milliseconds instead of 78 and 587,
with the same rows. A view's condition and its index's must match; a test checks that the
indexes are used. Failed reads now name their table in the build log.

## 141. Passed by both chambers means the same text

A bill counted as "Passed Congress" once each chamber had passed it. H.R. 6504 showed why
that is wrong: the Senate passed it with its text replaced, and the House voted that version
down. Eleven bills were wrong on December 31, 2026. A bill the second chamber changed is now
`resolving_differences`, shown as "Passed in two versions", until one chamber takes the
other's changes as they are or both agree to a conference report. The tracker then has one
more step, "Both agree on one text", which says if a chamber's latest vote was no. The
House's passage line doesn't always say it amended a bill, so the Senate's later "message
from the House" lines count too. Migration 087 corrects the stored bills from their stored
actions, with no upstream requests.

## 142. A bill's path is drawn across the House, the Senate and the President

Adds to §141. A single line can't show a bill going back to a chamber it has already left,
which is where §141's mistake came from. Bills that have passed a chamber now get a lane for
each of the three and one line that crosses between them. The others, most bills, keep the
plain line: they have no path to show.

- **Only steps that moved the bill** (`billJourney` in `packages/congress-client`): each
  vote to pass, reject or change it, committee reports, vetoes and the law number. Across the
  1,214 bills of the 119th Congress that had passed a chamber, most have four or five and
  none more than nine, where a law can have 60 actions. The full list stays below in the timeline.
- **What comes next is dashed** and stops at the President; the path isn't a forecast.
- **On a phone it runs down the page**, the House on the left and the Senate on the right.
- It is drawn with CSS borders at build time, so it works without JavaScript. Browsers
  recompute it only when the bill has moved since the build, from the actions the timeline
  already reads. Screen readers get an ordered list that names the chamber at each step.

## 143. Everything moves to Cloudflare, and accounts are passkeys only

Amends §127 (email link beside passkeys) and extends §133 (state data in D1). The site has
one user, so nothing has to be carried across, and one platform removes the joins between
two. Order: state data, the other public data, then accounts; Supabase and its email go
last. Each switch on the live site is approved by the owner first.

- **Passkeys only.** §127 kept email because Supabase needs a signed-in session to add a
  passkey, and for recovery. A Worker of our own needs neither: signing up is making a
  passkey, and a recovery code replaces the email. The price is that someone who loses both
  loses the account.
- **Accounts have their own Worker and database** and hold as little as possible: see
  [accounts-security.md](accounts-security.md). Saved districts stay on the device, and the
  Pol.is id is worked out from the account number with a secret instead of being stored.
- **`@simplewebauthn/server`** checks passkeys, pinned to one version. Checking signatures
  is not code to write ourselves.
- **Maintainers are a flag set by SQL.** No route grants it, and using the recovery code
  takes it away. The accounts Worker checks the flag and a recent passkey, then calls the
  data Worker through a private service binding.
- **Passkeys belong to `commonhall.org`**, because the pages that ask for them are there. The
  price is that no pages may be hosted on its subdomains.

## 144. Maintainers can delete a discussion, and long pages are easier to scan

- **Delete is for tests and mistakes; Close is for real discussions.** The admin page says
  how many people follow a discussion before deleting it. A database trigger removes the
  follows and the feed entry that pointed at it, so nothing is orphaned whichever way the
  row goes. Requests stay, because they belong to the bill or matter, not the discussion.
  Votes and statements live in Pol.is and are deleted there.
- **A prerendered discussion asks for its live status before loading Pol.is.** Closing one
  used to take effect only at the next nightly build. If the check fails, the page uses the
  status it was built with.
- **The home page, lists and item pages ask too.** The home page used to advertise a closed
  discussion as open until the next build. The built version still shows first, and stays if
  the database can't be reached. An open discussion past its last day counts as closed.
- **Discussions sit right under the home page's opening section**, not after the bills,
  where a phone needed almost three screens of scrolling. With none open it is one short row.
- **The admin page starts from what exists** (open, drafts, closed), with the form on
  demand. What a discussion is about is a pasted link instead of a type and an id, a new
  one is always a draft, and opening one asks first because it notifies followers.
- **Wide screens: a heavy line and more room above each section.** Bills and council
  matters put section headings in the margin. Cards were not used, for the reasons in the
  seats design. Phones keep the tighter layout.
- **The committee list is one table per chamber, from A to Z**, with a filter and folded
  subcommittees. Hearings link to the committee and subcommittee holding them.
- **The section row on long pages stays under the header** and marks the section being
  read. Links scroll there smoothly, and jump for people who ask for reduced motion.

## 145. Maintainers can clear the requests for an item

Requests under **People asked about** could only be answered with a discussion, so tests and
items that won't get one stayed forever. **Remove** deletes an item's requests, signed in and
signed out, up to the newest one the maintainer saw. They are deleted instead of hidden, so
there is no second list to keep, and the item returns by itself if someone asks again.

## 146. D1 keeps past state sessions

Dropping a state's old session when its next one starts (§22) was a rule for Supabase's
500 MB. This reverses it for D1, where there is room: 113,076 bills, with the
Massachusetts and Connecticut detail, take 175 MB.

- **The sync no longer asks D1 to drop anything.** Postgres still drops an old session,
  sparing what people follow, discuss or asked to discuss (rule 5), until its tables go in
  phase 3 of §133. This landed before the January 2027 sessions, when New York alone would
  have lost about 22,000 bills. Sessions dropped before the copy to D1 are not reloaded.
- **Size.** A two-year cycle at today's level of detail is about 175 MB, and the plan's 5 GB
  is shared with other apps. CommonHall's own ceiling is 2 GB; the health check
  fails above 1.5 GB (§147).
- **Before the site reads from D1 (phase 2)**, the Worker's reads have to say which session
  they mean, because bill numbers repeat between sessions. Done in §147.

## 147. The site reads state bills from Cloudflare, one session at a time

Phase 2 of §133. State bills, sponsors, histories, roll calls and legislators' records come
from the data Worker at build time and in the browser (`site/src/lib/state-data.ts`).
Legislators, committees, sessions, budgets and courts stay in Supabase, and `sync-state` still
writes both databases until phase 3 drops the Postgres tables.

- **A list is always one session's.** Lists and searches must name one. A page opens on the
  newest session with a bill on file, so on a new session's first day it stays on the last one
  until bills arrive, and the Bills tab offers the others. A bill address without a session
  opens the most recent bill with that number.
- **Prebuilt pages are the newest session's.** Older sessions' bills open through the shared
  fallback at the same address, so the site doesn't grow with each session (§102). Bills with a
  published discussion or two followers keep their page whatever their session.
- **A legislator's page covers every session held**, party-line record included.
- **Two indexes led with the state and now lead with state and session** (D1 migration 0003).
  A bill number is matched however it is typed ("H1234"), as the Postgres search did.
- **An outage has two alarms.** A build fails, and the last site stays up, when the Worker is
  down or empty. The health check asks it every six hours, and also fails when the database
  passes 1.5 GB.
- **A fork needs its own Worker** (`PUBLIC_STATE_DATA_URL`), or it shows no state bills.
- **Going back** is a revert of the site while Postgres still has its copy. After phase 3 it
  isn't.
- **Prebuilt state bill pages show their history again.** Their co-sponsors, summary, history
  and roll calls were islands that start empty and waited to scroll into view (`client:visible`),
  which an empty one never does. They now load when the page is idle.
- Checked on December 31, 2026: the first page of eight states and the whole list of prebuilt
  bills (4,675) were the same from both databases.

## 148. Congress's bills and roll calls in Cloudflare D1

The next step of moving off Supabase after the state legislatures (§133). Bills with their
actions, co-sponsors, subjects and committees, roll calls with every position, and the
members those name are copied to the data Worker's D1 database, and the site and its build
read them there (`site/src/lib/congress-data.ts`). Members' own pages, committee rosters,
hearings, nominations and everything people write stay in Supabase for now.

- **Triggers note what changed, and one job sends it.** Several jobs write these tables, so
  asking each to write twice would miss one sooner or later. A trigger on each table queues
  the changed item in `private.congress_queue`, in the change's own transaction, and
  `sync-congress-data` sends whole items every 10 minutes. An item changed while it was being
  sent stays queued; a crash sends it again; the Worker writes only what differs (rule 4).
  The migration queues everything once, which is the first copy. No upstream requests.
- **Failures reach the health check (rule 6).** The job fails when a change has waited over a
  day, when the Worker refuses one, and when its daily comparison finds a different number of
  bills, roll calls or positions. `select private.queue_all_congress()` sends everything again.
- **D1 keeps every Congress whole.** The monthly trim (§77) still thins past Congresses in
  Supabase, but not an item waiting to be sent, and a thinned item never replaces the full one.
  A past bill's history and a past roll call's positions therefore stay on the site.
- **A bill is one row.** Its actions, co-sponsors, subjects and committees are JSON in the
  row, because its page always shows them together and nothing else reads them one by one.
  Positions have their own table, for a member's votes.
- **Search** uses an FTS5 index with word stems, and three-letter pieces for misspellings, as
  `search_bills` did with Postgres's full-text search and `pg_trgm`. Filters now apply before
  the limit of 200 matches, so a party or status filter no longer looks at only the best 200.
- **Size.** 122 MB for the 119th Congress (21,060 bills, 1,744 roll calls, 421,950 positions),
  so about 300 MB with the states, under the 1.5 GB alarm (§146). About 1.7 million rows,
  indexes included, are written once.
- **Postgres stays the working store.** The sync jobs compare against it and the feed, stats
  and search functions there still read it. Its copy can go once those jobs move too, and
  until then going back is a revert of the site.
- **An outage has the same two alarms as §147:** the build fails when the Worker is down or
  holds no bills, and the last site stays up.
- **Released in two steps** on December 31, 2026: the tables and the job first, then the site,
  once every bill in D1 had been compared with Supabase and matched.
- Checked on December 31, 2026 against a full copy: the same 2,948 prebuilt bills, the same
  vote, party-line and co-sponsor figures for every member, and the same text on 59 pages.

## 149. The rest of the public data in Cloudflare D1

After the state legislatures (§133) and Congress's bills (§148), the other public tables:
committees and hearings, campaign finance, nominations, executive orders, courts, state
legislators, committees, sessions and budgets, and everything about the cities. 43 tables,
140,000 rows. The site and its build read all of it from the data Worker, so Supabase answers
only for what people write: accounts, follows, the feed, discussions and requests, plus the
status page's `data_status` and `data_coverage`.

- **One mechanism for every table.** A copy, an ingest and an address for each of 43 small
  tables would be the same code 43 times. `workers/data/src/tables.ts` lists each table's
  columns, key and group; the ingest and the reads work from that list. A test compares it
  with the D1 migration and with Supabase, so a column added on one side only fails CI.
- **Rows travel in groups** that share a value (a committee's members, a meeting's agenda),
  queued by trigger as in §148 and replaced whole, so a deleted row disappears in D1 too. An
  update that touches only a bookkeeping time queues nothing. `sync-public-data` sends the
  queue every 10 minutes, compares the counts once a day, and fails if they differ or a change
  has waited over a day (rule 6). `select private.queue_all_public_data()` sends everything
  again. The first copy queues one table at a time, so the queue stays under about 3 MB in a
  Postgres database that is nearly full.
- **Reads keep PostgREST's filters** (`/v1/t/<table>?state=eq.MA&order=name.asc`), so the pages
  changed little. Only listed tables and columns can be named, every value is bound, an
  unknown filter is refused rather than ignored, and a request returns at most 5,000 rows. The
  usual cache and limit of 120 uncached reads a minute per address apply (rule 7).
- **Council matters have their own address**, which answers the list, its total and the menus'
  counts in one request instead of two, with a word search like the bills'.
- **A build reads each table once** and sorts it out by city itself: about 75 requests, 26 MB.
- **D1 has no geometry.** Council district outlines are copied as the simplified GeoJSON the
  maps already used; the address lookup still uses PostGIS.
- **Size.** 53 MB, so about 350 MB in all, under the 1.5 GB alarm (§146).
- **Adding a table** is a D1 migration, a line in `tables.ts`, and
  `select private.copy_public_table('name', 'group_column')` in a Postgres migration. Deploy
  the Worker first.
- **Released in two steps,** as §148: the tables and the job, then the site once D1 matches.
- **The comparison earned its place on the first copy:** five tables grouped by a two-letter
  state arrived empty, because a missing column length cut 'MA' to 'M'. Fixed in migration 092.
- Checked on December 31, 2026 against a full copy: every row and column of the 43 tables and
  the members the same; the same 11,703 pages, differing only in the order of items that tie;
  the same matches for ten council searches but one (a word stem).

## 150. Accounts, follows, the feed and discussions leave Supabase

The last thing visitors used Supabase for, and the switch §143 planned: the site signs people in
through the accounts Worker, and discussions live with the data Worker. Supabase keeps the sync
jobs, `data_status`, `data_coverage` and the two functions pages call (address lookups and
loading an old bill). Reverses §127 (emailed links), and the parts of §16, §17 and §145 about
where requests are stored.

- **Nothing was carried over.** The site had one user, who agreed to start again.
- **The feed is a question with the answer thrown away.** The page sends the follows to the data
  Worker, without the account, and gets a page of entries. The alternative, the accounts Worker
  reading the public data, would have joined the two databases it is the point to keep apart.
  Votes and discussions come from their own tables, other changes from `feed_events`, which
  `sync-public-data` copies. On the full data, 500 follows take about 10 ms.
- **What is new is remembered by the browser**, as the entries shown last time, not by a time
  kept on the server. An entry that reaches us late still shows as new. The price is that a
  second device has its own idea of what is new.
- **Districts stay on the device.** Saving them to an account is gone. Residency is checked in
  the browser, as before, against the remembered place.
- **Asking for a discussion is the same signed in or out:** a random number for each item, kept
  by the browser, for 180 days. One number per browser, as before, would have tied together
  everything a browser asked about.
- **The syncs still can't delete what people follow** (CLAUDE.md rule 5). `sync-public-data`
  first asks the data Worker what is followed, discussed or asked about, and keeps the answer in
  `private.kept_targets`, which the jobs that delete check. If the question fails, the old list
  stays, the data still goes, and the job reports the failure. Following an item hands it over at
  once; stopping, within the hour. Only items the public data has are listed, so made-up ids can't
  fill either database.
- **Follows no longer give an item a prebuilt page**, only discussions do. Anyone can make
  accounts, so follows could grow the site; followed items open through the shared page.
- **The browser can't see its own session**, so it keeps a note that there is one. Without the
  note, pages ask the accounts Worker nothing. With a wrong one, one request corrects it.
- **A recovery code is replaced only once its owner says the new one is saved.** Replacing it when
  it was made would have left anyone whose connection dropped with a dead code on paper, and no
  other way in.
- **Both Workers deploy from one workflow**, the data Worker first, because the accounts Worker
  calls it. `POLIS_KEY` is uploaded with the code.
- **The health check asks each Worker's `/health`**, which fails when its hourly clean-up stopped
  or, for accounts, when nobody can join.
- supabase-js is gone from the site, and with it the only place a script could read a session.

## 151. State bills: every state, and gaps that close themselves

On January 1, 2027 Washington, West Virginia, Wisconsin and Wyoming had legislators but no
bills, and six states held 3% to 30% fewer bills than Open States counts.

- **The list of states has more than one page.** Open States lists the territories with the
  states, 52 to a page, so the last four in the alphabet were on page two, which nothing read.
  The sync now reads every page (one more request a day). A state with no session fails the
  job, after the other states' bills, so the health check says so; the list is then asked for
  again every three hours.
- **A catch-up cut short goes on the next hour.** Every page marked the state as checked, so
  the rest waited most of a day.
- **A session with a gap is read again.** When a loaded state holds at least 20 and 1% fewer
  bills than Open States last counted, its session is read once more, newest first, until the
  count is met. At most once in 30 days per state, since Open States can count bills it doesn't
  list. These bills make no "new bill" entries in the feed. Why the gaps in Missouri, Montana
  and South Carolina arose is not known; this closes them whatever the cause.
- **Cost.** One time: about 450 requests for the four states' sessions and at most 2,900 for
  the gaps (New York, Illinois and New Jersey hold most), from the same daily budget (450, less
  the share for address lookups). Sync used well under half of it. Postgres gains at most about
  15,000 bills, 16 MB, less what ends with the sessions that turn over in January.

## 152. A 311 system that stops doesn't hold back the report

Boston's 311 report covers the last 30 days both of the city's systems have published (§63;
the legacy one ran a day behind). The legacy system took its last request on November 10, 2026,
so the report stayed there, while the new system went on with about 500 requests a day. A
system more than seven days behind the newest now counts as retired: its past counts stay in
the comparison with the 30 days before, but the window no longer waits for it.

## 153. Open States: seven seconds between requests

Each hourly run stopped after ten requests: Open States answers about ten a minute and refuses
the next (HTTP 429), and the sync, 1.1 seconds apart, took that for the day's budget being
spent and ended as a clean run. So it used about 240 of the 375 requests a day it may make, and
a state's first load or catch-up moved a page or two a day.

Requests are now seven seconds apart (at most nine a minute, one left for an address lookup),
so a two-minute run makes about 17 and the daily budget is the limit again. A refusal before
the budget is spent now fails the run, so the health check shows it.

## 154. Legistar: our name without a link

Legistar was offline from December 6 to 8, 2026 after a security incident. Since then its
firewall has refused every request whose user agent holds a link or a word like "github", as
ours did (`commonhall (+https://github.com/…)`), so Boston's and Somerville's councils stopped
there. Requests to Legistar now carry just our name, `commonhall`, which it answers. It is
still our name: if Legistar refuses that one day, ask Granicus or the city for access rather
than pass for a browser.

## 155. Sync health: an issue for each problem

The check failed on every run from mid-November on, over problems already known (the database's
size, the Supreme Court Database's firewall). So when Boston's council joined them in December
nothing looked different, and the warning that Boston's 311 had nothing new, a bug of ours
(§152), went unread for seven weeks.

Each problem now gets its own GitHub issue when the check first sees it, warnings included, and
the issue is closed when it is over (`scripts/report-health.ts`). The run fails only when a
problem is new or the check itself can't run. Known problems stay listed as open issues. The
issues carry no error text, only a link to the run. This replaces "fails on any problem" in
§107 and §92.

## 156. A section shows its newest record, not only the last check

The line under each data section (§126) gave the time its job last finished, as "Updated … ago".
A job can finish cleanly and find nothing: for seven weeks Boston's 311 summaries said "Last
updated" that morning while their newest request was from November 10 (§152).

- **Two facts.** "Checked CourtListener 12 minutes ago. Newest decision: Dec 9, 2026." The second
  is the dataset's newest record in `public.data_status`. When the health check finds it older
  than usual for that source, the line says so in the warning colour and links to `/status/`.
- **Votes** join the watched datasets (migration 095), flagged after 60 days without one.
- **Where.** A city's council items and 311 requests carry the line under their own heading, not
  in the sources note at the bottom of the page.
- **Not there yet:** a state's bills (the newest change is known for all states together, not for
  each), and members, committees and budgets, which have no single newest record.
- The line no longer waits for the record counts, which take a few seconds when nobody has asked
  lately.

## 157. Scheduled jobs on Cloudflare, starting with state bills

The public data and accounts live in Cloudflare D1, but the jobs that fetch it ran in Supabase,
which kept a second copy of everything in a database near its 500 MB limit. The jobs now move
one at a time, state bills first because they are the largest and grow fastest.

- **A Worker of their own** (`workers/sync`), with no address on the internet: only its schedule
  starts it. The upstream keys are there and not on the data Worker, which answers the public.
  It writes the data Worker's database directly. An hourly schedule may use 15 minutes, where a
  Supabase function had two and a half; the state job still takes two, because Open States' daily
  limit is what bounds it (§153).
- **One set of rules.** What to read and when stays in `packages/sync` (`state/sync-state.ts`),
  behind a small interface for where it is stored, so the same tests cover both databases.
- **The same bookkeeping in D1**: `sync_jobs` (cursor, lease, last success and error) and
  `api_usage`, with the "overdue" rules of `private.health_rows()`. Jobs are listed in
  `workers/data/src/jobs.ts`. The data Worker's `/v1/status` reports them without error text; the
  site and the health check put that in place of what Supabase still says about the same names.
- **The handover can't run a job twice or not at all.** The new Worker says each hour that it is
  ready, which needs its key. Supabase's job offers its cursor and today's request count before
  each run. Once that is taken, Supabase's job never reads the source again, even when Cloudflare
  is down. Until then it goes on as before. From then on D1 also ignores Supabase's copies of the
  tables the job writes itself (`state_sessions`, `state_bill_counts`).
- **Feed events** for state bills are made in D1, with ids from 1,000,000,000,000 so they never
  meet a copied one. The dedupe key keeps one that Supabase already sent from appearing twice.
  They are kept 180 days, like the others.
- **Open States' budget**: 375 requests a day, counted in D1. Address lookups stay in Supabase
  with their own 75.
- **Cost**: about 170,000 rows read an hour to count each state's bills, far inside the plan.
  Nothing new is stored but a few rows of bookkeeping.
- **A state's page shows its newest change**, which §156 left out: the job reports it per state.
- **Later**, once it has run there for a while: delete Supabase's job and its state bill tables.
