# Deployment and operations

How the production site is set up and run: GitHub Pages for the website, Supabase
for the working database and scheduled jobs, Cloudflare for the data the site reads and for accounts. Follow the steps in order the first
time; the later sections cover day-to-day checks and troubleshooting. The same
steps work for anyone running their own copy.

Every setting is also listed in one table in [configuration.md](configuration.md).

> **Order matters.** The website stays on the demo until the two
> `PUBLIC_SUPABASE_*` variables exist, so visitors are unaffected while you work
> through steps 1–8. Add those variables **last** (step 9), after data has
> loaded: set them earlier and the next build reads an empty database, so the site
> shows no bills or members until the backfill finishes.

## Contents

1. [Turn on Pages](#1-turn-on-pages)
2. [Create the Supabase project](#2-create-the-supabase-project)
3. [GitHub settings, secrets and variables](#3-github-settings-secrets-and-variables)
4. [Create the database and deploy the functions](#4-create-the-database-and-deploy-the-functions)
5. [Function secrets](#5-function-secrets)
6. [Turn on the schedules](#6-turn-on-the-schedules)
7. [Accounts](#7-accounts)
8. [Load data](#8-load-data)
9. [Switch the site to live data](#9-switch-the-site-to-live-data)
10. [Optional: discussions and maintainers](#10-optional-discussions-and-maintainers)
- [Custom domain or repository rename](#custom-domain-or-repository-rename)
- [Free-tier notes](#free-tier-notes)
- [Troubleshooting](#troubleshooting)
- [Checking a deployment](#checking-a-deployment)

## What you need

Everything but one piece runs on free tiers:

- the GitHub repository (the site is served by GitHub Pages);
- a free [Supabase](https://supabase.com) project (database, scheduled jobs);
- a [Cloudflare](https://cloudflare.com) account for three Workers: the data Worker, which
  keeps all the public data and the discussions in D1 (decisions
  [§133, §148 and §149](decisions.md)), the sync Worker, which reads state bills into it
  ([§157](decisions.md)), and the accounts Worker (step 7). CommonHall uses the
  $5-a-month Workers Paid plan. The free plan's daily D1 limits (100,000 rows written,
  5 million read) are enough for a small fork but not for the first national load;
  the site reads public data only from the Worker, so without one it shows none;
- a free [Congress.gov API key](https://api.congress.gov/sign-up/) and a free
  [Open States API key](https://open.pluralpolicy.com/accounts/profile/);
- optional: a [Pol.is](https://pol.is) account for discussions.

Until Supabase is connected (no `PUBLIC_SUPABASE_URL` variable), the Pages deploy
builds a **demo** from `site/src/data/demo.json`, a snapshot of the sample data:
539 members, 50 real bills, 6 roll-call votes, recent Boston council matters,
Massachusetts legislators and two example discussions. Pages, charts and search
work; accounts, following, the feed and Find my reps are off, and a banner says
so. You can do the steps below in any order and the site keeps working; setting
the Supabase variables switches the next build to the live site.

## 1. Turn on Pages

1. If you are setting up your own copy, fork this repository first.
2. Settings → Pages → Build and deployment → Source: **GitHub Actions**.
3. Actions → "Deploy site" → Run workflow. You now have the demo at
   `https://<user>.github.io/<repo>/`.

## 2. Create the Supabase project

1. In the [Supabase dashboard](https://supabase.com/dashboard), **New project**.
   Pick the region closest to most of your visitors and save the **database
   password** in a password manager; you need it below.
2. When the project is ready, collect four values:

   | Value | Where | Secret? |
   | --- | --- | --- |
   | Project ref | the `<ref>` in `https://supabase.com/dashboard/project/<ref>` | no |
   | Project URL | Project Settings → API (Data API) → URL, `https://<ref>.supabase.co` | no |
   | Publishable (anon) key | Project Settings → API Keys → `anon` / publishable | no: it is shipped to browsers, and row-level security protects the data |
   | Secret (service_role) key | Project Settings → API Keys → `service_role` / secret | **yes**: never put it in the site, a `PUBLIC_` variable or a commit |

3. Create an access token for the deploy workflow at
   [Account → Access Tokens](https://supabase.com/dashboard/account/tokens).
   Use a **scoped token** limited to this one project, with only these
   permissions:

   | Permission | Access | Why |
   | --- | --- | --- |
   | Project Settings | Read | `supabase link` reads the project's details |
   | API Keys | Read | `supabase link` |
   | API Key Secrets | Read | `supabase link` |
   | Edge Functions | Read-write | `supabase functions deploy` |

   Applying migrations (`supabase db push`) connects straight to Postgres through
   the session pooler (`SUPABASE_DB_URL`, step 3), so it needs no token
   permission. GitHub's runners have no IPv6, so the pooler's IPv4 address is
   required.
   The workflow never sets function secrets; if you also want to run
   `supabase secrets set` from your own machine with this token, add **Edge
   Function Secrets: Read-write**. A classic (legacy) token also works, but it can
   act on every project and organization in your account, so avoid it for CI. If
   a step fails with a 403, the error names the missing permission. Store the
   token only as the `SUPABASE_ACCESS_TOKEN` GitHub secret.
4. Copy the **session pooler** connection string from the project's **Connect**
   button → Session pooler. It works over IPv4, which GitHub Actions needs:
   `postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres`.

## 3. GitHub settings, secrets and variables

Every value GitHub needs, in one place. A full reference of every setting
(GitHub, Supabase and local) is in [configuration.md](configuration.md).

**a. Turn on Actions (forks only).** GitHub disables workflows on forks. Open the
**Actions** tab and select "I understand my workflows, go ahead and enable them".
Scheduled workflows (the nightly rebuild) also need enabling there if GitHub
shows a banner.

**b. Workflow permissions.** Settings → Actions → General → Workflow permissions:
choose **Read and write permissions**. The Backfill workflow re-dispatches itself
when it runs out of time, which needs `actions: write`; the workflows ask only for
the permissions they use.

**c. Pages.** Settings → Pages → Build and deployment → Source: **GitHub Actions**
(step 1). For a custom domain, set it here and tick "Enforce HTTPS"; the build
reads the URL and base path from Pages automatically, so nothing else changes.
The `github-pages` environment that GitHub creates allows deploys from the default
branch only; leave it that way.

**d. Secrets** (Settings → Secrets and variables → Actions → **Secrets** tab →
New repository secret). Repository secrets, not environment secrets:

| Secret | Value | Where to find it | Used by |
| --- | --- | --- | --- |
| `SUPABASE_ACCESS_TOKEN` | a Supabase **scoped** access token for this project (permissions in step 2.3) | [Account → Access Tokens](https://supabase.com/dashboard/account/tokens) → Generate new token | Deploy Supabase |
| `SUPABASE_PROJECT_REF` | the project ref, e.g. `abcdefghijklmnopqrst` | the dashboard URL `…/project/<ref>`, or Project Settings → General | Deploy Supabase |
| `SUPABASE_DB_PASSWORD` | the database password | chosen when creating the project; reset under Project Settings → Database | Deploy Supabase |
| `SUPABASE_DB_URL` | the **session pooler** connection string, password filled in (URL-encode any special characters in the password) | Connect (top of the dashboard) → Session pooler | Deploy Supabase (migrations), Backfill, Load council districts, Load Supreme Court Database |
| `CONGRESS_API_KEY` | your Congress.gov key | the email from [api.congress.gov/sign-up](https://api.congress.gov/sign-up/) | Backfill |
| `CLOUDFLARE_API_TOKEN` | a Cloudflare API token with **Workers Scripts: Edit** and **D1: Edit** on your account, and **Workers Routes: Edit** and **DNS: Edit** for the site's zone only (for `data.<domain>` and `accounts.<domain>`) | Cloudflare dashboard → My Profile → API Tokens → Create Token | Deploy Workers |
| `CLOUDFLARE_ACCOUNT_ID` | your Cloudflare account id | Cloudflare dashboard → Workers & Pages → Account details | Deploy Workers |
| `STATE_DATA_TOKEN` | any long random string (`openssl rand -hex 32`); the same value goes in the Supabase function secret of that name (step 5) | you make it | Deploy Workers (sets it on the Worker), Copy state data to D1, Sync health |
| `OPENSTATES_API_KEY` | your Open States key, the same as the Supabase function secret (step 5) | [your Open States profile](https://open.pluralpolicy.com/accounts/profile/) | Deploy Workers (sets it on the sync Worker) |
| `POLIS_KEY` | another long random string (`openssl rand -hex 32`). Keep a copy: with a new one, everybody becomes a new participant in Pol.is | you make it | Deploy Workers (sets it on the accounts Worker) |

**e. Variables** (same page → **Variables** tab → New repository variable). These
are public by design: they are compiled into the site and visible to anyone.
Repository variables, not environment variables (the build job does not run in
an environment). **Add the two `PUBLIC_SUPABASE_*` variables in step 9, not
now**; the others can be set any time:

| Variable | Value | Required? |
| --- | --- | --- |
| `PUBLIC_SUPABASE_URL` | `https://<ref>.supabase.co` | Yes for the live site. Empty = demo build |
| `PUBLIC_SUPABASE_ANON_KEY` | the publishable (anon) key from Project Settings → API Keys | Yes for the live site |
| `PUBLIC_STATE_DATA_URL` | your data Worker's address (`https://data.<domain>`) | For all public data: without it a fork's pages are empty. CommonHall's own repository uses `https://data.commonhall.org` |
| `PUBLIC_ACCOUNTS_URL` | your accounts Worker's address (`https://accounts.<domain>`) | For accounts: without it a fork has no sign-in, follows or feed. CommonHall's own repository uses `https://accounts.commonhall.org` |
| `PUBLIC_SITE_NAME` | the name in the header and page titles | No (default "CommonHall") |
| `PUBLIC_POLIS_SITE_ID` | your Pol.is site id (`polis_…`) | No; turns on discussions (in the demo, the examples are an open preview without sign-in) |
| `PUBLIC_OPEN_PARTICIPATION` | `false` to require sign-in for discussions | No; leave unset for open participation |

**Never put these in GitHub:** the Supabase `service_role`/secret key, the Open
States key and `SYNC_SECRET`. They live only in Supabase function secrets (step 5).
Nothing that starts with `PUBLIC_` may ever hold a secret.

**f. What runs when**

| Workflow | Runs | Needs |
| --- | --- | --- |
| CI | every pull request and push to `main` | nothing (uses the seed in a local Supabase) |
| Deploy site | push to `main`, manually, and from Nightly rebuild | the variables (none = demo) |
| Nightly rebuild | 09:17 UTC daily | same as Deploy site |
| Deploy Supabase | push to `main` touching `supabase/` or `packages/`, and manually | the three `SUPABASE_*` deploy secrets (skips cleanly without them), plus `SUPABASE_DB_URL` for migrations |
| Backfill | manually only | `SUPABASE_DB_URL`, `CONGRESS_API_KEY`, write permission (b) |
| Load council districts | manually (once, and after redistricting) | `SUPABASE_DB_URL` |
| Load Supreme Court Database | monthly (3rd, 07:41 UTC) and manually | `SUPABASE_DB_URL` |
| Load Middletown agendas | 11:37 UTC daily and manually | `SUPABASE_DB_URL` (installs `pdftotext`) |
| Sync health | every 6 hours (01:13, 07:13, 13:13, 19:13 UTC) and manually | `SUPABASE_DB_URL`; optional `STATE_DATA_TOKEN` (why a job on Cloudflare failed), `HEARTBEAT_URL` |
| Deploy Workers | push to `main` touching `workers/` or `packages/`, and manually | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `STATE_DATA_TOKEN`, `POLIS_KEY` and `OPENSTATES_API_KEY` (fails without them; a fork without the first two skips) |
| Copy state data to D1 | manually, once, after the first Worker deploy | `SUPABASE_DB_URL`, `STATE_DATA_TOKEN` |

**Sync health** is how you hear that something broke. It opens a GitHub issue when a
job's last run failed, or a job is overdue, died mid-run or never ran
(`private.sync_health()`; database-only jobs such as the purges and the member-stats
refresh included), or a dataset has had nothing new for much longer than usual, and
closes the issue when that is over. So the open issues are what is wrong now. The run
itself fails, and GitHub emails you, only when a problem is new or the check can't run.
Its summary lists each problem and where the job runs. The same list, without error text, is
public at `/status/`. A new job or loader needs a row in `private.job_schedule` (its
name in `sync_state`, a label and how often it runs); a new SQL cron job runs through
`private.run_db_job`. Jobs on Cloudflare are listed in `workers/data/src/jobs.ts`, and the
check asks the data Worker about them. New cities, courts and states' governor's orders are checked
without changes.

For a second channel, set the `HEARTBEAT_URL` secret to a dead-man's-switch check
(for example a healthchecks.io check URL): each run pings it, adding `/fail` when the
check failed, so you also hear when the checks stop running. Give the check a
**period of 6 hours and a grace time of 12 hours**: GitHub starts scheduled runs late
when it is busy (four to eight hours is common, and a run is sometimes skipped), so a
tighter grace time reports "down" when nothing is wrong. While something is broken,
GitHub emails each failed run, up to four a day.

GitHub turns off scheduled workflows in a repository with no activity for 60 days.
If the nightly rebuild stops, re-enable it from the Actions tab.

## 4. Create the database and deploy the functions

Run Actions → **"Deploy Supabase"** → Run workflow (it also runs on every push to
`main` that touches `supabase/` or `packages/`). It links the project, applies
every file in `supabase/migrations` (`supabase db push`) and deploys every Edge
Function. The migrations enable the extensions they need (`pg_cron`, `pg_net`,
`postgis`), create all tables with row-level security, and register the
schedules. They do **not** load the sample seed data.

To do the same from your machine instead:

```sh
npx supabase login
npx supabase link --project-ref <ref>      # asks for the database password
npx supabase db push                       # apply migrations
npx supabase functions deploy              # deploy every function
```

Check it worked: Dashboard → Table Editor lists `bills`, `members`,
`local_matters`, `discussions` and the rest; Edge Functions lists `sync-federal`,
`sync-members`, `sync-state`, `sync-boston`, `sync-boston-311`, `sync-boston-zba`,
`sync-capital-plan`, `sync-city-budget`, `sync-somerville`, `sync-somerville-311`, `fetch-on-demand`,
`geocode` and `delete-account`, among others.

## 5. Function secrets

Edge Functions read their keys from Supabase secrets, never from the site.
Dashboard → Edge Functions → Secrets, or:

```sh
npx supabase secrets set \
  CONGRESS_API_KEY=... \
  OPENSTATES_API_KEY=... \
  SYNC_SECRET="$(openssl rand -hex 32)" \
  SITE_ORIGINS=https://<user>.github.io
```

- `SYNC_SECRET`: any long random string. Scheduled jobs send it in the
  `x-sync-secret` header, so nobody else can trigger a sync. Keep a copy for step 6.
- `SITE_ORIGINS`: comma-separated origins allowed to call the public functions
  (CORS). Add your custom domain if you use one.
- `COURTLISTENER_TOKEN`: a free [CourtListener](https://www.courtlistener.com/)
  API token (sign up, then copy it from your profile's API section). Without it
  `sync-scotus` fails and the Supreme Court page stays empty; everything else works.
- `FEC_API_KEY` (optional): an [api.data.gov key](https://api.data.gov/signup/)
  for campaign finance. Without it `sync-finance` uses `CONGRESS_API_KEY`, which
  is also an api.data.gov key and works the same; a separate key only keeps the
  two hourly limits apart.
- `STATE_DATA_URL` and `STATE_DATA_TOKEN`: the data Worker's address (e.g.
  `https://data.commonhall.org`) and the `STATE_DATA_TOKEN` you set in GitHub. With
  both set, `sync-state` writes state bills to Cloudflare D1 too and hands the job to the sync
  Worker when that is ready,
  `sync-congress-data` sends it Congress's bills, roll calls and members, and
  `sync-public-data` the rest of the public data. The site reads it all there (decisions
  [§133, §148 and §149](decisions.md)); without the secrets it reaches Postgres only.
- Optional tuning: `FEC_HOURLY_CAP`, `SYNC_FEDERAL_RUN_CAP`, `SYNC_TIME_LIMIT_MS`,
  `OPENSTATES_DAILY_BUDGET`, `OPENSTATES_MIN_INTERVAL_MS`.

`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_DB_URL` are provided to
functions automatically; do not set them.

## 6. Turn on the schedules

`pg_cron` calls the sync functions through `pg_net`, reading the project URL and
the shared secret from Vault. In the SQL editor:

```sql
select vault.create_secret('https://<ref>.supabase.co', 'project_url');
select vault.create_secret('<the same SYNC_SECRET>', 'sync_secret');
```

Both secrets need these exact **names**: `vault.create_secret(value, name)` takes
the value first and the name second. Until both exist, every scheduled run fails
with "Vault secrets named project_url and sync_secret are missing". Check them:

```sql
select name from vault.decrypted_secrets;                                -- must list project_url and sync_secret
select jobname, schedule from cron.job order by jobname;                 -- the schedules
select status, return_message, start_time from cron.job_run_details
 order by start_time desc limit 10;                                      -- recent runs
select id, status_code, left(content, 200) from net._http_response
 order by id desc limit 10;                                              -- function responses
select job, last_success_at, last_error, cursor from public.sync_state;  -- each job's progress
```

A `401` in `net._http_response` means the Vault `sync_secret` and the function
`SYNC_SECRET` differ. To change one, run
`select vault.update_secret((select id from vault.secrets where name = 'sync_secret'), '<new>');`.

## 7. Accounts

People sign in with a passkey, through a Worker of their own (`workers/accounts`). There
is no email to set up. [accounts-security.md](accounts-security.md) says what it keeps.

1. Check your zone's DNS records: no subdomain may serve pages, because any of them
   could ask for the site's passkeys ([why](accounts-security.md#no-pages-on-other-commonhallorg-subdomains)).
2. Create the database: `npx wrangler d1 create commonhall-accounts`, or D1 → Create in
   the dashboard. Put its id under `[[d1_databases]]` in `workers/accounts/wrangler.toml`
   as `database_id`. In your own copy, also change `routes`, `SITE_ORIGIN` and `RP_ID` there.
3. Add the `POLIS_KEY` secret in GitHub (step 3d).
4. Run Actions → **Deploy Workers**. It applies the migrations and deploys the data Worker,
   then the accounts and sync Workers, which depend on it.
5. Check: `https://accounts.<domain>/health` answers `{"ok":true,…}`. Create an account on the
   site, save the recovery code, sign out and sign in again.

Supabase's own sign-in is no longer used. Turn off Authentication → Sign In / Providers →
**Email** there, and close the mail provider's account or key.

## 8. Load data

1. **Federal backfill:** Actions → "Backfill" → Run workflow. It loads members,
   every bill and every roll call of the current Congress, pausing at the hourly
   API limit and re-dispatching itself until done (roughly a day). The 10-minute
   `sync-federal` job then keeps it current, and `sync-congress-data` sends all of it to
   the data Worker as it arrives. The site build fails until some bills are there.
2. **Boston council districts** (once, and again after redistricting): Actions →
   "Load council districts" → Run workflow. It downloads the Analyze Boston layer
   into PostGIS using the `SUPABASE_DB_URL` secret. (Or locally:
   `SUPABASE_DB_URL='<session pooler string>' npm run load-districts`.) Council
   data then arrives with `sync-boston`, every 15 minutes (no key needed): meetings
   on the first run, then about 3,000 matters over the next couple of hours.
3. **State data** fills in over the following days through the sync Worker's hourly state job,
   Massachusetts first (`sync-state` in Supabase reads it until that Worker is ready).
4. **Boston 311, zoning and the Capital Plan** (no key) arrive with their first
   scheduled runs: `sync-boston-311` and `sync-boston-zba` daily, `sync-capital-plan`
   weekly. To load them now, run in the SQL editor:
   `select private.invoke_sync('sync-boston-311'); select private.invoke_sync('sync-boston-zba'); select private.invoke_sync('sync-capital-plan'); select private.invoke_sync('sync-city-budget');`
   (311 loads 90 days at once; each takes seconds.)
5. **Somerville** (no key): Actions → "Load council districts" → Run workflow with
   city `ma-somerville` for the ward map (MassGIS precincts, dissolved by ward).
   `sync-somerville` loads meetings on its first run and about 2,000 matters over
   the next hour or two; `sync-somerville-311` runs daily, or now with
   `select private.invoke_sync('sync-somerville-311');`.
5. **Bristol and Middletown, Connecticut** (no key): run "Load council districts"
   once with `ct-bristol` and once with `ct-middletown`; each loads the city's whole
   boundary from the Census Bureau's TIGERweb (neither publishes district shapes we
   can use), so an address in the city finds its whole council. Bristol's council
   arrives with `sync-bristol` (hourly; the first run reads last year's and this
   year's agendas, about a minute). Middletown's comes from the "Load Middletown
   agendas" workflow (daily; run it once by hand to start, about five minutes for two
   years of agenda PDFs), and its 311 report with `sync-middletown-311` (daily), or
   now: `select private.invoke_sync('sync-bristol'); select private.invoke_sync('sync-middletown-311');`
5. **Cambridge** (no key): Actions → "Load council districts" → Run workflow with
   city `ma-cambridge` (the city's boundary from Census TIGERweb; the council is
   elected citywide). Council data arrives with `sync-cambridge` every 30 minutes:
   2026 meetings and items from PrimeGov on the first run, then the 2025 IQM2
   archive over the next hour or so (about 1,500 requests, one a second). 311 and
   the budget arrive with `sync-cambridge-data` daily; to load them now:
   `select private.invoke_sync('sync-cambridge-data');`
6. **State budgets** (no key): the Massachusetts and Connecticut budgets, line by line
   with spending so far, and every Connecticut town's adopted budget arrive with
   `sync-state-budget` daily (about 7,300 rows in a few seconds); to load them now:
   `select private.invoke_sync('sync-state-budget');`
7. **Federal spending** (no key): the Monthly Treasury Statement, agencies' budgets
   and federal awards by state and district arrive with `sync-federal-budget` daily
   (about 650 rows in about ten seconds); to load them now:
   `select private.invoke_sync('sync-federal-budget');`

## 9. Switch the site to live data

Wait until the data is in: members load in the backfill's first hour, every bill
within about a day, and Boston council meetings within 15 minutes (matters over the next couple of hours).
Check with `select count(*) from bills;` and `select count(*) from members;` in the
SQL editor. Accounts (step 7) should be set up too.

1. Add the repository variables `PUBLIC_SUPABASE_URL` (`https://<ref>.supabase.co`)
   and `PUBLIC_SUPABASE_ANON_KEY` (the publishable key), as described in step 3e.
2. Actions → "Deploy site" → Run workflow (it also runs nightly).

The build now reads the database instead of the demo snapshot and prerenders
members and notable bills; accounts, following, the feed and Find my reps switch
on. The deploy fails if the site exceeds 500 MB. To go back to the demo, delete
the two variables and redeploy.

## 10. Optional: discussions and maintainers

Follow [discussions.md](discussions.md) to connect Pol.is, then make
yourself a maintainer in the D1 console of `commonhall-accounts`, with the number
from your account page:

```sql
update accounts set maintainer = 1 where id = '<your account number>';
```

## Custom domain or repository rename

See [domain-and-rename.md](domain-and-rename.md) for the full, ordered checklist.

## Free-tier notes

- The free database allows 500 MB. A weekly job records the size and the ten largest
  tables in `sync_state`, and the health check (every 6 hours) flags it above 400 MB,
  naming the five largest tables.
- Supabase pauses free projects after about a week without activity. The nightly
  site build and the sync jobs normally keep it active; if it is paused, restore it
  from the dashboard and rerun "Deploy site".
- Edge Functions on the free plan allow 500,000 invocations a month; the
  schedules use about 17,000.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| The site still shows the demo banner | `PUBLIC_SUPABASE_URL` / `PUBLIC_SUPABASE_ANON_KEY` are not set as **variables** (not secrets), or "Deploy site" has not run since |
| "Deploy Supabase" says it skipped | One of its three secrets is missing |
| `supabase db push` fails to connect | Wrong `SUPABASE_DB_PASSWORD`; reset it under Project Settings → Database |
| "IPv6 is not supported on your current network" in Deploy Supabase | `SUPABASE_DB_URL` is missing or is the direct (IPv6) string; set it to the session pooler string |
| Backfill cannot connect | `SUPABASE_DB_URL` is the direct (IPv6) string; use the session pooler string |
| Nothing syncs | Vault secrets missing or unnamed (the `name` column is empty), or `SYNC_SECRET` mismatch (step 6 queries) |
| Signing in says the site can't use this service | `SITE_ORIGIN` in `workers/accounts/wrangler.toml` isn't the site's address |
| "This browser won't use passkeys on this page" | `RP_ID` isn't the site's domain |
| Nobody can join | 1,000 new passkeys were made today; `/health` on the accounts Worker says so, and it ends at midnight UTC |
| Find my reps fails with a CORS error | `SITE_ORIGINS` does not include the site's origin |
| Bill pages are missing for most bills | Expected: only notable bills are prerendered; others load at `/bill/?id=…` |

## Checking a deployment

```sh
SUPABASE_DB_URL=… npm run verify:votes        # stored roll-call totals vs the House Clerk and senate.gov
SUPABASE_DB_URL=… OPENSTATES_API_KEY=… npm run verify:reps   # 11 addresses in 10 states + DC, 10 Boston addresses
npm run check:polis   # nothing about the user but a random id reaches pol.is (see discussions.md)
```

`sync_state` shows each job's cursor, last success, last error and requests
used; a weekly job records the database size and its largest tables there, and the
health check flags it above 400 MB (the free tier allows 500 MB).
