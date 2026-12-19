-- What the Finance base copy reads: totals only, never a single time entry.
-- Run once in the project's SQL editor, after 008.
--
-- Two read routes, each already added up, so the rules about what counts live here and nowhere else:
--   report_designs()      one row per design: hours quoted, worked, left
--   report_weeks(p_from)  one row per person per week: hours on the clock, on designs, non-billable
-- Only a director or a "report reader" can call them. A report reader is a login with NO row in
-- "people": the row rules in 001 give it no days and no entries, and it cannot write anything.
-- No pay and no rates: hours only.

-- Logins that may read the report routes. Added by hand in the SQL editor; the page cannot touch it.
create table if not exists public.report_readers (
  user_id     uuid primary key,
  note        text,
  created_at  timestamptz not null default now()
);
alter table public.report_readers enable row level security;
revoke all on public.report_readers from public, anon, authenticated;

create or replace function public.can_read_reports() returns boolean
language sql stable security definer set search_path = ''
as $$
  select public.is_director()
      or exists (select 1 from public.report_readers r where r.user_id = (select auth.uid()))
$$;

-- One row per design. "Worked" is everyone's time on it. Time on a clock the system stopped at
-- 16:30 that the person has not yet confirmed is kept out of "worked" and shown on its own.
-- A clock that is running now counts up to this moment.
create or replace function public.report_designs()
returns table (crm_card_id text, design text, design_by text, state text, finished_on date,
               hours_quoted numeric, hours_worked numeric, amendment_hours numeric, hours_not_confirmed numeric,
               hours_left numeric, updated timestamptz)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.can_read_reports() then
    raise exception 'Reports only';
  end if;
  return query
  with t as (
    select e.design_id, e.kind,
           extract(epoch from coalesce(e.ended_at, clock_timestamp()) - e.started_at) as secs,
           (e.force_stopped and e.end_confirmed_at is null) as unconfirmed
    from public.entries e where e.design_id is not null
  ),
  s as (
    select g.id,
           round((coalesce(sum(t.secs) filter (where not t.unconfirmed), 0) / 3600)::numeric, 2) as worked,
           round((coalesce(sum(t.secs) filter (where not t.unconfirmed and t.kind = 'amendments'), 0) / 3600)::numeric, 2) as amendments,
           round((coalesce(sum(t.secs) filter (where t.unconfirmed), 0) / 3600)::numeric, 2) as unconfirmed
    from public.designs g left join t on t.design_id = g.id
    group by g.id
  )
  select g.crm_card_id, g.name, g.design_by,
         case g.state when 'open' then 'Active' when 'finished' then 'Finished' else 'Stopped' end,
         g.finished_on, g.hours_quoted, s.worked, s.amendments, s.unconfirmed,
         g.hours_quoted - s.worked, now()
  from public.designs g join s on s.id = g.id
  order by g.name;
end
$$;

-- One row per person per week (Monday to Sunday), for every week from the one holding p_from up to
-- today. Left empty, p_from is five weeks ago.
--   hours_on_the_clock  each finished day from its first press to "Finish day", added up. Breaks
--                       are inside it (lunch is paid). A day not yet finished is NOT in it; it is
--                       counted in days_not_finished instead, so an unfinished week can be told apart.
--   hours_on_designs / hours_non_billable   the entries, split by whether they are on a design.
--                       Breaks are in non-billable. Unconfirmed stopped time is in neither.
create or replace function public.report_weeks(p_from date default null)
returns table (key text, person text, week_starting date, hours_on_the_clock numeric, hours_on_designs numeric,
               hours_non_billable numeric, hours_filled_in_afterwards numeric, hours_not_confirmed numeric,
               days_worked bigint, days_not_finished bigint, days_not_closed_on_the_day bigint, updated timestamptz)
language plpgsql stable security definer set search_path = ''
as $$
declare
  first_day date := date_trunc('week', coalesce(p_from, public.london_today() - 35))::date;
begin
  if not public.can_read_reports() then
    raise exception 'Reports only';
  end if;
  return query
  with d as (
    select x.id, x.person_id, date_trunc('week', x.day)::date as wk,
           extract(epoch from x.finished_at - x.started_at) as day_secs,
           (x.finished_at is null) as not_finished,
           (x.closed_next_day or (x.closed_at is null and x.day < public.london_today())) as late
    from public.days x where x.day >= first_day
  ),
  dd as (
    select d.person_id, d.wk,
           round((coalesce(sum(d.day_secs), 0) / 3600)::numeric, 2) as on_clock,
           count(*) as days, count(*) filter (where d.not_finished) as not_finished,
           count(*) filter (where d.late) as late
    from d group by d.person_id, d.wk
  ),
  t as (
    select d.person_id, d.wk, e.design_id is not null as on_design, e.how,
           (e.force_stopped and e.end_confirmed_at is null) as unconfirmed,
           extract(epoch from coalesce(e.ended_at, clock_timestamp()) - e.started_at) as secs
    from d join public.entries e on e.day_id = d.id
  ),
  tt as (
    select t.person_id, t.wk,
           round((coalesce(sum(t.secs) filter (where t.on_design and not t.unconfirmed), 0) / 3600)::numeric, 2) as designs,
           round((coalesce(sum(t.secs) filter (where not t.on_design and not t.unconfirmed), 0) / 3600)::numeric, 2) as other,
           round((coalesce(sum(t.secs) filter (where t.how = 'filled_in_after'), 0) / 3600)::numeric, 2) as filled,
           round((coalesce(sum(t.secs) filter (where t.unconfirmed), 0) / 3600)::numeric, 2) as unconfirmed
    from t group by t.person_id, t.wk
  )
  select p.name || ' ' || to_char(dd.wk, 'YYYY-MM-DD'), p.name, dd.wk, dd.on_clock,
         coalesce(tt.designs, 0), coalesce(tt.other, 0), coalesce(tt.filled, 0), coalesce(tt.unconfirmed, 0),
         dd.days, dd.not_finished, dd.late, now()
  from dd
  join public.people p on p.id = dd.person_id
  left join tt on tt.person_id = dd.person_id and tt.wk = dd.wk
  order by dd.wk, p.name;
end
$$;

revoke all on function public.can_read_reports()   from public, anon;
revoke all on function public.report_designs()     from public, anon;
revoke all on function public.report_weeks(date)   from public, anon;
grant execute on function public.can_read_reports() to authenticated;
grant execute on function public.report_designs()   to authenticated;
grant execute on function public.report_weeks(date) to authenticated;
