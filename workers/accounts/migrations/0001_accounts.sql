-- Accounts (docs/accounts-security.md). Every column here is a thing that could leak, so a
-- new one needs a reason in that document. Deliberately absent: email, name, address,
-- districts, IP address, browser, and when anyone signed in or followed something.
-- `without rowid` because SQLite's hidden row numbers would say who signed up in what order.

create table accounts (
  -- 128 random bits. Also the passkey's "user handle", which is why it means nothing.
  id text primary key not null check (length(id) = 22),
  -- SHA-256 of the recovery code (160 random bits, so a plain hash can't be guessed).
  recovery_hash text not null unique check (length(recovery_hash) = 43),
  -- 1 for people who manage discussions. Turned on only by hand, with SQL in the
  -- Cloudflare dashboard, so a stolen session can't make a maintainer. Recovery turns it off.
  maintainer integer not null default 0 check (maintainer in (0, 1))
) strict, without rowid;

create table passkeys (
  -- The credential id the authenticator chose, base64url.
  id text primary key not null check (length(id) between 1 and 1400),
  account_id text not null references accounts (id) on delete cascade,
  -- A public key: it can check a sign-in, not make one.
  public_key text not null check (length(public_key) between 1 and 4000),
  -- Uses so far, where the authenticator counts them: a copy that falls behind is refused.
  counter integer not null default 0,
  -- The day, so someone can tell their passkeys apart; also caps new accounts per day.
  added_on text not null check (added_on glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
) strict, without rowid;
create index passkeys_account_idx on passkeys (account_id);
create index passkeys_added_idx on passkeys (added_on);

create table sessions (
  -- SHA-256 of the cookie's 256 random bits: this table can't be used to sign in.
  token_hash text primary key not null check (length(token_hash) = 43),
  account_id text not null references accounts (id) on delete cascade,
  -- The end of a day, so it doesn't say when someone signed in.
  expires_at integer not null,
  -- Until when this session may change passkeys, make a recovery code or delete the account.
  -- Set to 0 by the hourly clean-up once it has passed, for the same reason.
  trusted_until integer not null,
  -- 1 when it began with the recovery code, which the next new passkey then replaces.
  recovering integer not null default 0 check (recovering in (0, 1))
) strict, without rowid;
create index sessions_account_idx on sessions (account_id);
create index sessions_expires_idx on sessions (expires_at);

-- One row per passkey prompt, deleted when it is answered.
create table challenges (
  hash text primary key not null check (length(hash) = 43),
  purpose text not null check (purpose in ('signup', 'signin', 'add')),
  -- The account being made or added to; null for a sign-in, which can be anyone's.
  account_id text,
  expires_at integer not null
) strict;
create index challenges_expires_idx on challenges (expires_at);

create table follows (
  account_id text not null references accounts (id) on delete cascade,
  target_type text not null,
  target_id text not null check (length(target_id) between 1 and 200),
  primary key (account_id, target_type, target_id)
) strict, without rowid;

-- What maintainers saved or tried to, kept a year, even if the account is deleted. The one table that says who did what, and when.
create table maintainer_log (
  at integer not null,
  account_id text not null,
  action text not null check (action in ('create', 'change', 'delete')),
  discussion_id text not null
) strict;
create index maintainer_log_at_idx on maintainer_log (at);

-- When the hourly clean-up last finished, so /health can say if it stopped.
create table upkeep (
  job text primary key not null,
  finished_at integer not null
) strict;
insert into upkeep (job, finished_at) values ('clean-up', unixepoch());
