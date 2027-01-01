# Configuration reference

Every setting the project reads, grouped by where it is set. The
[deployment guide](deployment.md) walks through them in order.

## GitHub repository secrets

Settings → Secrets and variables → Actions → Secrets. Private; workflows only.

| Name | Required | Used by | Notes |
| --- | --- | --- | --- |
| `SUPABASE_ACCESS_TOKEN` | for Deploy Supabase | `supabase-deploy.yml` | Scoped access token for this project only: Project Settings (Read), API Keys (Read), API Key Secrets (Read), Edge Functions (Read-write) |
| `SUPABASE_PROJECT_REF` | for Deploy Supabase | `supabase-deploy.yml` | The 20-character project id |
| `SUPABASE_DB_PASSWORD` | for Deploy Supabase | `supabase-deploy.yml` | Database password; used by `supabase link` and `db push` |
| `SUPABASE_DB_URL` | for Deploy Supabase, Backfill, Load council districts and Load Supreme Court Database | `supabase-deploy.yml` (migrations), `backfill.yml`, `load-districts.yml`, `load-scdb.yml` | Session pooler string (IPv4), port 5432; URL-encode special characters in the password |
| `CONGRESS_API_KEY` | for Backfill | `backfill.yml` | Congress.gov key |
| `CLOUDFLARE_API_TOKEN` | for Deploy Workers | `deploy-workers.yml` | Workers Scripts, D1 and Workers Routes: Edit on the account; Zone DNS: Edit on the site's zone |
| `CLOUDFLARE_ACCOUNT_ID` | for Deploy Workers | `deploy-workers.yml` | Cloudflare account id |
| `STATE_DATA_TOKEN` | for Deploy Workers and Copy state data to D1 | `deploy-workers.yml`, `copy-state-data.yml`, `sync-health.yml` (why a job on Cloudflare failed) | The data Worker's ingest token; the same value as the Supabase secret |
| `OPENSTATES_API_KEY` | for Deploy Workers | `deploy-workers.yml` | The same Open States key as the Supabase secret; the sync Worker reads state bills with it |
| `POLIS_KEY` | for Deploy Workers | `deploy-workers.yml` | At least 32 random characters (`openssl rand -hex 32`). Makes each person's Pol.is ids. Keep it: a new one makes everybody a new participant |

Deploy Supabase skips itself if any of its three secrets is missing. The token is
used by `supabase link` and `supabase functions deploy`; `supabase db push`
connects through `SUPABASE_DB_URL` instead (runners have no IPv6). Add Edge Function Secrets (Read-write) only if you
run `supabase secrets set` with the same token. A classic (legacy) token works but
has full access to every project in the account.

## GitHub repository variables

Settings → Secrets and variables → Actions → Variables. **Public**: compiled into
the site.

| Name | Required | Used by | Notes |
| --- | --- | --- | --- |
| `PUBLIC_SUPABASE_URL` | for the live site | `deploy.yml` (build) | Empty: the site builds in demo mode |
| `PUBLIC_SUPABASE_ANON_KEY` | for the live site | `deploy.yml` (build) | Publishable (anon) key; safe only because RLS is on everywhere |
| `PUBLIC_STATE_DATA_URL` | for all public data | `deploy.yml` (build), `sync-health.yml` | The data Worker's address. Unset: `https://data.commonhall.org` in CommonHall's own repository, no public data in a fork |
| `PUBLIC_ACCOUNTS_URL` | for accounts | `deploy.yml` (build), `sync-health.yml` | The accounts Worker's address. Unset: `https://accounts.commonhall.org` in CommonHall's own repository, no accounts in a fork |
| `PUBLIC_SITE_NAME` | no | `deploy.yml` (build) | Default "CommonHall" |
| `PUBLIC_OPEN_PARTICIPATION` | no | `deploy.yml` (build) | Open (anyone may vote and write); `false` requires sign-in and enforces residency |
| `PUBLIC_POLIS_SITE_ID` | no | `deploy.yml` (build) | Turns on the discussion embed |

Set automatically by the deploy workflow from GitHub Pages (do not set them):
`SITE_URL` (origin) and `BASE_PATH` (`/<repo>/`, or `/` with a custom domain), and
`PUBLIC_DEMO` (`true` when `PUBLIC_SUPABASE_URL` is empty).

## GitHub settings

| Setting | Value | Why |
| --- | --- | --- |
| Actions tab (forks) | enable workflows | Forks start with Actions off |
| Settings → Actions → General → Workflow permissions | Read and write | Backfill re-dispatches itself (`actions: write`) |
| Settings → Pages → Source | GitHub Actions | The deploy workflow publishes the site |
| Settings → Pages → Custom domain | optional | Base path adjusts automatically |

## Supabase Edge Function secrets

