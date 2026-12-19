-- The day: the 16:30 stop, the gap rule, Finish day and the next-morning check.
-- Run once in the project's SQL editor, after 005.
--
-- Decided by Neal 18/12/26:
--   * a stretch of more than 10 minutes with no clock must be explained before a day can be finished;
--   * a clock left running is stopped at 16:30, a plain stop, and the day is flagged;
--   * a day that was left open must be finished by that person before they can start the next day.

-- The one number for every gap rule.
create or replace function public.gap_limit() returns interval
language sql immutable set search_path = ''
as $$ select interval '10 minutes' $$;

-- When a person has said when a clock the system stopped for them really ended.
alter table public.entries add column if not exists end_confirmed_at timestamptz;

-- ---------------------------------------------------------------------------------------------
-- The guard on days, replaced: same rules as 001, plus the gap rule and the open-day rule.
-- ---------------------------------------------------------------------------------------------

create or replace function public.days_guard() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  last_end timestamptz;
  gap_from timestamptz;
begin
  if uid is null then
    return new;
  end if;

  -- a director correcting someone else's day, or any closed day
  if public.is_director() and (new.person_id <> uid or (tg_op = 'UPDATE' and old.closed_at is not null)) then
    return new;
  end if;

  if new.person_id <> uid then
    raise exception 'You can only start or finish your own day';
  end if;

  if tg_op = 'INSERT' then
    if new.day <> public.london_today() then
      raise exception 'A day can only be started on the day itself';
    end if;
    if abs(extract(epoch from (new.started_at - now()))) > 120 then
      raise exception 'A day starts when you press start';
    end if;
    if new.closed_at is not null or new.finished_at is not null then
      raise exception 'A new day starts open';
    end if;
    if exists (select 1 from public.days d
               where d.person_id = uid and d.day < new.day and d.closed_at is null) then
      raise exception 'An earlier day was left open. Say when you finished it first';
    end if;
    return new;
  end if;

  if old.closed_at is not null then
    raise exception 'That day is closed. Only a director can change it';
  end if;
  if new.person_id <> old.person_id or new.day <> old.day or new.started_at <> old.started_at then
    raise exception 'The start of a day cannot be changed';
  end if;
  if new.closed_at is not null then
    if new.finished_at is null then
      raise exception 'A closed day needs a finish time';
    end if;
    if new.finished_at > now() + interval '2 minutes' then
      raise exception 'The finish time cannot be in the future';
    end if;
    if (new.finished_at at time zone 'Europe/London')::date <> new.day then
      raise exception 'The finish time must be on the day itself';
    end if;
    if exists (select 1 from public.entries e where e.day_id = new.id and e.ended_at is null) then
      raise exception 'Stop the running clock before closing the day';
    end if;

    select max(e.ended_at) into last_end from public.entries e where e.day_id = new.id;
    if last_end is not null then
      if new.finished_at < last_end - interval '1 second' then
        raise exception 'You had a clock running until %',
          to_char(last_end at time zone 'Europe/London', 'HH24:MI');
      end if;
      select s.prev_end into gap_from
      from (select e.started_at, lag(e.ended_at) over (order by e.started_at) as prev_end
            from public.entries e where e.day_id = new.id) s
      where s.prev_end is not null and s.started_at - s.prev_end > public.gap_limit()
      order by s.prev_end limit 1;
      if gap_from is null and new.finished_at - last_end > public.gap_limit() then
        gap_from := last_end;
      end if;
      if gap_from is not null then
        raise exception 'There is time with no clock from %. Say what it was first',
          to_char(gap_from at time zone 'Europe/London', 'HH24:MI');
      end if;
    end if;

    new.closed_at := now();
    new.closed_next_day := (public.london_today() > new.day);
  end if;
  return new;
end
$$;

-- ---------------------------------------------------------------------------------------------
-- A clock left running. Run by the timer every ten minutes; it does nothing unless a clock is due.
--   started before 16:30  -> stopped at 16:30 that day
--   started 16:30 or later (someone carried on, then forgot again) -> stopped at the end of that day
-- The stretch is marked, the day is flagged, and the person confirms the real time next morning.
-- ---------------------------------------------------------------------------------------------

