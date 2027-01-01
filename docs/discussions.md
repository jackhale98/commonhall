# Discussions (Pol.is)

Discussions are structured conversations hosted by [Pol.is](https://pol.is). Each
one asks a single neutral question, usually about a bill or Boston City Council
matter. Participants vote agree, disagree or pass on short statements and can add
their own; Pol.is groups people by how they vote and reports where opinion divides
and where it agrees.

Maintainers create discussions. Anyone can ask for one, without an account, on a
council matter, bill, Massachusetts bill, executive order or Supreme Court decision
page; request counts are public, requesters are not.

**Open participation (the current setting).** Anyone may vote and add statements
without an account. Signed-out visitors take part as anonymous Pol.is participants
(Pol.is's own cookie; no identifier from this site), and "residents only" becomes
a request shown above the embed rather than a check. To require sign-in and
enforce residency again, set the repository variable
`PUBLIC_OPEN_PARTICIPATION=false` and redeploy the site.

## One-time setup

1. Create a Pol.is account for the project (pol.is → Sign up) and open
   **Integrate**. Copy the site id (`polis_…`).
2. Set the repository variable `PUBLIC_POLIS_SITE_ID` to it and rebuild the site.
   Without it, discussion pages show a notice instead of the embed. In the demo
   build (no Supabase connected) the two example discussions are an open preview:
   anyone may vote and write, since there are no accounts. Loading them creates
   the example conversations in your Pol.is account; delete them there when done.
3. Make yourself a maintainer: create an account on the site, copy its number from the
   account page, and run this in the Cloudflare dashboard (D1 → `commonhall-accounts` →
   Console):

   ```sql
   update accounts set maintainer = 1 where id = '<your account number>';
   ```

   No page or route can turn it on. Using the recovery code turns it off
   ([why](accounts-security.md#maintainers)).

## Creating a discussion

1. Sign in and open `/admin/discussions/` (maintainers see an **Admin: discussions**
   link in the footer and on the Account page).
2. Press **New discussion**. Under **What is it about?**, paste the address of the
   item's page on this site; that fills in who decides it. Leave it empty for a
   question that isn't about one item.
3. Write the **question** (neutral) and the **background**: one paragraph with a link
   to the item, then the question again. Choose whether to ask that only residents
   take part. The first and last day are Eastern: a discussion opens at the start of
   its first day and takes votes through the end of its last.
   The **page address** is made from the question (`/discussions/<id>/`). It is also
   the Pol.is `page_id`, so it can't change once saved.
4. **Save as a draft**. Drafts are visible only to maintainers. Saving, opening, closing and
   deleting ask for your passkey if you last used it more than ten minutes ago.
5. Press **View** on the draft (`/discussion/?id=<id>`)
   while signed in to the site and to your Pol.is account. With a `site_id`
   and a new `page_id`, Pol.is creates the conversation on first load and makes
   the site owner its moderator.
6. In the Pol.is moderation view (the embed hides Pol.is's own topic and
   description, since the page shows the title and prompt), turn on
   **strict moderation** (statements need approval before others see them) and add
   6–10 **seed statements** covering the main positions evenly. Write seeds for
   every side before opening.
7. Press **Open** and confirm. Followers of the linked item get a feed event, and
   the next site build gives the discussion a prerendered page (until then
   `/discussion/?id=<id>` serves it, and the clean URL forwards there).

Only discussions on the agreed pilot list (3 Boston, 2 Massachusetts, 2 federal)
may be opened without asking the project owner.

## Moderating

Moderate in the Pol.is dashboard under the rules published at `/moderation/`:
accept or reject statements, never edit them, and judge only the rules, never the
view expressed. Check open discussions at least daily.

## Closing and deleting

- **Close** stops new input: everyone can read the results, nobody can vote or write.
  It takes effect the next time someone loads the page. **Reopen** undoes it.
- **Delete** removes the discussion for good, with its follows and the "discussion
  opened" entry in people's feeds. Use it for tests and mistakes; close a real one, so
  its results stay. The button says how many people follow it before you confirm.
- Pol.is keeps the votes and statements. Delete the conversation in Pol.is too: a new
  discussion with the same page address would pick the old one up again.
- The home page, the lists, the item's page and the discussion's own page all ask for
  the current status when they load, so opening, closing and deleting show within a minute. The
  site search still finds a deleted one until the next nightly rebuild (or run the
  **Nightly rebuild** workflow).
- A discussion past its last day is listed as closed, without anyone pressing Close.

## Requests

Asking needs no account and isn't tied to one. The browser makes a random number for each item
it asks about and keeps it in local storage (`commonhall-asked`); the data Worker stores that
number with the item and the time, and nothing else, for 180 days. So a request counts once, can
be taken back, and can't be matched with the same person's other requests. Four a minute are
accepted from one network, and 300 an hour and 1,000 a day from everyone, and only for items in
the public data. The admin page's
**People asked about** list leaves out items that already have a
discussion (those are folded below it). **Remove** clears an item's requests, for tests and
items that won't get a discussion; nobody is told, and it comes back if someone asks again.

## Residency

When **residents only** is on, the site checks the place the signed-in user remembered on
this device (Find my reps → Remember on this device): the state, the city and, for a
district discussion, the council district. Users who do not qualify can read but
the embed is loaded with voting and writing switched off. This is an honor system
on the client; someone determined could open the Pol.is conversation directly.
Treat results as indicative and publish participation counts with them.

## Privacy rules

- The only user identifier sent to Pol.is is worked out from the account number, the
  discussion and a secret key (`POLIS_KEY`), and sent only when the user may take part. It
  is different in each discussion, so Pol.is can't connect them. Never the account
  number, and never districts.
- The site builds the Pol.is iframe itself (`PolisDiscussion.tsx`); no Pol.is
  script runs in our pages, so Pol.is can't read the page; the session is a cookie no
  script can read. The frame's address carries `parent_url` (the page's clean URL
  without query string or fragment) and `referrer` (the site origin), and the frame
  sends only the origin as its referrer (`referrerpolicy="origin"`).
- Deleting the account doesn't delete its votes, which are in Pol.is with no name.

CI checks this on every push. To run it after a change to the embed, start both Workers with the
seed ([CONTRIBUTING](../CONTRIBUTING.md#accounts)), then:

```sh
PUBLIC_STATE_DATA_URL=http://localhost:8788 PUBLIC_ACCOUNTS_URL=http://localhost:8787 \
  PUBLIC_POLIS_SITE_ID=polis_check PUBLIC_OPEN_PARTICIPATION=false npm run build
(cd site && npx astro preview --port 4321) &
DISCUSSION=polis-check npm run check:polis
```

The script opens the discussion signed out and as a signed-in resident, records
every request the browser makes to pol.is, and fails if any contains the account
number or the person's town, if an id is sent while signed out, or if the query
string or fragment of the page leaks into `parent_url`.

## Exporting results

In the Pol.is dashboard, open the conversation's **Report** to get a public
report URL, and **Export** for CSV files of statements, votes and participants
(participants appear only by Pol.is id). Link the report from the discussion's
prompt when it closes. Pol.is also publishes conversations as open data.
