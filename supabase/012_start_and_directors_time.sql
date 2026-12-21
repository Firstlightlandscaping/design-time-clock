-- Two things for the directors' page (Neal, 21/12/26).
-- Run once in the project's SQL editor, after 011. Safe to run again.
--
-- 1. When a design started. Neal chose the SURVEY DATE on the CRM card. The job that copies the
--    design list brings it across (functions/sync-designs). A card with no survey date shows as
--    "No survey date on the card", the same way a card with no fee does.
--
-- 2. Directors' own time on a design: going to the survey, client meetings. Neal and Liam see this
--    as part of the build side, so it must NOT come off the design's hours. It is kept in a table
--    of its own: it is never in "worked" or "left", never in a person's day or week, never in the
--    payslip check, and nothing in 009 (what the Finance base reads) touches it.
--    It can be typed in afterwards (a date and how long) or run as a clock.
--    What it was: Survey, Meeting, Concept costings (Neal's three, 21/12/26) or Other.
--    Only a director can see it or write it.

alter table public.designs add column if not exists survey_date date;

create table if not exists public.director_time (
  id            uuid primary key default gen_random_uuid(),
  person_id     uuid not null references public.people (id),
  design_id     uuid not null references public.designs (id),
  kind          text not null,
  note          text,
  day           date not null,
  started_at    timestamptz,                 -- only when it was run as a clock
  seconds       integer check (seconds is null or (seconds between 1 and 86400)),   -- empty while the clock runs
  how           text not null default 'typed' check (how in ('clocked', 'typed')),
  left_running  boolean not null default false,   -- the clock was still going at midnight and was stopped for them
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  updated_by    uuid references public.people (id),
  constraint director_time_other_says_what check (kind <> 'other' or length(btrim(coalesce(note, ''))) >= 2),
  constraint director_time_running_is_a_clock check (seconds is not null or (how = 'clocked' and started_at is not null))
);

alter table public.director_time drop constraint if exists director_time_kind_check;
alter table public.director_time add constraint director_time_kind_check
  check (kind in ('survey', 'meeting', 'concept_costings', 'other'));

-- one clock at a time for each director
create unique index if not exists director_time_one_running on public.director_time (person_id) where seconds is null;
create index if not exists director_time_design on public.director_time (design_id);

alter table public.director_time enable row level security;
drop policy if exists director_time_read on public.director_time;
create policy director_time_read on public.director_time for select to authenticated using (public.is_director());
revoke all on public.director_time from anon, authenticated;
grant select on public.director_time to authenticated;      -- writes only through the functions below

-- ---------------------------------------------------------------------------------------------
-- Writing it
-- ---------------------------------------------------------------------------------------------

create or replace function public.director_time_check(p_design uuid, p_kind text, p_note text) returns void
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.is_director() then
    raise exception 'Directors only';
  end if;
  if not exists (select 1 from public.designs g where g.id = p_design) then
    raise exception 'Choose a design first';
  end if;
  if p_kind is null or p_kind not in ('survey', 'meeting', 'concept_costings', 'other') then
    raise exception 'Choose Survey, Meeting, Concept costings or Other';
  end if;
  if p_kind = 'other' and length(btrim(coalesce(p_note, ''))) < 2 then
    raise exception '"Other" needs a few words saying what it was';
  end if;
end
$$;

-- Start a clock. Whatever clock this director already has running, of either sort, is stopped first.
create or replace function public.director_time_start(p_design uuid, p_kind text, p_note text default null)
returns public.director_time
language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  r public.director_time;
begin
  perform public.director_time_check(p_design, p_kind, p_note);
  update public.director_time
  set seconds = least(86400, greatest(1, floor(extract(epoch from now() - started_at))::integer)), updated_at = now(), updated_by = uid
  where person_id = uid and seconds is null;
  update public.entries set ended_at = clock_timestamp() where person_id = uid and ended_at is null;
  insert into public.director_time (person_id, design_id, kind, note, day, started_at, how, updated_by)
  values (uid, p_design, p_kind, nullif(btrim(coalesce(p_note, '')), ''), public.london_today(), now(), 'clocked', uid)
  returning * into r;
  return r;
end
$$;

create or replace function public.director_time_stop() returns public.director_time
language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  r public.director_time;
begin
  if not public.is_director() then
    raise exception 'Directors only';
  end if;
  update public.director_time
  set seconds = least(86400, greatest(1, floor(extract(epoch from clock_timestamp() - started_at))::integer)), updated_at = now(), updated_by = uid
  where person_id = uid and seconds is null
  returning * into r;
  if r.id is null then
    raise exception 'There is no clock running';
  end if;
  return r;
end
$$;

-- Type it in afterwards: a date and how long.
create or replace function public.director_time_add(p_design uuid, p_kind text, p_note text, p_day date, p_minutes integer)
returns public.director_time
language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  r public.director_time;
begin
  perform public.director_time_check(p_design, p_kind, p_note);
  if p_day is null or p_day > public.london_today() then
    raise exception 'The date cannot be in the future';
  end if;
  if p_minutes is null or p_minutes < 1 or p_minutes > 1440 then
    raise exception 'Say how long it took, up to 24 hours';
  end if;
  insert into public.director_time (person_id, design_id, kind, note, day, seconds, how, updated_by)
  values (uid, p_design, p_kind, nullif(btrim(coalesce(p_note, '')), ''), p_day, p_minutes * 60, 'typed', uid)
  returning * into r;
  return r;
end
$$;

-- Either director may put any of it right. A clock that is still running is stopped first.
create or replace function public.director_time_change(p_id uuid, p_design uuid, p_kind text, p_note text, p_day date, p_minutes integer)
returns public.director_time
language plpgsql security definer set search_path = ''
as $$
declare
  r public.director_time;
begin
  perform public.director_time_check(p_design, p_kind, p_note);
  if p_day is null or p_day > public.london_today() then
    raise exception 'The date cannot be in the future';
  end if;
  if p_minutes is null or p_minutes < 1 or p_minutes > 1440 then
    raise exception 'Say how long it took, up to 24 hours';
  end if;
  if exists (select 1 from public.director_time t where t.id = p_id and t.seconds is null) then
    raise exception 'That clock is still running. Stop it first';
  end if;
  update public.director_time
  set design_id = p_design, kind = p_kind, note = nullif(btrim(coalesce(p_note, '')), ''), day = p_day,
      seconds = p_minutes * 60, left_running = false, updated_at = now(), updated_by = (select auth.uid())
  where id = p_id
  returning * into r;
  if r.id is null then
    raise exception 'That entry is not there any more';
  end if;
  return r;
end
$$;

create or replace function public.director_time_delete(p_id uuid) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not public.is_director() then
    raise exception 'Directors only';
  end if;
  delete from public.director_time where id = p_id;
  if not found then
    raise exception 'That entry is not there any more';
  end if;
end
$$;

-- A director who starts the ordinary clock is no longer at the survey: their directors' clock stops.
create or replace function public.entries_stop_directors_clock() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if new.ended_at is null then
    update public.director_time
    set seconds = least(86400, greatest(1, floor(extract(epoch from clock_timestamp() - started_at))::integer)), updated_at = now()
    where person_id = new.person_id and seconds is null;
  end if;
  return null;
end
$$;

drop trigger if exists entries_stop_directors_clock on public.entries;
create trigger entries_stop_directors_clock after insert on public.entries
for each row execute function public.entries_stop_directors_clock();

-- A directors' clock still going when its day is over was forgotten: it is stopped at the end of
-- that day and marked, so the Directors' page shows it in red until someone gives the real length.
create or replace function public.director_time_stop_due() returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  n integer;
begin
  with stopped as (
    update public.director_time t
    set seconds = least(86400, greatest(1, floor(extract(epoch from
                    ((t.day + 1)::timestamp at time zone 'Europe/London') - t.started_at))::integer)),
        left_running = true, updated_at = now()
    where t.seconds is null and t.day < public.london_today()
    returning 1
  )
  select count(*) into n from stopped;
  return n;
end
$$;

-- ---------------------------------------------------------------------------------------------
-- Reading it: the Designs table gets the survey date and the directors' time, each in its own column.
-- "worked" is exactly what it was: directors' time is not in it.
-- ---------------------------------------------------------------------------------------------

drop function if exists public.director_designs();
create function public.director_designs()
returns table (design_id uuid, name text, design_by text, hours_quoted numeric, state text, crm_active boolean,
               finished_on date, worked_seconds bigint, amendments_seconds bigint, unconfirmed_seconds bigint,
               survey_date date, directors_seconds bigint)
language plpgsql security invoker set search_path = ''
as $$
begin
  if not public.is_director() then
    raise exception 'Directors only';
  end if;
  return query
  select g.id, g.name, g.design_by, g.hours_quoted, g.state, g.crm_active, g.finished_on,
         coalesce(w.worked, 0)::bigint, coalesce(w.amendments, 0)::bigint, coalesce(w.unconfirmed, 0)::bigint,
         g.survey_date, coalesce(o.secs, 0)::bigint
  from public.designs g
  left join (select t.design_id,
                    floor(extract(epoch from sum(t.len) filter (where not t.unconfirmed))) as worked,
                    floor(extract(epoch from sum(t.len) filter (where not t.unconfirmed and t.kind = 'amendments'))) as amendments,
                    floor(extract(epoch from sum(t.len) filter (where t.unconfirmed))) as unconfirmed
             from (select e.design_id, e.kind, coalesce(e.ended_at, clock_timestamp()) - e.started_at as len,
                          (e.force_stopped and e.end_confirmed_at is null) as unconfirmed
                   from public.entries e where e.design_id is not null) t
             group by t.design_id) w on w.design_id = g.id
  left join (select d.design_id,
                    sum(coalesce(d.seconds, floor(extract(epoch from clock_timestamp() - d.started_at))::integer)) as secs
             from public.director_time d group by d.design_id) o on o.design_id = g.id;
end
$$;

revoke all on function public.director_time_check(uuid, text, text)                          from public, anon, authenticated;
revoke all on function public.director_time_start(uuid, text, text)                          from public, anon;
revoke all on function public.director_time_stop()                                           from public, anon;
revoke all on function public.director_time_add(uuid, text, text, date, integer)             from public, anon;
revoke all on function public.director_time_change(uuid, uuid, text, text, date, integer)    from public, anon;
revoke all on function public.director_time_delete(uuid)                                     from public, anon;
revoke all on function public.entries_stop_directors_clock()                                 from public, anon, authenticated;
revoke all on function public.director_time_stop_due()                                       from public, anon, authenticated;
revoke all on function public.director_designs()                                             from public, anon;
grant execute on function public.director_time_start(uuid, text, text)                       to authenticated;
grant execute on function public.director_time_stop()                                        to authenticated;
grant execute on function public.director_time_add(uuid, text, text, date, integer)          to authenticated;
grant execute on function public.director_time_change(uuid, uuid, text, text, date, integer) to authenticated;
grant execute on function public.director_time_delete(uuid)                                  to authenticated;
grant execute on function public.director_designs()                                          to authenticated;

-- The timer for a forgotten directors' clock: once an hour.
select cron.schedule('stop-directors-clocks', '7 * * * *', $job$ select public.director_time_stop_due(); $job$);
