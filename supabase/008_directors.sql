-- The directors' page: what it reads, and opening a finished day again.
-- Run once in the project's SQL editor, after 007.
--
-- Nothing here loosens who sees what: the row rules in 001 already let a director read everyone's
-- time and nobody else. These functions only add the sums up, and each refuses anyone who is not
-- a director.

-- One row per design: hours worked on it by everyone, hours of that spent on amendments, and
-- time on a clock the system stopped that the person has not yet confirmed (kept out of "worked").
create or replace function public.director_designs()
returns table (design_id uuid, name text, design_by text, hours_quoted numeric, state text, crm_active boolean,
               finished_on date, worked_seconds bigint, amendments_seconds bigint, unconfirmed_seconds bigint)
language plpgsql security invoker set search_path = ''
as $$
begin
  if not public.is_director() then
    raise exception 'Directors only';
  end if;
  return query
  select g.id, g.name, g.design_by, g.hours_quoted, g.state, g.crm_active, g.finished_on,
         coalesce(floor(extract(epoch from sum(t.len) filter (where not t.unconfirmed))), 0)::bigint,
         coalesce(floor(extract(epoch from sum(t.len) filter (where not t.unconfirmed and t.kind = 'amendments'))), 0)::bigint,
         coalesce(floor(extract(epoch from sum(t.len) filter (where t.unconfirmed))), 0)::bigint
  from public.designs g
  left join (select e.design_id, e.kind, coalesce(e.ended_at, clock_timestamp()) - e.started_at as len,
                    (e.force_stopped and e.end_confirmed_at is null) as unconfirmed
             from public.entries e where e.design_id is not null) t on t.design_id = g.id
  group by g.id;
end
$$;

-- One row per person for the days from p_from to p_to: time on designs, non-billable time, time
-- filled in afterwards, and how many of their days were not finished on the day itself.
create or replace function public.director_people(p_from date, p_to date)
returns table (person_id uuid, name text, design_seconds bigint, other_seconds bigint, filled_seconds bigint,
               unconfirmed_seconds bigint, days bigint, days_not_closed_on_the_day bigint, days_clock_left_running bigint)
language plpgsql security invoker set search_path = ''
as $$
begin
  if not public.is_director() then
    raise exception 'Directors only';
  end if;
  return query
  with d as (
    select x.id, x.person_id,
           (x.closed_next_day or (x.closed_at is null and x.day < public.london_today())) as late,
           x.clock_left_running
    from public.days x where x.day between p_from and p_to
  ),
  t as (
    select d.person_id, e.design_id is not null as on_design, e.how,
           (e.force_stopped and e.end_confirmed_at is null) as unconfirmed,
           coalesce(e.ended_at, clock_timestamp()) - e.started_at as len
    from d join public.entries e on e.day_id = d.id
  ),
  sums as (
    select t.person_id,
           coalesce(floor(extract(epoch from sum(t.len) filter (where t.on_design and not t.unconfirmed))), 0)::bigint as design_seconds,
           coalesce(floor(extract(epoch from sum(t.len) filter (where not t.on_design and not t.unconfirmed))), 0)::bigint as other_seconds,
           coalesce(floor(extract(epoch from sum(t.len) filter (where t.how = 'filled_in_after'))), 0)::bigint as filled_seconds,
           coalesce(floor(extract(epoch from sum(t.len) filter (where t.unconfirmed))), 0)::bigint as unconfirmed_seconds
    from t group by t.person_id
  ),
  counts as (
    select d.person_id, count(*) as days, count(*) filter (where d.late) as late,
           count(*) filter (where d.clock_left_running) as left_running
    from d group by d.person_id
  )
  select p.id, p.name, coalesce(s.design_seconds, 0), coalesce(s.other_seconds, 0), coalesce(s.filled_seconds, 0),
         coalesce(s.unconfirmed_seconds, 0), c.days, c.late, c.left_running
  from counts c
  join public.people p on p.id = c.person_id
  left join sums s on s.person_id = c.person_id
  order by p.name;
end
$$;

-- Open a finished day again (pressed "Close my day" by mistake, or a correction that needs the
-- person to add time). If the day is before today, that person is asked to finish it again before
-- they can start a clock.
create or replace function public.reopen_day(p_day uuid)
returns public.days
language plpgsql security invoker set search_path = ''
as $$
declare
  d public.days;
begin
  if not public.is_director() then
    raise exception 'Directors only';
  end if;
  update public.days set closed_at = null, finished_at = null, closed_next_day = false
  where id = p_day and closed_at is not null
  returning * into d;
  if d.id is null then
    raise exception 'That day is not finished, so there is nothing to open';
  end if;
  return d;
end
$$;

revoke all on function public.director_designs()            from public, anon;
revoke all on function public.director_people(date, date)   from public, anon;
revoke all on function public.reopen_day(uuid)              from public, anon;
grant execute on function public.director_designs()          to authenticated;
grant execute on function public.director_people(date, date) to authenticated;
grant execute on function public.reopen_day(uuid)            to authenticated;
