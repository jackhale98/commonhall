import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from '@civic/sync';
import { asAnon, asUser, createUser } from './auth.ts';
import { connect } from './db.ts';

const sql = connect() as unknown as Sql;
afterAll(() => sql.end());

const discussion = (id: string, status = 'open', extra: Record<string, unknown> = {}) => ({
  id,
  title: `Test ${id}`,
  prompt: 'A neutral question for testing.',
  jurisdiction: 'federal',
  status,
  ...extra,
});

beforeEach(async () => {
  await sql`delete from public.discussions where id like 'test-%'`;
  await sql`delete from public.feed_events where dedupe_key like 'discussion_opened:test-%'`;
  await sql`delete from auth.users where email like '%@example.test'`;
});

describe('discussions', () => {
  it('shows published discussions to everyone and drafts only to admins', async () => {
    await sql`insert into public.discussions ${sql([discussion('test-open'), discussion('test-draft', 'draft')] as never)}`;
    const anon = await asAnon(sql, (tx) => tx`select id from public.discussions where id like 'test-%' order by id`);
    expect(anon.map((r) => r.id)).toEqual(['test-open']);

    const admin = await createUser(sql);
    await sql`insert into public.admins (user_id, role) values (${admin}, 'moderator')`;
    const seen = await asUser(
      sql,
      admin,
      (tx) => tx`select id from public.discussions where id like 'test-%' order by id`,
    );
    expect(seen.map((r) => r.id)).toEqual(['test-draft', 'test-open']);
  });

  it('lets only admins create and edit discussions', async () => {
    const user = await createUser(sql);
    const denied = await asUser(
      sql,
      user,
      (tx) => tx`insert into public.discussions ${tx(discussion('test-nope') as never)}`,
    ).catch((e: Error) => e);
    expect(String(denied)).toMatch(/row-level security/);
    // Users cannot make themselves admins.
    const self = await asUser(sql, user, (tx) => tx`insert into public.admins (user_id) values (${user})`).catch(
      (e: Error) => e,
    );
    expect(String(self)).toMatch(/permission denied/);

    const admin = await createUser(sql);
    await sql`insert into public.admins (user_id) values (${admin})`;
    await asUser(
      sql,
      admin,
      (tx) => tx`insert into public.discussions ${tx(discussion('test-new', 'draft') as never)}`,
    );
    await asUser(sql, admin, (tx) => tx`update public.discussions set status = 'open' where id = 'test-new'`);
    const [row] = await sql`select created_by, status from public.discussions where id = 'test-new'`;
    expect(row).toMatchObject({ created_by: admin, status: 'open' });
  });

  it('tells followers of the linked bill when a discussion opens, once', async () => {
    const user = await createUser(sql);
    await sql`insert into public.follows (user_id, target_type, target_id) values (${user}, 'bill', '119-hr-1')`;
    await sql`insert into public.discussions ${sql(discussion('test-hr1', 'draft', { target_type: 'bill', target_id: '119-hr-1' }) as never)}`;
    await sql`update public.discussions set status = 'open' where id = 'test-hr1'`;
    await sql`update public.discussions set status = 'closed' where id = 'test-hr1'`;
    await sql`update public.discussions set status = 'open' where id = 'test-hr1'`;
    const feed = await asUser(
      sql,
      user,
      (tx) =>
        tx`select kind, payload from public.feed where kind = 'discussion_opened' and payload->>'discussion_id' = 'test-hr1'`,
    );
    expect(feed).toHaveLength(1);
    expect(feed[0]!.payload).toMatchObject({ discussion_id: 'test-hr1' });
  });

  it('lets only maintainers delete a discussion, and leaves nothing pointing at it', async () => {
    const [user, admin] = [await createUser(sql), await createUser(sql)];
    await sql`insert into public.admins (user_id) values (${admin})`;
    await sql`insert into public.discussions ${sql([
      discussion('test-gone', 'open', { target_type: 'bill', target_id: '119-hr-88001' }),
      discussion('test-stays', 'open', { target_type: null, target_id: null }),
    ] as never)}`;
    await sql`insert into public.follows (user_id, target_type, target_id) values
      (${user}, 'discussion', 'test-gone'), (${user}, 'discussion', 'test-stays'), (${user}, 'bill', '119-hr-88001')`;
    await sql`insert into public.discussion_requests (user_id, target_type, target_id) values (${user}, 'bill', '119-hr-88001')`;

    // Follower counts are for maintainers only.
    const counts = (id: string) =>
      asUser(
        sql,
        id,
        (tx) => tx`select * from public.discussion_follower_counts() where discussion_id like 'test-%' order by 1`,
      );
    expect(await counts(user)).toHaveLength(0);
    expect((await counts(admin)).map((r) => [r.discussion_id, r.followers])).toEqual([
      ['test-gone', 1],
      ['test-stays', 1],
    ]);

    const anon = await asAnon(sql, (tx) => tx`delete from public.discussions where id = 'test-gone'`).catch(
      (e: Error) => e,
    );
    expect(String(anon)).toMatch(/permission denied/);
    await asUser(sql, user, (tx) => tx`delete from public.discussions where id = 'test-gone'`);
    expect(await sql`select 1 from public.discussions where id = 'test-gone'`).toHaveLength(1);

    await asUser(sql, admin, (tx) => tx`delete from public.discussions where id = 'test-gone'`);
    expect(await sql`select 1 from public.discussions where id = 'test-gone'`).toHaveLength(0);
    expect(await sql`select 1 from public.feed_events where dedupe_key = 'discussion_opened:test-gone'`).toHaveLength(
      0,
    );
    const follows = await sql`select target_id from public.follows where user_id = ${user} order by target_id`;
    expect(follows.map((f) => f.target_id)).toEqual(['119-hr-88001', 'test-stays']);
    expect(await sql`select 1 from public.feed_events where dedupe_key = 'discussion_opened:test-stays'`).toHaveLength(
      1,
    );
    // The request was about the bill, so it stays and the bill is waiting again.
    expect(await sql`select 1 from public.discussion_requests where user_id = ${user}`).toHaveLength(1);
  });

  it('can be about an executive order or a Supreme Court decision', async () => {
    const user = await createUser(sql);
    await sql`insert into public.discussions ${sql(discussion('test-eo', 'open', { target_type: 'executive_order', target_id: '2026-20321' }) as never)}`;
    await sql`insert into public.discussions ${sql(discussion('test-scotus', 'open', { target_type: 'scotus_case', target_id: '10000001' }) as never)}`;
    const events =
      await sql`select target_type from public.feed_events where dedupe_key in ('discussion_opened:test-eo', 'discussion_opened:test-scotus') order by target_type`;
    expect(events.map((e) => e.target_type)).toEqual(['executive_order', 'scotus_case']);
    await asUser(
      sql,
      user,
      (tx) =>
        tx`insert into public.discussion_requests (user_id, target_type, target_id) values (${user}, 'scotus_case', '10000002')`,
    );
    const [count] = await asAnon(
      sql,
      (tx) => tx`select public.discussion_request_count('scotus_case', '10000002') as n`,
    );
    expect(count!.n).toBe(1);
  });

  it('takes anonymous requests once per browser, counts them, and never exposes them', async () => {
    const browser = '00000000-0000-4000-8000-000000000001';
    await sql`delete from public.discussion_requests_anon where target_id = '119-hr-77001'`;
    for (let i = 0; i < 2; i++) {
      await asAnon(
        sql,
        (tx) => tx`select public.set_anonymous_discussion_request(${browser}, 'bill', '119-hr-77001', true)`,
      );
    }
    const [mine] = await asAnon(
      sql,
      (tx) => tx`select public.has_anonymous_discussion_request(${browser}, 'bill', '119-hr-77001') as yes`,
    );
    expect(mine!.yes).toBe(true);
    const [count] = await asAnon(sql, (tx) => tx`select public.discussion_request_count('bill', '119-hr-77001') as n`);
    expect(count!.n).toBe(1);
    const read = await asAnon(sql, (tx) => tx`select * from public.discussion_requests_anon`).catch((e: Error) => e);
    expect(String(read)).toMatch(/permission denied/);

    const admin = await createUser(sql);
    await sql`insert into public.admins (user_id) values (${admin})`;
    const summary = await asUser(sql, admin, (tx) => tx`select * from public.discussion_request_summary()`);
    expect(summary.find((r) => r.target_id === '119-hr-77001')).toMatchObject({ requests: 1 });

    await asAnon(
      sql,
      (tx) => tx`select public.set_anonymous_discussion_request(${browser}, 'bill', '119-hr-77001', false)`,
    );
    const [after] = await asAnon(sql, (tx) => tx`select public.discussion_request_count('bill', '119-hr-77001') as n`);
    expect(after!.n).toBe(0);
  });

  it('lets only maintainers clear the requests for an item, and only those they saw', async () => {
    const admin = await createUser(sql);
    await sql`insert into public.admins (user_id, role) values (${admin}, 'admin')`;
    const user = await createUser(sql);
    const target = '119-hr-77002';
    await sql`delete from public.discussion_requests_anon where target_id = ${target}`;
    await sql`insert into public.discussion_requests (user_id, target_type, target_id, created_at)
              values (${user}, 'bill', ${target}, now() - interval '2 hours'), (${user}, 'bill', '119-hr-77003', now())`;
    await sql`insert into public.discussion_requests_anon (client_id, target_type, target_id, created_at)
              values (gen_random_uuid(), 'bill', ${target}, now() - interval '1 hour'), (gen_random_uuid(), 'bill', ${target}, now())`;
    const clear = (tx: typeof sql) =>
      tx`select public.clear_discussion_requests('bill', ${target}, now() - interval '30 minutes') as n`;
    const byUser = await asUser(sql, user, (tx) => clear(tx as never)).catch((e: Error) => e);
    expect(String(byUser)).toMatch(/Only maintainers/);
    const byAnon = await asAnon(sql, (tx) => clear(tx as never)).catch((e: Error) => e);
    expect(String(byAnon)).toMatch(/permission denied/);
    const [cleared] = await asUser(sql, admin, (tx) => clear(tx as never));
    expect(cleared!.n).toBe(2);
    // The one that came after stays, and so does the same person's request for another bill.
    const [left] = await asAnon(sql, (tx) => tx`select public.discussion_request_count('bill', ${target}) as n`);
    expect(left!.n).toBe(1);
    expect(await sql`select 1 from public.discussion_requests where user_id = ${user}`).toHaveLength(1);
  });

  it('keeps requests private but publishes their count', async () => {
    const [a, b, admin] = [await createUser(sql), await createUser(sql), await createUser(sql)];
    await sql`insert into public.admins (user_id) values (${admin})`;
    for (const u of [a, b]) {
      await asUser(
        sql,
        u,
        (tx) =>
          tx`insert into public.discussion_requests (user_id, target_type, target_id) values (${u}, 'bill', '119-hr-1')`,
      );
    }
    const mine = await asUser(sql, a, (tx) => tx`select user_id from public.discussion_requests`);
    expect(mine.map((r) => r.user_id)).toEqual([a]);
    const forged = await asUser(
      sql,
      a,
      (tx) =>
        tx`insert into public.discussion_requests (user_id, target_type, target_id) values (${b}, 'bill', '119-hr-2')`,
    ).catch((e: Error) => e);
    expect(String(forged)).toMatch(/row-level security/);

    const [count] = await asAnon(sql, (tx) => tx`select public.discussion_request_count('bill', '119-hr-1') as n`);
    expect(count!.n).toBe(2);
    const anonRead = await asAnon(sql, (tx) => tx`select * from public.discussion_requests`).catch((e: Error) => e);
    expect(String(anonRead)).toMatch(/permission denied/);

    const summaryForUser = await asUser(sql, a, (tx) => tx`select * from public.discussion_request_summary()`);
    expect(summaryForUser).toHaveLength(0);
    const summary = await asUser(sql, admin, (tx) => tx`select * from public.discussion_request_summary()`);
    expect(summary.find((r) => r.target_id === '119-hr-1')).toMatchObject({ requests: 2 });
  });

  it('gives each profile a random Pol.is id that is not the user id', async () => {
    const [a, b] = [await createUser(sql), await createUser(sql)];
    for (const u of [a, b]) await asUser(sql, u, (tx) => tx`insert into public.profiles (user_id) values (${u})`);
    const rows = await sql`select user_id, polis_xid from public.profiles where user_id in (${a}, ${b})`;
    expect(new Set(rows.map((r) => r.polis_xid)).size).toBe(2);
    for (const r of rows) expect(r.polis_xid).not.toBe(r.user_id);
    // Another user cannot read it.
    const other = await asUser(sql, a, (tx) => tx`select polis_xid from public.profiles where user_id = ${b}`);
    expect(other).toHaveLength(0);
  });
});

