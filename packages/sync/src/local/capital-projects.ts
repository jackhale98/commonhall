/**
 * Storing a city's capital plan (Boston's and Cambridge's syncs): the plan's projects,
 * and what happens to one that leaves it.
 */
import { upsertIfChanged, type Sql } from '../db.ts';
import { keptTargets } from '../kept.ts';

/**
 * Write a whole plan: `rows` replace the city's projects. A project that is no longer in
 * the plan is deleted, unless people discuss it, asked to or follow it (CLAUDE.md rule
 * 5): that one keeps its last figures and gets `left_plan_on`, which the site leaves out
 * of the plan's totals. Returns rows written.
 */
export async function storeCapitalPlan(
  sql: Sql,
  city: string,
  rows: (Record<string, unknown> & { proj_id: string })[],
  today: string,
): Promise<number> {
  let written = 0;
  for (const row of rows)
    if (
      await upsertIfChanged(sql, 'public.capital_projects', ['city', 'proj_id'], { ...row, city, left_plan_on: null })
    )
      written += 1;
  const gone = (
    await sql<{ proj_id: string }[]>`
      select proj_id from public.capital_projects
       where city = ${city} and proj_id <> all(${rows.map((r) => r.proj_id)}::text[])`
  ).map((r) => r.proj_id);
  const kept = await keptTargets(
    sql,
    'capital_project',
    gone.map((id) => `${city}-${id}`),
  );
  const keep = gone.filter((id) => kept.has(`${city}-${id}`));
  const marked = await sql`
    update public.capital_projects set left_plan_on = ${today}
     where city = ${city} and proj_id = any(${keep}::text[]) and left_plan_on is null returning 1`;
  const deleted = await sql`
    delete from public.capital_projects
     where city = ${city} and proj_id = any(${gone.filter((id) => !keep.includes(id))}::text[]) returning 1`;
  return written + marked.length + deleted.length;
}
