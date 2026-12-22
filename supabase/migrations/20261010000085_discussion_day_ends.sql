-- Discussions open and close on Eastern calendar days (October 2026 audit, follow-up).
-- The admin form saved "closes December 31" as midnight UTC, so voting stopped at
-- 7 pm Eastern on December 30. The form now saves the end of the closing day (and the
-- start of the opening day), Eastern. This moves the times already saved the same way:
-- only values at exactly midnight UTC, which is what the old form wrote. The status is
-- not touched, so followers get no second "discussion opened" event.
--
-- No upstream requests. A handful of rows.

update public.discussions
   set closes_at = ((closes_at at time zone 'UTC')::date + time '23:59:59') at time zone 'America/New_York'
 where closes_at = date_trunc('day', closes_at, 'UTC');

update public.discussions
   set opens_at = ((opens_at at time zone 'UTC')::date)::timestamp at time zone 'America/New_York'
 where opens_at = date_trunc('day', opens_at, 'UTC');

-- The feed event keeps the day it opened.
update public.feed_events
   set occurred_at = ((occurred_at at time zone 'UTC')::date)::timestamp at time zone 'America/New_York'
 where kind = 'discussion_opened'
   and occurred_at = date_trunc('day', occurred_at, 'UTC');