describe('prerender views', () => {
  it('include advanced, discussed and followed items and expose ids only', async () => {
    const user = await createUser(sql);
    const bill = (n: number, status: string, title: string) => ({
      id: `119-hr-${n}`,
      congress: 119,
      bill_type: 'hr',
      number: n,
      title,
      status,
    });
    await sql`delete from public.bills where id in ('119-hr-99001', '119-hr-99002', '119-hr-99003', '119-hr-99004')`;
    await sql`insert into public.bills ${sql([
      bill(99001, 'passed_house', 'Advanced bill'),
      bill(99002, 'introduced', 'Discussed bill'),
      bill(99003, 'introduced', 'Followed bill'),
      bill(99004, 'introduced', 'Quiet bill'),
    ] as never)}`;
    await sql`insert into public.discussions ${sql(discussion('test-pr', 'open', { target_type: 'bill', target_id: '119-hr-99002' }) as never)}`;
    await sql`insert into public.follows (user_id, target_type, target_id) values (${user}, 'bill', '119-hr-99003')`;
    await sql`insert into public.local_matters (id, city, matter_id, title) values ('ma-boston-1', 'ma-boston', 1, 'Test matter'),
      ('ma-boston-2', 'ma-boston', 2, 'Quiet matter') on conflict do nothing`;
    await sql`insert into public.follows (user_id, target_type, target_id) values (${user}, 'local_matter', 'ma-boston-1')`;

    const prebuilt = async () =>
      (
        await asAnon(sql, (tx) => tx`select id from public.bills_prerender where id like '119-hr-9900%' order by id`)
      ).map((r) => r.id);
    const prebuiltMatters = async () =>
      (await asAnon(sql, (tx) => tx`select id from public.local_matters_prerender where id like 'ma-boston-_'`)).map(
        (r) => r.id,
      );
    // One follower isn't enough for a prebuilt page (it opens from the fallback page).
    expect(await prebuilt()).toEqual(['119-hr-99001', '119-hr-99002']);
    expect(await prebuiltMatters()).toEqual([]);
    // A second follower is.
    const second = await createUser(sql);
    await sql`insert into public.follows (user_id, target_type, target_id) values (${second}, 'bill', '119-hr-99003'),
      (${second}, 'local_matter', 'ma-boston-1')`;
    expect(await prebuilt()).toEqual(['119-hr-99001', '119-hr-99002', '119-hr-99003']);
    expect(await prebuiltMatters()).toEqual(['ma-boston-1']);
    const bills = await asAnon(
      sql,
      (tx) => tx`select * from public.bills_prerender where id like '119-hr-9900%' order by id`,
    );
    expect(bills[0]).toEqual({ id: '119-hr-99001', congress: 119 });
    // Unfollowing brings it back under the threshold.
    await sql`delete from public.follows where user_id = ${second}`;
    expect(await prebuilt()).toEqual(['119-hr-99001', '119-hr-99002']);
    const [count] =
      await sql`select followers from public.followed_targets where target_type = 'bill' and target_id = '119-hr-99003'`;
    expect(count!.followers).toBe(1);

    // The views run with the caller's rights; follows reach them only as "followed by someone".
    const options = await sql`
      select c.relname, c.reloptions from pg_class c
       where c.relname in ('bills_prerender', 'state_bills_prerender', 'local_matters_prerender') order by 1`;
    expect(options.map((r) => r.reloptions)).toEqual([
      ['security_invoker=true'],
      ['security_invoker=true'],
      ['security_invoker=true'],
    ]);
    await expect(asAnon(sql, (tx) => tx`select * from public.follows`)).rejects.toThrow(/permission denied/);

    // Unfollowing removes the item once nobody follows it.
    await sql`delete from public.follows where user_id = ${user} and target_id = '119-hr-99003'`;
    const after = await asAnon(sql, (tx) => tx`select id from public.bills_prerender where id like '119-hr-9900%'`);
    expect(after.map((r) => r.id)).toEqual(['119-hr-99001', '119-hr-99002']);

    await sql`delete from public.bills where id like '119-hr-9900%'`;
    await sql`delete from public.local_matters where id in ('ma-boston-1', 'ma-boston-2')`;
  });
});
