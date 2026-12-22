-- Capital projects that leave the city's plan (docs/decisions.md): the weekly and daily
-- syncs deleted a project as soon as a new plan left it out, even while people were
-- discussing it (CLAUDE.md rule 5). Those are now kept, with the day they were first
-- missing, so the site can say so and leave them out of the plan's totals. A project
-- nobody discusses, asked to discuss or follows is still deleted.
--
-- Adds one nullable column; no rows are rewritten and no upstream requests follow.
alter table public.capital_projects add column if not exists left_plan_on date;

comment on column public.capital_projects.left_plan_on is
  'The day the project was first missing from the city''s plan, for projects kept because people discuss them; null while it is in the plan.';
