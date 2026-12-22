-- Tighter limits on what the public can ask of the database (docs/decisions.md §135).
--
-- * search_bills and search_local_matters read at most 200 characters and 12 words. A
--   300-word query took 11.7 seconds on 17,000 bills: every word is a prefix search, and
--   the spelling fallback compares every word with every title. The fallback now runs
--   for queries of up to six words.
-- * Client keys for rate limits: an IPv6 caller counts by its /64 network, the smallest
--   block an internet provider gives one home, because one device can use any address in
--   it. The hash is keyed with a random secret made here: the plain daily hash could be
--   undone for IPv4 by trying every address.
--
-- No upstream requests. Rate-limit counts restart once, when the keys change.

create table private.client_hash_key (
  only_row boolean primary key default true check (only_row),
  secret bytea not null
);
comment on table private.client_hash_key is
  'The random key for rate-limit client hashes (private.client_key). Never leaves the database.';
insert into private.client_hash_key (secret)
values (extensions.gen_random_bytes(32));
revoke all on private.client_hash_key from public, anon, authenticated;

create or replace function private.client_key(p_ip text)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  who text := p_ip;
  ip inet;
begin
  if p_ip is null then
    return null;
  end if;
  begin
    ip := p_ip::inet;
    -- "::ffff:192.0.2.1" is an IPv4 address written as IPv6: count it on its own.
    if family(ip) = 6 and not ip <<= inet '::ffff:0:0/96' then
      who := network(set_masklen(ip, 64))::text;
    else
      who := host(ip);
    end if;
  exception when invalid_text_representation then
    who := p_ip;
  end;
  return (select encode(extensions.hmac(convert_to(who || '|' || current_date::text, 'UTF8'), k.secret, 'sha256'), 'hex')
            from private.client_hash_key k);
end;
$$;

revoke all on function private.client_key(text) from public, anon, authenticated;

create or replace function public.search_bills(q text, max_results integer default 50)
returns setof public.bills
language plpgsql
stable
set search_path = ''
as $$
declare
  raw text := btrim(left(coalesce(q, ''), 200));
  clean text := lower(btrim(regexp_replace(raw, '[^[:alnum:]]+', ' ', 'g')));
  compact text := lower(regexp_replace(raw, '[^[:alnum:]]', '', 'g'));
  num text[] := regexp_match(compact, '^(hr|s|hres|sres|hjres|sjres|hconres|sconres)([0-9]{1,6})$');
  words text[];
  prefix_query tsquery;
  web_query tsquery;
  found integer := 0;
  lim integer := least(greatest(coalesce(max_results, 50), 1), 200);
begin
  if clean = '' then
    return;
  end if;
  -- A bill number is a lookup, not a search: return that bill or nothing.
  if num is not null then
    return query
      select b.* from public.bills b
       where b.bill_type = num[1] and b.number = num[2]::integer
       order by b.congress desc
       limit lim;
    return;
  end if;
  words := (regexp_split_to_array(clean, '\s+'))[1:12];
  clean := array_to_string(words, ' ');
  -- Every word as a prefix of a title word (weight A = short title and title).
  prefix_query := to_tsquery('english', array_to_string(array(select w || ':*A' from unnest(words) w), ' & '));
  web_query := websearch_to_tsquery('english', case when array_length(words, 1) < 12 then raw else clean end);

  -- Strong matches: title prefixes and full-text.
  return query
  with scored as (
    select b.id, b.latest_action_date,
           (case when lower(coalesce(b.short_title, '')) = clean then 500
                 when lower(coalesce(b.short_title, '')) like clean || '%' then 300
                 else 0 end)
         + (case when numnode(prefix_query) > 0 and b.search @@ prefix_query
                 then 100 + 50 * ts_rank(b.search, prefix_query) else 0 end)
         + (case when numnode(web_query) > 0 and b.search @@ web_query
                 then 20 * ts_rank(b.search, web_query) else 0 end)
           as score
      from public.bills b
     where lower(coalesce(b.short_title, '')) like clean || '%'
        or (numnode(prefix_query) > 0 and b.search @@ prefix_query)
        or (numnode(web_query) > 0 and b.search @@ web_query)
     order by score desc, b.latest_action_date desc nulls last, b.id
     limit lim
  )
  select b.*
    from scored s
    join public.bills b on b.id = s.id
   order by s.score desc, s.latest_action_date desc nulls last, s.id;
  get diagnostics found = row_count;

  -- Nothing matched: probably a typo. Find titles where every word of the query is
  -- spelled like a word in the title ("vetrans housing" → "Veterans Housing").
  -- (Each word is compared with every title, so only for short queries.)
  if found = 0 and length(clean) >= 4 and array_length(words, 1) <= 6 then
    return query
    select b.*
      from public.bills b
     where not exists (
             select 1 from unnest(words) w
              where length(w) >= 3
                and extensions.word_similarity(w, lower(coalesce(b.short_title, '') || ' ' || b.title)) < 0.5)
     order by extensions.word_similarity(clean, lower(coalesce(b.short_title, '') || ' ' || b.title)) desc,
              b.latest_action_date desc nulls last, b.id
     limit lim;
  end if;
end;
$$;

grant execute on function public.search_bills(text, integer) to anon, authenticated;

create or replace function public.search_local_matters(p_city text, q text, max_results integer default 50)
returns setof public.local_matters
language plpgsql
stable
set search_path = ''
as $$
declare
  raw text := btrim(left(coalesce(q, ''), 200));
  clean text := lower(btrim(regexp_replace(raw, '[^[:alnum:]]+', ' ', 'g')));
  docket text[] := regexp_match(raw, '^#?\s*(?:docket\s*#?\s*)?((?:\d{4}-)?\d{1,5})$', 'i');
  words text[];
  prefix_query tsquery;
  web_query tsquery;
  lim integer := least(greatest(coalesce(max_results, 50), 1), 200);
begin
  if clean = '' then
    return;
  end if;
  if docket is not null then
    return query
      select m.* from public.local_matters m
       where m.city = p_city
         and (m.file_number = docket[1] or m.file_number like '%-' || lpad(docket[1], 4, '0'))
       order by m.intro_date desc nulls last
       limit lim;
    return;
  end if;
  words := (regexp_split_to_array(clean, '\s+'))[1:12];
  prefix_query := to_tsquery('english', array_to_string(array(select w || ':*' from unnest(words) w), ' & '));
  web_query := websearch_to_tsquery('english',
    case when array_length(words, 1) < 12 then raw else array_to_string(words, ' ') end);
  return query
    select m.* from public.local_matters m
     where m.city = p_city
       and ((numnode(prefix_query) > 0 and m.search @@ prefix_query)
            or (numnode(web_query) > 0 and m.search @@ web_query))
     order by (case when numnode(prefix_query) > 0 and m.search @@ prefix_query then 1 else 0 end) desc,
              ts_rank(m.search, case when numnode(web_query) > 0 then web_query else prefix_query end) desc,
              m.latest_action_date desc nulls last
     limit lim;
end;
$$;

grant execute on function public.search_local_matters(text, text, integer) to anon, authenticated;
