-- State bills' feed entries dated ahead ("Effective 3/12/28", bills filed for a session that hasn't
-- opened) would sit on top of the feed until that day. As sync-state now does, date them by when
-- we learned of them. About 600 rows, copied to D1 by sync-public-data. No upstream requests.
update public.feed_events
   set occurred_at = created_at
 where target_type = 'state_bill' and occurred_at > now() + interval '1 day';