Dashboard → Edge Functions → Secrets, or `supabase secrets set NAME=value`.

| Name | Required | Used by | Default |
| --- | --- | --- | --- |
| `CONGRESS_API_KEY` | yes | `sync-federal`, `sync-members`, `fetch-on-demand` | |
| `OPENSTATES_API_KEY` | yes for state data | `geocode`, `sync-state` | |
| `SYNC_SECRET` | yes | every scheduled function | Must equal the Vault `sync_secret` |
| `SITE_ORIGINS` | recommended | public functions (CORS) | any origin |
| `COURTLISTENER_TOKEN` | yes for the Supreme Court page | `sync-scotus` | free token from courtlistener.com (profile → API) |
| `FEC_API_KEY` | recommended | `sync-finance` | falls back to `CONGRESS_API_KEY` (same api.data.gov key) |
| `FEC_HOURLY_CAP` | no | `sync-finance` | 300 requests per hour |
| `COMMITTEES_RUN_CAP` | no | `sync-committees` | 150 Congress.gov requests per run |
| `SYNC_FEDERAL_RUN_CAP` | no | `sync-federal` | 580 requests per run |
| `SYNC_TIME_LIMIT_MS` | no | sync functions | 120000 |
| `OPENSTATES_DAILY_BUDGET` | no | `sync-state`, until the sync Worker has the job (§157) | 450 requests per UTC day, of which 75 are kept for address lookups (`geocode`) |
| `OPENSTATES_MIN_INTERVAL_MS` | no | `sync-state` | 7000 (Open States allows ten a minute) |
| `STATE_DATA_URL` | for the data Worker | `sync-state`, `sync-congress-data`, `sync-public-data` | e.g. `https://data.commonhall.org`; unset: Postgres only |
| `STATE_DATA_TOKEN` | for the data Worker | `sync-state`, `sync-congress-data`, `sync-public-data` | the GitHub secret of the same name |

Provided by Supabase automatically: `SUPABASE_URL`, `SUPABASE_ANON_KEY`,
`SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_DB_URL`.

## Supabase Vault

SQL editor. Read by `private.invoke_sync()` when pg_cron fires.

| Name | Value |
| --- | --- |
| `project_url` | `https://<ref>.supabase.co` |
| `sync_secret` | the same value as the `SYNC_SECRET` function secret |

## Cloudflare Worker settings

In `wrangler.toml` of `workers/data`, `workers/accounts` and `workers/sync`, public and in the repository:

| Name | Worker | Value |
| --- | --- | --- |
| `SITE_ORIGIN` | data, accounts | The one site whose pages may use accounts, read a feed or ask for a discussion |
| `RP_ID` | accounts | The domain passkeys belong to. Changing it makes every passkey useless |
| `routes` | data, accounts | The Worker's address; the sync Worker has none |
| `database_id` | all | The Worker's D1 database; the sync Worker writes the data Worker's |
| `crons` | all | When it runs: the sync Worker's jobs, and the others' hourly clean-up |

## Local development and scripts

In `site/.env` (copy `.env.example`) or the shell.

| Name | Used by | Notes |
| --- | --- | --- |
| `PUBLIC_SUPABASE_URL`, `PUBLIC_SUPABASE_ANON_KEY` | site | From `npx supabase status` |
| `PUBLIC_STATE_DATA_URL` | site | The data Worker with the public data; `https://data.commonhall.org` works for development |
| `PUBLIC_ACCOUNTS_URL` | site | A local accounts Worker (see [CONTRIBUTING](../CONTRIBUTING.md#accounts)). The live one answers only commonhall.org |
| `PUBLIC_DEMO` | site | `true` with no Supabase: build from `demo.json` |
| `PUBLIC_POLIS_SITE_ID` | site | Optional |
| `SITE_URL`, `BASE_PATH` | site build | Default `http://localhost:4321` and `/` |
| `SITE_MAX_BILL_PAGES` | site build | Cap prerendered bills for quick builds |
| `SUPABASE_DB_URL` | scripts (`backfill`, `job`, `load-districts`, `load-scdb`, `make-local-seed`, `demo:export`, `verify:*`) | Local: `postgresql://postgres:postgres@127.0.0.1:54322/postgres` |
| `CONGRESS_API_KEY` | `backfill`, `verify:votes` | |
| `OPENSTATES_API_KEY` | `job -- state`, `verify:reps` | |
| `BACKFILL_CONGRESS`, `BACKFILL_MAX_HOURS` | `backfill` | Set by the Backfill workflow |
| `SITE`, `DISCUSSION` | `check:polis` | Local only |
| `SEED`, `SITE_ORIGIN` | `scripts/local-workers.sh` | Local only: SQL to fill the data Worker with; the site the Workers answer |
| `TEST_DATABASE_URL` | database tests | Default: the local Supabase |
