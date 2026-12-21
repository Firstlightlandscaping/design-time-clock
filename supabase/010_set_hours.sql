-- Set hours: the clock is told each person's working days and hours, so it knows when somebody
-- should have been on it. Run once in the project's SQL editor, after 009.
--
-- Decided by Neal 21/12/26:
--   * a working day with no clock at all has to be answered before the next clock can start;
--   * a day shorter than the person's hours has to be explained before it can be finished:
--     either the missing time is added, or the person says why they were not working;
--   * the directors can see, the same morning, who has no clock running.
-- Who works which days is set by a private script (it names staff). A person with no set hours
-- (the directors) is not asked any of this.
--
-- Nothing here holds a wage or a pay rate: only days of the week and a number of hours.

-- How much shorter than the set hours a day may be before it has to be explained.
-- (Claude's number, put to Neal 21/12/26.)
create or replace function public.short_limit() returns interval
language sql immutable set search_path = ''
as $$ select interval '15 minutes' $$;

-- ---------------------------------------------------------------------------------------------
-- What the clock is told
-- ---------------------------------------------------------------------------------------------

alter table public.people
  add column if not exists work_days   smallint[],     -- 1 = Monday ... 7 = Sunday
  add column if not exists day_hours   numeric(4,2),   -- hours in a working day, paid lunch included
  add column if not exists usual_start time,           -- used only for the morning reminder
  add column if not exists hours_from  date;           -- the set hours count from this day on

alter table public.people drop constraint if exists people_set_hours;
alter table public.people add constraint people_set_hours check (
  (day_hours is null and work_days is null)
  or (day_hours > 0 and day_hours <= 12 and work_days is not null and cardinality(work_days) > 0
      and work_days <@ array[1, 2, 3, 4, 5, 6, 7]::smallint[]
      and usual_start is not null and hours_from is not null));

-- Days nobody is expected in: the bank holidays in England, to the end of 2028. More can be added
-- here by hand (a Christmas shutdown, say). A day in this list is never "missed" and never "short".
create table if not exists public.closed_days (
  day   date primary key,
  what  text not null
);
insert into public.closed_days (day, what) values
  ('2026-12-25', 'Christmas Day'), ('2026-12-28', 'Boxing Day (substitute day)'),
  ('2027-01-01', 'New Year''s Day'), ('2027-03-26', 'Good Friday'), ('2027-03-29', 'Easter Monday'),
  ('2027-05-03', 'Early May bank holiday'), ('2027-05-31', 'Spring bank holiday'),
  ('2027-08-30', 'Summer bank holiday'), ('2027-12-27', 'Christmas Day (substitute day)'),
  ('2027-12-28', 'Boxing Day (substitute day)'),
  ('2028-01-03', 'New Year''s Day (substitute day)'), ('2028-04-14', 'Good Friday'), ('2028-04-17', 'Easter Monday'),
  ('2028-05-01', 'Early May bank holiday'), ('2028-05-29', 'Spring bank holiday'),
  ('2028-08-28', 'Summer bank holiday'), ('2028-12-25', 'Christmas Day'), ('2028-12-26', 'Boxing Day')
on conflict (day) do nothing;

-- A working day somebody was not at work: what they (or a director) said it was.
create table if not exists public.days_off (
  person_id  uuid not null references public.people (id),
  day        date not null,
  reason     text not null check (reason in ('holiday', 'sick', 'other')),
  note       text,
  said_by    uuid not null,
  said_at    timestamptz not null default now(),
  primary key (person_id, day),
  check (reason <> 'other' or length(btrim(coalesce(note, ''))) >= 2)
);

-- A day: was it opened afterwards (a working day with no clock, filled in later), and if it was
-- shorter than the person's hours, why.
alter table public.days
  add column if not exists opened_after boolean not null default false,
  add column if not exists short_reason text check (short_reason in ('holiday', 'sick', 'appointment', 'other')),
  add column if not exists short_note   text;

alter table public.days drop constraint if exists days_short_other_says_what;
alter table public.days add constraint days_short_other_says_what
  check (short_reason is distinct from 'other' or length(btrim(coalesce(short_note, ''))) >= 2);

alter table public.closed_days enable row level security;
alter table public.days_off    enable row level security;

drop policy if exists closed_days_read on public.closed_days;
create policy closed_days_read on public.closed_days for select to authenticated using (true);

-- your own days off, or everyone's for a director. They are written only by the functions below.
drop policy if exists days_off_read on public.days_off;
create policy days_off_read on public.days_off for select to authenticated
  using (person_id = (select auth.uid()) or (select public.is_director()));

revoke all on public.closed_days, public.days_off from anon, authenticated;
grant select on public.closed_days to authenticated;
grant select on public.days_off    to authenticated;

-- ---------------------------------------------------------------------------------------------
-- The two questions everything else asks
-- ---------------------------------------------------------------------------------------------

-- How many seconds this person is expected to work on this day; nothing if it is not one of
-- their working days. Answers only about yourself, unless a director or a timed job is asking.
create or replace function public.expected_seconds(p_person uuid, p_day date) returns integer
language sql stable security definer set search_path = ''
as $$
  select (p.day_hours * 3600)::integer
  from public.people p
  where p.id = p_person and p.active and p.day_hours is not null
    and p_day >= p.hours_from
    and extract(isodow from p_day)::int = any (p.work_days)
    and not exists (select 1 from public.closed_days c where c.day = p_day)
    and ((select auth.uid()) is null or p_person = (select auth.uid()) or public.is_director())
$$;

-- This person's working days, up to yesterday, that have no clock and no answer. It starts
-- counting the day after their first day on the clock, so nobody is asked about days before
-- they were given it. Same rule on who may ask.
create or replace function public.missed_days(p_person uuid) returns setof date
language sql stable security definer set search_path = ''
as $$
  select g.d::date
  from public.people p
  cross join lateral (select min(x.day) as first_day from public.days x where x.person_id = p.id) f
  cross join lateral generate_series(greatest(p.hours_from, f.first_day)::timestamp,
                                     (public.london_today() - 1)::timestamp, interval '1 day') as g (d)
  where p.id = p_person and p.active and p.day_hours is not null and f.first_day is not null
    and ((select auth.uid()) is null or p_person = (select auth.uid()) or public.is_director())
    and extract(isodow from g.d)::int = any (p.work_days)
    and not exists (select 1 from public.closed_days c where c.day = g.d::date)
    and not exists (select 1 from public.days x where x.person_id = p.id and x.day = g.d::date)
    and not exists (select 1 from public.days_off o where o.person_id = p.id and o.day = g.d::date)
  order by 1
$$;

-- ---------------------------------------------------------------------------------------------
-- The guard on days, replaced: the rules of 006, plus
--   * today cannot be started while an earlier working day has no clock and no answer;
--   * such a day can be opened afterwards by the person themself, and is marked;
--   * the start of an open day can be moved earlier, so time before the first press can be
--     added; that time then has to be explained like any other gap. It can be moved back again,
--     but never past the day's first clock;
--   * the time between the start of the day and its first clock counts as a gap;
--   * a day shorter than the person's hours needs a reason before it can be finished.
-- ---------------------------------------------------------------------------------------------

create or replace function public.days_guard() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  last_end timestamptz;
  gap_from timestamptz;
  first_start timestamptz;
  expected integer;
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
    if new.closed_at is not null or new.finished_at is not null then
      raise exception 'A new day starts open';
    end if;
    new.short_reason := null;
    new.short_note := null;

    if new.day = public.london_today() then
      if abs(extract(epoch from (new.started_at - now()))) > 120 then
        raise exception 'A day starts when you press start';
      end if;
      if exists (select 1 from public.days d
                 where d.person_id = uid and d.day < new.day and d.closed_at is null) then
        raise exception 'An earlier day was left open. Say when you finished it first';
      end if;
      if exists (select 1 from public.missed_days(uid)) then
        raise exception 'A working day has no clock. Say what it was first';
      end if;
      new.opened_after := false;
      return new;
    end if;

    -- a working day with no clock, opened afterwards
    if not exists (select 1 from public.missed_days(uid) as m (d) where m.d = new.day) then
      raise exception 'A day can only be started on the day itself';
    end if;
    if (new.started_at at time zone 'Europe/London')::date <> new.day then
      raise exception 'The start time must be on the day itself';
    end if;
    new.opened_after := true;
    return new;
  end if;

  if old.closed_at is not null then
    raise exception 'That day is closed. Only a director can change it';
  end if;
  if new.person_id <> old.person_id or new.day <> old.day then
    raise exception 'A day cannot be moved to another person or date';
  end if;
  new.opened_after := old.opened_after;
  if new.started_at <> old.started_at then
    if (new.started_at at time zone 'Europe/London')::date <> new.day then
      raise exception 'The start time must be on the day itself';
    end if;
    if new.started_at > now() + interval '2 minutes' then
      raise exception 'The start time cannot be in the future';
    end if;
    select min(e.started_at) into first_start from public.entries e where e.day_id = new.id;
    if new.started_at > old.started_at and new.started_at > coalesce(first_start, new.started_at) then
      raise exception 'The start of a day cannot be after its first clock';
    end if;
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
    if last_end is not null and new.finished_at < last_end - interval '1 second' then
      raise exception 'You had a clock running until %',
        to_char(last_end at time zone 'Europe/London', 'HH24:MI');
    end if;

    -- every stretch with no clock, from the start of the day to its finish
    select s.prev_end into gap_from
    from (select e.started_at,
                 coalesce(lag(e.ended_at) over (order by e.started_at), new.started_at) as prev_end
          from public.entries e where e.day_id = new.id) s
    where s.started_at - s.prev_end > public.gap_limit()
    order by s.started_at limit 1;
    if gap_from is null and new.finished_at - coalesce(last_end, new.started_at) > public.gap_limit() then
      gap_from := coalesce(last_end, new.started_at);
    end if;
    if gap_from is not null then
      raise exception 'There is time with no clock from %. Say what it was first',
        to_char(gap_from at time zone 'Europe/London', 'HH24:MI');
    end if;

    -- shorter than the person's hours: the time is added, or there is a reason
    expected := public.expected_seconds(new.person_id, new.day);
    if expected is not null
       and extract(epoch from (new.finished_at - new.started_at)) < expected - extract(epoch from public.short_limit()) then
      if new.short_reason is null then
        raise exception 'That day is shorter than your hours. Add the time or say why first';
      end if;
    else
      new.short_reason := null;
      new.short_note := null;
    end if;

    new.closed_at := now();
    new.closed_next_day := (public.london_today() > new.day);
  end if;
  return new;
end
$$;

-- ---------------------------------------------------------------------------------------------
-- What the designer's screen calls
-- ---------------------------------------------------------------------------------------------

-- A working day with no clock: "I was not at work". With p_all, the same answer goes on every
-- working day that is still waiting for one (back from two weeks' holiday). Returns how many.
create or replace function public.day_off(p_day date, p_reason text, p_note text default null,
                                          p_all boolean default false)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  n integer;
begin
  if uid is null then
    raise exception 'You are not logged in';
  end if;
  if not exists (select 1 from public.missed_days(uid) as m (d) where m.d = p_day) then
    raise exception 'That is not a working day waiting for an answer';
  end if;
  insert into public.days_off (person_id, day, reason, note, said_by)
  select uid, m.d, p_reason, nullif(btrim(coalesce(p_note, '')), ''), uid
  from public.missed_days(uid) as m (d)
  where p_all or m.d = p_day;
  get diagnostics n = row_count;
  return n;
end
$$;

-- A working day with no clock: "I worked". Opens that day from the time given; the person then
-- says when they finished and what the time was, exactly as for a day that was left open.
create or replace function public.open_missed_day(p_day date, p_start timestamptz)
returns public.days
language plpgsql security invoker set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  d   public.days;
begin
  if uid is null then
    raise exception 'You are not logged in';
  end if;
  insert into public.days (person_id, day, started_at) values (uid, p_day, p_start) returning * into d;
  return d;
end
$$;

-- Pressed "I worked" by mistake: take the day away again, as long as nothing has been put on it.
-- The person is then asked about that day again.
create or replace function public.unopen_missed_day(p_day uuid) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
begin
  if uid is null then
    raise exception 'You are not logged in';
  end if;
  delete from public.days d
  where d.id = p_day and d.person_id = uid and d.opened_after and d.closed_at is null
    and not exists (select 1 from public.entries e where e.day_id = d.id);
  if not found then
    raise exception 'That day already has time on it';
  end if;
end
$$;

-- "I started before my first press": move the start of one of your own open days earlier (or
-- back again, as far as the day's first clock).
create or replace function public.start_earlier(p_day uuid, p_start timestamptz)
returns public.days
language plpgsql security invoker set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  d   public.days;
begin
  if uid is null then
    raise exception 'You are not logged in';
  end if;
  update public.days set started_at = p_start
  where id = p_day and person_id = uid and closed_at is null
  returning * into d;
  if d.id is null then
    raise exception 'That is not one of your open days';
  end if;
  return d;
end
$$;

-- Why one of your own open days is shorter than your hours.
create or replace function public.say_short(p_day uuid, p_reason text, p_note text default null)
returns public.days
language plpgsql security invoker set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  d   public.days;
begin
  if uid is null then
    raise exception 'You are not logged in';
  end if;
  if p_reason is null then
    raise exception 'Say why the day is short';
  end if;
  update public.days set short_reason = p_reason, short_note = nullif(btrim(coalesce(p_note, '')), '')
  where id = p_day and person_id = uid and closed_at is null
  returning * into d;
  if d.id is null then
    raise exception 'That is not one of your open days';
  end if;
  return d;
end
$$;

-- Everything the screen needs (replaces 006's). New: your set hours, the working days that are
-- waiting for an answer, and how long today and the day left open are meant to be.
create or replace function public.my_clock() returns jsonb
language sql security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'now',    clock_timestamp(),
    'today',  public.london_today(),
    'gap_seconds', extract(epoch from public.gap_limit())::int,
    'short_seconds', extract(epoch from public.short_limit())::int,
    'person', (select jsonb_build_object('id', p.id, 'name', p.name, 'is_director', p.is_director,
                                         'crm_names', p.crm_names, 'day_hours', p.day_hours)
               from public.people p where p.id = (select auth.uid())),
    'expected_today', public.expected_seconds((select auth.uid()), public.london_today()),
    'missed', (select coalesce(jsonb_agg(m.d order by m.d), '[]'::jsonb)
               from public.missed_days((select auth.uid())) as m (d)),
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
                 'expected', public.expected_seconds(d.person_id, d.day),
                 'entries', (select coalesce(jsonb_agg(to_jsonb(e) order by e.started_at), '[]'::jsonb)
                             from public.entries e where e.day_id = d.id))
               from public.days d
               where d.person_id = (select auth.uid()) and d.day < public.london_today() and d.closed_at is null
               order by d.day limit 1)
  );
$$;

-- ---------------------------------------------------------------------------------------------
-- What the directors' page calls
-- ---------------------------------------------------------------------------------------------

-- Today at a glance: for everyone with set hours (and anyone else on the clock today) what they
-- are on right now; and every earlier working day that is still not finished or not answered.
create or replace function public.director_today() returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  today date := public.london_today();
begin
  if not public.is_director() then
    raise exception 'Directors only';
  end if;
  return jsonb_build_object(
    'now', clock_timestamp(),
    'today', today,
    'people', (
      select coalesce(jsonb_agg(to_jsonb(r) order by r.name), '[]'::jsonb)
      from (
        select p.id, p.name, p.usual_start,
               public.expected_seconds(p.id, today) as expected,
               exists (select 1 from public.days x where x.person_id = p.id) as used,
               (select to_jsonb(d) from public.days d where d.person_id = p.id and d.day = today) as day,
               (select jsonb_build_object('kind', e.kind, 'design', g.name, 'note', e.note, 'started_at', e.started_at)
                from public.entries e left join public.designs g on g.id = e.design_id
                where e.person_id = p.id and e.ended_at is null) as running,
               (select max(e.ended_at) from public.entries e
                join public.days d on d.id = e.day_id
                where d.person_id = p.id and d.day = today) as last_stop,
               (select o.reason from public.days_off o where o.person_id = p.id and o.day = today) as off
        from public.people p
        where p.active
          and (p.day_hours is not null
               or exists (select 1 from public.days d where d.person_id = p.id and d.day = today))
      ) r),
    'waiting', (
      select coalesce(jsonb_agg(to_jsonb(w) order by w.day, w.name), '[]'::jsonb)
      from (
        select p.id as person_id, p.name, d.day, 'not_finished' as what
        from public.people p
        join public.days d on d.person_id = p.id and d.day < today and d.closed_at is null
        where p.active and p.day_hours is not null
        union all
        select p.id, p.name, m.d, 'no_clock'
        from public.people p
        cross join lateral public.missed_days(p.id) as m (d)
        where p.active and p.day_hours is not null
      ) w)
  );
end
$$;

-- A director answers for somebody (they rang in sick; a holiday that was agreed). Any day with
-- no clock on it, past or to come.
create or replace function public.director_day_off(p_person uuid, p_day date, p_reason text, p_note text default null)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
begin
  if not public.is_director() then
    raise exception 'Directors only';
  end if;
  if exists (select 1 from public.days d where d.person_id = p_person and d.day = p_day) then
    raise exception 'That person has time on the clock that day';
  end if;
  insert into public.days_off (person_id, day, reason, note, said_by)
  values (p_person, p_day, p_reason, nullif(btrim(coalesce(p_note, '')), ''), uid)
  on conflict (person_id, day) do update
    set reason = excluded.reason, note = excluded.note, said_by = excluded.said_by, said_at = now();
end
$$;

-- Take an answer away again (pressed "Holiday" by mistake). The person is then asked again.
create or replace function public.director_day_off_remove(p_person uuid, p_day date)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not public.is_director() then
    raise exception 'Directors only';
  end if;
  delete from public.days_off where person_id = p_person and day = p_day;
end
$$;

revoke all on function public.short_limit()                              from public, anon;
revoke all on function public.expected_seconds(uuid, date)               from public, anon;
revoke all on function public.missed_days(uuid)                          from public, anon;
revoke all on function public.day_off(date, text, text, boolean)         from public, anon;
revoke all on function public.open_missed_day(date, timestamptz)         from public, anon;
revoke all on function public.unopen_missed_day(uuid)                    from public, anon;
revoke all on function public.start_earlier(uuid, timestamptz)           from public, anon;
revoke all on function public.say_short(uuid, text, text)                from public, anon;
revoke all on function public.director_today()                           from public, anon;
revoke all on function public.director_day_off(uuid, date, text, text)   from public, anon;
revoke all on function public.director_day_off_remove(uuid, date)        from public, anon;
grant execute on function public.short_limit()                            to authenticated;
grant execute on function public.expected_seconds(uuid, date)             to authenticated;
grant execute on function public.missed_days(uuid)                        to authenticated;
grant execute on function public.day_off(date, text, text, boolean)       to authenticated;
grant execute on function public.open_missed_day(date, timestamptz)       to authenticated;
grant execute on function public.unopen_missed_day(uuid)                  to authenticated;
grant execute on function public.start_earlier(uuid, timestamptz)         to authenticated;
grant execute on function public.say_short(uuid, text, text)              to authenticated;
grant execute on function public.director_today()                         to authenticated;
grant execute on function public.director_day_off(uuid, date, text, text) to authenticated;
grant execute on function public.director_day_off_remove(uuid, date)      to authenticated;
