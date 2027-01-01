import { afterAll, describe, expect, it } from 'vitest';
import { createUser } from './auth.ts';
import { connect } from './db.ts';

const sql = connect();
afterAll(() => sql.end());

describe('trim_past_congresses', () => {
  it('keeps the history of past bills that moved, and drops it for bills left in committee', async () => {
    await sql`delete from public.bills where congress = 117`;
    await sql`
      insert into public.bills (id, congress, bill_type, number, title, status) values
        ('117-hr-9001', 117, 'hr', 9001, 'A law', 'law'),
        ('117-hr-9002', 117, 'hr', 9002, 'Never left committee', 'in_committee')`;
    await sql`
      insert into public.bill_actions (bill_id, seq, action_date, text) values
        ('117-hr-9001', 1, '2022-01-03', 'Introduced'), ('117-hr-9001', 2, '2022-06-01', 'Became Public Law'),
        ('117-hr-9002', 1, '2022-01-03', 'Introduced')`;
    await sql`select private.trim_past_congresses()`;
    const left = await sql<{ bill_id: string }[]>`
      select bill_id from public.bill_actions where bill_id like '117-%' order by bill_id, seq`;
    expect(left.map((r) => r.bill_id)).toEqual(['117-hr-9001', '117-hr-9001']);
    await sql`delete from public.bills where congress = 117`;
  });

  it('waits two months into a new Congress, then keeps bills people follow, discuss or a committee reported', async () => {
    const ids = [9101, 9102, 9103, 9104, 9105, 9106].map((n) => `119-hr-${n}`);
    const [plain, followed, requested, reported, voted, there] = ids as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    await sql`delete from public.bills where id = any(${ids})`;
    for (const id of ids) {
      await sql`insert into public.bills (id, congress, bill_type, number, title, status)
                values (${id}, 119, 'hr', ${Number(id.split('-')[2])}, 'Test', 'in_committee')`;
      await sql`insert into public.bill_actions (bill_id, seq, action_date, text)
                values (${id}, 1, '2026-01-03', ${id === reported ? 'Ordered to be Reported by Voice Vote.' : 'Introduced'})`;
    }
    const user = await createUser(sql as never);
    await sql`insert into public.follows (user_id, target_type, target_id) values (${user}, 'bill', ${followed})`;
    await sql`insert into public.discussion_requests_anon (client_id, target_type, target_id)
              values (gen_random_uuid(), 'bill', ${requested})`;
    // Followed in Cloudflare, where follows are now kept (migration 093).
    await sql`insert into private.kept_targets (target_type, target_id) values ('bill', ${there}) on conflict do nothing`;
    await sql`insert into public.votes (id, chamber, congress, session, roll_number, bill_id)
              values ('house-119-2-9999', 'house', 119, 2, 9999, ${voted})`;
    const left = async () =>
      (
        await sql<{ bill_id: string }[]>`select bill_id from public.bill_actions where bill_id = any(${ids}) order by 1`
      ).map((r) => r.bill_id);
    try {
      // Inside a transaction, rolled back: the seed's own 119th bills must survive this test.
      await sql
        .begin(async (tx) => {
          await tx`select private.trim_past_congresses('2027-01-05T04:17:00Z')`;
          expect(await tx`select 1 from public.bill_actions where bill_id = ${plain}`).toHaveLength(1);
          await tx`select private.trim_past_congresses('2027-04-05T04:17:00Z')`;
          const after = await tx<{ bill_id: string }[]>`
            select bill_id from public.bill_actions where bill_id = any(${ids}) order by 1`;
          expect(after.map((r) => r.bill_id)).toEqual([followed, requested, reported, voted, there]);
          throw new Error('roll back');
        })
        .catch((error: Error) => {
          if (error.message !== 'roll back') throw error;
        });
      expect(await left()).toEqual(ids);
    } finally {
      await sql`delete from public.votes where id = 'house-119-2-9999'`;
      await sql`delete from public.discussion_requests_anon where target_id = ${requested}`;
      await sql`delete from auth.users where id = ${user}`;
      await sql`delete from public.bills where id = any(${ids})`;
    }
  });
});
