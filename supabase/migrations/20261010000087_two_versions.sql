-- A bill both chambers passed with different texts has not passed Congress (docs/decisions.md §141).
--
-- deriveStatus() called a bill "passed_both" once each chamber had passed it, even when the
-- second had changed it and the first had not agreed, or had voted the changes down
-- (H.R. 6504 on December 21, 2026). Those bills are now "resolving_differences". This
-- migration allows the new value and corrects the stored rows from their stored actions,
-- with the same rules as packages/congress-client/src/status.ts.
--
-- No upstream requests.

alter table public.bills drop constraint bills_status_check;
alter table public.bills add constraint bills_status_check check (
  status in ('introduced', 'in_committee', 'passed_house', 'passed_senate', 'resolving_differences',
             'passed_both', 'agreed', 'to_president', 'vetoed', 'law'));

with acts as (
  select a.bill_id, b.bill_type,
         regexp_replace(btrim(a.text), '^resolving differences -- (house|senate) actions: ', '', 'i') as text
    from public.bill_actions a
    join public.bills b on b.id = a.bill_id
   where b.status = 'passed_both'
), flags as (
  select bill_id,
         bool_or(
           text ~* '^message on (house|senate) action received\y.*\y(house|senate) amendments?\y'
           or text ~* '\ymessage from the (house|senate) considered\y'
           or text ~* '\y(house|senate) message to accompany\y'
           or text ~* '^conference report agreed to in (house|senate)'
           or (text ~* '(\ywith (an )?amendments?\y|, as amended\y)'
               and text ~* case when bill_type like 'h%'
                             then '^(passed/agreed to in senate|passed senate\y|resolution agreed to in senate)'
                             else '^(passed/agreed to in house|passed house\y|resolution agreed to in house)' end)
         ) as changed,
         bool_or(
           (text ~* '^(house|senate) (agreed|concurred)\y.*\yamendments?\y'
            or text ~* '^on motion that the (house|senate)\y.*\y(agree|concur|recede)\y.*\yamendments?\y.*\yagreed to (by|without)\y')
           and text !~* '\ydisagree\y'
           and text !~* '(\ywith (an )?amendments?\y|, as amended\y)'
         ) or count(distinct lower(substring(text from '(?i)^conference report agreed to in (house|senate)'))) = 2
           as settled
    from acts
   group by bill_id
)
update public.bills b
   set status = 'resolving_differences'
  from flags f
 where f.bill_id = b.id and f.changed and not f.settled;