create or replace function public.force_stop_due() returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  n integer;
begin
  with due as (
    select e.id, e.day_id,
           case when (e.started_at at time zone 'Europe/London')::time < time '16:30'
                then ((e.started_at at time zone 'Europe/London')::date + time '16:30') at time zone 'Europe/London'
                else ((e.started_at at time zone 'Europe/London')::date + time '23:59:59') at time zone 'Europe/London'
           end as cutoff
    from public.entries e
    where e.ended_at is null
  ),
  stopped as (
    update public.entries e
    set ended_at = due.cutoff, force_stopped = true
    from due
    where e.id = due.id and now() >= due.cutoff
    returning e.day_id
  ),
  flagged as (
    update public.days d set clock_left_running = true
    where d.id in (select day_id from stopped)
    returning 1
  )
  select count(*) into n from stopped;
  return n;
end
$$;

-- ---------------------------------------------------------------------------------------------
-- What the screen calls
-- ---------------------------------------------------------------------------------------------

-- Start a clock (replaces 005's). New here: if a clock was stopped for you earlier today and you
-- press start again, you were plainly still there, so that stop stands as it is.
create or replace function public.clock_start(p_design uuid, p_kind text, p_note text default null)
returns public.entries
language plpgsql security invoker set search_path = ''
as $$
declare
  uid   uuid := (select auth.uid());
  today date := public.london_today();
  t     timestamptz := clock_timestamp();
  d_id  uuid;
  e     public.entries;
begin
  if uid is null then
    raise exception 'You are not logged in';
  end if;
  if p_design is not null
     and not exists (select 1 from public.designs g where g.id = p_design and g.crm_active) then
    raise exception 'That design is not open in the CRM any more';
  end if;

  select id into d_id from public.days where person_id = uid and day = today;
  if d_id is null then
    insert into public.days (person_id, day) values (uid, today) returning id into d_id;
  end if;

  update public.entries set ended_at = t where person_id = uid and ended_at is null;
  update public.entries set end_confirmed_at = t
  where person_id = uid and day_id = d_id and force_stopped and end_confirmed_at is null;

  insert into public.entries (person_id, day_id, design_id, kind, note, started_at, how)
  values (uid, d_id, p_design, p_kind, nullif(btrim(coalesce(p_note, '')), ''), t, 'clocked')
  returning * into e;
  return e;
end
$$;

-- Say what a stretch with no clock was. The stretch must sit inside one of your own open days
-- and must not overlap anything already recorded; the rules in 001 check both.
create or replace function public.fill_gap(p_day uuid, p_from timestamptz, p_to timestamptz,
                                           p_design uuid, p_kind text, p_note text default null)
returns public.entries
language plpgsql security invoker set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  e   public.entries;
begin
  if uid is null then
    raise exception 'You are not logged in';
  end if;
  if not exists (select 1 from public.days d where d.id = p_day and d.person_id = uid) then
    raise exception 'That is not one of your days';
  end if;
  if exists (select 1 from public.days d where d.id = p_day
             and ((p_from at time zone 'Europe/London')::date <> d.day
               or (p_to at time zone 'Europe/London')::date <> d.day)) then
    raise exception 'That time is not on the day itself';
  end if;
  if p_design is not null and not exists (select 1 from public.designs g where g.id = p_design) then
    raise exception 'That design is not on the list';
  end if;
  insert into public.entries (person_id, day_id, design_id, kind, note, started_at, ended_at, how)
  values (uid, p_day, p_design, p_kind, nullif(btrim(coalesce(p_note, '')), ''), p_from, p_to, 'filled_in_after')
  returning * into e;
  return e;
end
$$;

-- Finish a day.
--   * No time given: the day ends now, and a clock still running today is stopped now.
--   * A time given: the day ends then (a day finished the next morning).
--   * If the day's last clock was stopped by the system and never confirmed, a time MUST be given,
--     no later than that stop. The one answer ends both the clock and the day.
create or replace function public.finish_day(p_day uuid, p_finished timestamptz default null)
returns public.days
language plpgsql security invoker set search_path = ''
as $$
declare
  uid   uuid := (select auth.uid());
  d     public.days;
  last  public.entries;
  t     timestamptz;
  left_running boolean := false;
begin
  if uid is null then
    raise exception 'You are not logged in';
  end if;
  select * into d from public.days where id = p_day and person_id = uid;
  if d.id is null then
    raise exception 'That is not one of your days';
  end if;
  if d.closed_at is not null then
    raise exception 'That day is already finished';
  end if;

  if d.day = public.london_today() then
    update public.entries set ended_at = clock_timestamp()
    where person_id = uid and day_id = d.id and ended_at is null;
  end if;

  select e.* into last from public.entries e where e.day_id = d.id order by e.started_at desc limit 1;

  if last.id is not null
     and (last.ended_at is null or (last.force_stopped and last.end_confirmed_at is null)) then
    if p_finished is null then
      raise exception 'Say when you finished';
    end if;
    if p_finished <= last.started_at then
      raise exception 'That clock started at %. Give a time after that',
        to_char(last.started_at at time zone 'Europe/London', 'HH24:MI');
    end if;
    if last.ended_at is not null and p_finished > last.ended_at then
      raise exception 'That clock was stopped at %. Give a time up to then',
        to_char(last.ended_at at time zone 'Europe/London', 'HH24:MI');
    end if;
    update public.entries set ended_at = p_finished, end_confirmed_at = clock_timestamp() where id = last.id;
    left_running := true;
  end if;

  t := coalesce(p_finished, clock_timestamp());
  update public.days
  set finished_at = t, closed_at = clock_timestamp(), clock_left_running = clock_left_running or left_running
  where id = d.id
  returning * into d;
  return d;
end
$$;

-- Everything the screen needs (replaces 005's). New: the gap limit, and "stale": the earliest
-- day of yours before today that was never finished, with its entries.
create or replace function public.my_clock() returns jsonb
language sql security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'now',    clock_timestamp(),
    'today',  public.london_today(),
    'gap_seconds', extract(epoch from public.gap_limit())::int,
    'person', (select jsonb_build_object('id', p.id, 'name', p.name, 'is_director', p.is_director,
                                         'crm_names', p.crm_names)
               from public.people p where p.id = (select auth.uid())),
    'day',    (select to_jsonb(d) from public.days d
               where d.person_id = (select auth.uid()) and d.day = public.london_today()),
    'running', (select to_jsonb(e) from public.entries e
                where e.person_id = (select auth.uid()) and e.ended_at is null),
    'entries', (select coalesce(jsonb_agg(to_jsonb(e) order by e.started_at), '[]'::jsonb)
                from public.entries e
                join public.days d on d.id = e.day_id
                where e.person_id = (select auth.uid()) and d.day = public.london_today()),
    'stale',  (select jsonb_build_object(
                 'day', to_jsonb(d),
                 'entries', (select coalesce(jsonb_agg(to_jsonb(e) order by e.started_at), '[]'::jsonb)
                             from public.entries e where e.day_id = d.id))
               from public.days d
               where d.person_id = (select auth.uid()) and d.day < public.london_today() and d.closed_at is null
               order by d.day limit 1)
  );
$$;

-- Time worked on each design (replaces 005's). A stretch the system stopped is left out until
-- the person has said when they really finished (Claude's suggestion, put to Neal 19/12/26).
create or replace function public.design_totals()
returns table (design_id uuid, worked_seconds bigint)
language sql security definer set search_path = ''
as $$
  select e.design_id,
         floor(extract(epoch from sum(coalesce(e.ended_at, clock_timestamp()) - e.started_at)))::bigint
  from public.entries e
  where e.design_id is not null
    and not (e.force_stopped and e.end_confirmed_at is null)
  group by e.design_id;
$$;

revoke all on function public.gap_limit()      from public, anon;
revoke all on function public.force_stop_due() from public, anon, authenticated;
revoke all on function public.fill_gap(uuid, timestamptz, timestamptz, uuid, text, text) from public, anon;
revoke all on function public.finish_day(uuid, timestamptz) from public, anon;
grant execute on function public.gap_limit() to authenticated;
grant execute on function public.fill_gap(uuid, timestamptz, timestamptz, uuid, text, text) to authenticated;
grant execute on function public.finish_day(uuid, timestamptz) to authenticated;

-- The timer for clocks left running: every ten minutes, all day.
select cron.schedule('force-stop-clocks', '*/10 * * * *', $job$ select public.force_stop_due(); $job$);
