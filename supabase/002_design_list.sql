-- Design list: what the timed job needs in order to fill "designs" from the CRM.
-- Run once in the project's SQL editor, after 001.

-- A line per run of the job, so a director (or whoever maintains this) can see it is alive.
create table public.sync_runs (
  id       bigint generated always as identity primary key,
  ran_at   timestamptz not null default now(),
  ok       boolean not null,
  summary  jsonb not null default '{}'
);

alter table public.sync_runs enable row level security;

create policy sync_runs_read on public.sync_runs for select to authenticated
  using ((select public.is_director()));

revoke all on public.sync_runs from anon, authenticated;
grant select on public.sync_runs to authenticated;

-- The job runs with no login behind it (the service role). It may fill the design list and
-- write its own run log. It is given nothing on people, days or entries.
grant select, insert, update on public.designs   to service_role;
grant select, insert         on public.sync_runs to service_role;
