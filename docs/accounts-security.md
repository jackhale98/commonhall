# Accounts: what is kept, and how it is protected

Accounts are a Cloudflare Worker (`workers/accounts`) with a database of its own
(docs/decisions.md §143 and §150). It is running, but the site still
signs people in through Supabase until the next step. This page is the reference for what it may
store. A change that stores more must change this page first; a test compares the tables
with a fixed list.

## What is kept

| Kept | Why | If it leaked |
| --- | --- | --- |
| A random account number | Ties the rest together | Means nothing elsewhere |
| Each passkey's id and public key, a use count, and the day it was added | To check a sign-in; the day tells passkeys apart | A public key can't be used to sign in. The first one's day is the day the account was made |
| A hash of the recovery code, and of a newer one until its owner says they saved it; whether the code was used since | To let someone back in, and to remind them to save a code | The code is 160 random bits, too many to guess from its hash |
| Hashes of open sessions, with the day each ends | To stay signed in | The hash can't be used as a cookie. The day is 30 days after signing in; for up to an hour or so after a passkey is used, its time is there too |
| What the account follows | The feed | **The most sensitive thing here**: it shows interests, but not whose |
| Whether the account is a maintainer | Discussions | Shows which random numbers are maintainers |
| Maintainers' saves and deletes, refused ones too (who, when, which discussion), for a year, even if the account is deleted | To trace a bad change | Same |

**Not kept:** email address, name, street address, town or districts, IP address, browser or
device, and when anyone read or followed something. What was new in the
feed last time is remembered by the browser, and forgotten when signing out. Districts stay on
the person's device (Find my reps, "Remember on this device"). IP addresses are used in
memory to count requests and are not written down; the Worker's request logs and traces are
off, and errors log only the route and the kind of error.

**Two lists leave this database**, neither saying whose they are. To show a feed, the page
sends what the person follows to the data Worker, without the account or a cookie; the Worker
answers and keeps nothing. And the data Worker is given the list of everything that
anyone follows, so that no sync deletes it: new follows at once, and the whole list every hour, when
what nobody follows any more is dropped. It is read only by the syncs, with their token, which keep
a copy in Supabase. It says nothing about who or how many, but while the site has few accounts
it is nearly their follows put together.

Cloudflare itself handles every request and sees IP addresses. It also
keeps the last 30 days of every D1 database so a mistake can be undone (Time Travel, which
can't be turned off), so deleted accounts and follows can be brought back until then by
someone with access to the Cloudflare account. The privacy page says so.

## How it is protected

- **Passkeys only.** There is no password to guess or reuse, and no email link to steal. The
  device must check its owner (face, fingerprint or PIN). A passkey works only on
  `commonhall.org`, so a lookalike site gets nothing.
- **One-time prompts.** Each prompt lasts five minutes, works once, and only for what it was
  made for. An account is stored only after its passkey checks out.
- **Session cookie.** 256 random bits, `HttpOnly`, `Secure`, `SameSite=Strict`, with the
  `__Host-` prefix, for 30 days. Page scripts can't read it, and no other commonhall.org site can
  set it. The Worker reads only that exact name, as another site could set a lookalike.
- **The site's pages only.** Every request must come from `https://commonhall.org` exactly,
  not a subdomain.
- **A passkey again for what matters.** Adding or removing a passkey, making a recovery code,
  deleting the account, and saving or deleting a discussion need a passkey used in the last ten
  minutes. A stolen cookie alone can't take over an account. The page sends `confirm` with
  that sign-in, so another account's passkey is refused rather than switched to.
- **Old sessions end** when a passkey is removed, and when a recovery code is used or replaced.
- **No account ids in requests.** Each route acts on the session's own account, so there is
  no number to change to reach someone else's.
- **Its own database.** Only this Worker is connected to it, and it can't reach the public data
  except through a few private calls: read and write discussions, read and clear requests for
  them, and hand over the list of followed items.
- **Limits.** Per client: 20 sign-in requests and 120 others a minute, 30 changes to follows, and 3 new accounts a
  minute for a wider network (approximate, in each Cloudflare location). 10 passkeys and 500
  follows an account. Asking for a discussion, which the data Worker answers without an account: 4 a minute
  per client, 300 an hour and 1,000 a day in all, kept 180 days, and only about something the
  public data has. 1,000 new accounts a day in all, after which nobody can join until the
  next day (UTC) and `/health` fails. One network needs about six hours to use them up, so a script
  that does is noticed rather than prevented.
- **A different Pol.is id in each discussion**, so Pol.is can't put one person's views on
  several topics together.

## No pages on other commonhall.org subdomains

A passkey belongs to a whole domain. Any page on a `commonhall.org` subdomain could ask for a
CommonHall passkey, put another account's on someone's device, or overwrite theirs. The
review in October 2026 did both in a real browser. So:

- **Host no pages on a subdomain**, not even a static site or a preview. The Workers on
  `data.` and `accounts.` answer only JSON. The library has a domain of its own.
- **Delete a DNS record when what it points to goes**, or someone else may claim the address.
- Check the zone's DNS records against this before accounts go live.

## Recovery

Signing up shows a recovery code once. It signs its owner back in, signs out everywhere
else, ends maintainer rights, and is replaced when they add a new passkey. A new code takes the old
one's place only when its owner presses "I've saved it"; until then both work, so a lost connection
or a closed page can't leave them with a dead code. The account page says so when no code was ever
saved. Someone who loses every passkey and the
code loses the account: with no email address, nobody can prove whose it was. Most phones
and password managers copy passkeys between a person's devices, and the account page
suggests a second one.

## Maintainers

Maintainers create, change and delete discussions on the admin page. To make yourself one after
signing up on the live site:

1. Copy your account number from the account page.
2. In the Cloudflare dashboard, open the `commonhall-accounts` database's console and run
   `update accounts set maintainer = 1 where id = '<your account number>';`

To take it away, set it to 0; it stops working on the next request. Using the recovery code
also sets it to 0, so a code found on paper can't publish; run the SQL again afterwards. No
page or route can turn it on, so nobody can become a maintainer without access to the Cloudflare account. That
makes the Cloudflare login the most important one: protect it with a passkey or security key.

The accounts Worker checks who is asking, then passes the discussion to the data Worker over
a private connection that has no internet address. The data Worker checks the contents.
Deleting a discussion also deletes the follows of it. A real one that has finished is closed
instead, so its results stay readable.

## What this doesn't protect against

- **Harmful code in the site itself.** A script running on commonhall.org could act as whoever is
  signed in, until they leave. The site has no third-party scripts (rule 9) and never renders
  upstream HTML (rule 3), and that must stay so.
- **Another page showing the account page in a frame** and tricking someone into clicking.
  GitHub Pages can't send the header that forbids it, so the account and admin pages
  refuse to work inside a frame. Elsewhere a frame could trick someone into following something.
- **The Cloudflare or GitHub account being taken over.** Both can deploy code.
- **A stolen, unlocked device.**
