-- Design time clock: tables, and the rules the database itself enforces.
--
-- Run once in the project's SQL editor. Nothing here holds a wage, a pay rate or a secret.
--
-- The three rules that must hold whatever the page does:
--   1. A designer sees and changes only their own hours. Directors see everyone's.
--   2. A closed day is locked. Only a director can change it, and the old version is kept.
--   3. One running clock per person, and no two entries of one person overlap.

create extension if not exists btree_gist with schema extensions;

-- ---------------------------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------------------------

create or replace function public.london_today() returns date
language sql stable set search_path = ''
as $$ select (now() at time zone 'Europe/London')::date $$;

-- ---------------------------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------------------------

-- One row per login. Who is a director is decided here, never by the page.
create table public.people (
  id           uuid primary key references auth.users (id) on delete restrict,
  name         text not null,
  is_director  boolean not null default false,
  crm_names    text[] not null default '{}',   -- how this person is written in the CRM's "Design By"
  active       boolean not null default true,
  created_at   timestamptz not null default now()
);

-- The design list. Filled by the timed job that reads the CRM; never typed by hand.
-- Hours = fee before VAT / 400 x 7.5 (a 400 day is 7.5 working hours), to the nearest half hour.
create table public.designs (
  id            uuid primary key default gen_random_uuid(),
  crm_card_id   text not null unique,
  name          text not null,
  design_by     text,
  fee_ex_vat    numeric(10,2),
  hours_quoted  numeric(6,1) generated always as (round(fee_ex_vat / 400 * 7.5 * 2) / 2) stored,
  crm_list      text,
  state         text not null default 'open' check (state in ('open', 'finished', 'stopped')),
  finished_on   date,
  updated_at    timestamptz not null default now()
);

-- One row per person per working day. The day is measured: it starts at the first press and ends at
-- "Finish day".
create table public.days (
  id                  uuid primary key default gen_random_uuid(),
  person_id           uuid not null references public.people (id),
  day                 date not null,
  started_at          timestamptz not null default now(),
  finished_at         timestamptz,
  closed_at           timestamptz,
  closed_next_day     boolean not null default false,
  clock_left_running  boolean not null default false,
  unique (person_id, day),
  check (finished_at is null or finished_at >= started_at),
  check (closed_at is null or finished_at is not null)
);

-- One row per stretch of time. ended_at empty = the clock is running.
create table public.entries (
  id             uuid primary key default gen_random_uuid(),
  person_id      uuid not null references public.people (id),
  day_id         uuid not null references public.days (id),
  design_id      uuid references public.designs (id),
  kind           text not null check (kind in (
                   'concept', 'amendments', 'final_pack', 'visit_meeting', 'calls_emails', 'design_other',
                   'consultation', 'enquiry', 'general_admin', 'break', 'other')),
  note           text,
  started_at     timestamptz not null,
  ended_at       timestamptz,
  how            text not null default 'clocked' check (how in ('clocked', 'filled_in_after')),
  force_stopped  boolean not null default false,
  created_at     timestamptz not null default now(),
  check (ended_at is null or ended_at > started_at),
  -- a design kind needs a design; non-billable work must not have one
  check ((kind in ('concept', 'amendments', 'final_pack', 'visit_meeting', 'calls_emails', 'design_other'))
         = (design_id is not null)),
  -- "Other" must say what it was
  check (kind not in ('design_other', 'other') or length(btrim(coalesce(note, ''))) >= 2),
  -- time filled in afterwards always has an end
  check (how = 'clocked' or ended_at is not null),
  -- rule 3: one person's entries never overlap; a running clock reaches to the end of time
  constraint entries_no_overlap exclude using gist (person_id with =, tstzrange(started_at, ended_at) with &&)
);

create unique index entries_one_running_clock on public.entries (person_id) where ended_at is null;
create index entries_person_started on public.entries (person_id, started_at);
create index entries_design on public.entries (design_id);
create index entries_day on public.entries (day_id);

-- What an entry looked like before a director changed or deleted it.
create table public.entry_changes (
  id          bigint generated always as identity primary key,
  entry_id    uuid not null,
  changed_by  uuid not null,
  changed_at  timestamptz not null default now(),
  action      text not null check (action in ('update', 'delete')),
  before      jsonb not null
);
create index entry_changes_entry on public.entry_changes (entry_id);

-- ---------------------------------------------------------------------------------------------
-- Who is asking
-- ---------------------------------------------------------------------------------------------

create or replace function public.is_director() returns boolean
language sql stable security definer set search_path = ''
as $$
  select coalesce((select p.is_director from public.people p where p.id = (select auth.uid()) and p.active), false)
$$;

-- ---------------------------------------------------------------------------------------------
-- Guards. These run on every write, whatever the page sent.
-- A write with no login behind it (the timed jobs) is trusted; the page can never make one.
-- ---------------------------------------------------------------------------------------------

create or replace function public.days_guard() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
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
    if exists (select 1 from public.entries e where e.day_id = new.id and e.ended_at is null) then
      raise exception 'Stop the running clock before closing the day';
    end if;
    new.closed_at := now();
    new.closed_next_day := (public.london_today() > new.day);
  end if;
  return new;
end
$$;

create trigger days_guard before insert or update on public.days
  for each row execute function public.days_guard();

create or replace function public.entries_guard() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  d public.days;
  as_director boolean;
begin
  if uid is null then
    return coalesce(new, old);
  end if;

  if tg_op = 'DELETE' then
    if not public.is_director() then
      raise exception 'Only a director can delete an entry';
    end if;
    insert into public.entry_changes (entry_id, changed_by, action, before)
    values (old.id, uid, 'delete', to_jsonb(old));
    return old;
  end if;

  select * into d from public.days where id = new.day_id;
  if d.id is null or d.person_id <> new.person_id then
    raise exception 'The entry and its day belong to different people';
  end if;

  -- a director acts as a director on other people's time and on closed days;
  -- on their own open day they are a designer like anyone else
  as_director := public.is_director() and (new.person_id <> uid or d.closed_at is not null);

  if as_director then
    if tg_op = 'UPDATE' and to_jsonb(new) is distinct from to_jsonb(old) then
      insert into public.entry_changes (entry_id, changed_by, action, before)
      values (old.id, uid, 'update', to_jsonb(old));
    end if;
    return new;
  end if;

  if new.person_id <> uid then
    raise exception 'You can only record your own time';
  end if;
  if d.closed_at is not null then
    raise exception 'That day is closed. Only a director can change it';
  end if;
  if new.started_at < d.started_at - interval '1 minute' then
    raise exception 'That is before your day started';
  end if;
  if coalesce(new.ended_at, new.started_at) > now() + interval '2 minutes' then
    raise exception 'Time cannot be recorded in the future';
  end if;

  if tg_op = 'INSERT' then
    if new.how = 'clocked'
       and (new.ended_at is not null or abs(extract(epoch from (new.started_at - now()))) > 120) then
      raise exception 'A clocked entry starts now and is running';
    end if;
    new.force_stopped := false;
  else
    if new.person_id <> old.person_id or new.day_id <> old.day_id then
      raise exception 'An entry cannot be moved to another person or day';
    end if;
    if old.how = 'clocked' and (new.how <> 'clocked' or new.started_at <> old.started_at) then
      raise exception 'The start of a clocked entry cannot be changed';
    end if;
    if new.force_stopped and not old.force_stopped then
      raise exception 'Only the system marks a clock as stopped for you';
    end if;
  end if;
  return new;
end
$$;

create trigger entries_guard before insert or update or delete on public.entries
  for each row execute function public.entries_guard();

-- ---------------------------------------------------------------------------------------------
-- Rule 1: row level security. With no matching policy a row does not exist for that login.
-- ---------------------------------------------------------------------------------------------

alter table public.people        enable row level security;
alter table public.designs       enable row level security;
alter table public.days          enable row level security;
alter table public.entries       enable row level security;
alter table public.entry_changes enable row level security;

create policy people_read on public.people for select to authenticated
  using (id = (select auth.uid()) or (select public.is_director()));

create policy designs_read on public.designs for select to authenticated
  using (true);

create policy days_read on public.days for select to authenticated
  using (person_id = (select auth.uid()) or (select public.is_director()));
create policy days_add on public.days for insert to authenticated
  with check (person_id = (select auth.uid()));
create policy days_change on public.days for update to authenticated
  using (person_id = (select auth.uid()) or (select public.is_director()))
  with check (person_id = (select auth.uid()) or (select public.is_director()));

create policy entries_read on public.entries for select to authenticated
  using (person_id = (select auth.uid()) or (select public.is_director()));
create policy entries_add on public.entries for insert to authenticated
  with check (person_id = (select auth.uid()) or (select public.is_director()));
create policy entries_change on public.entries for update to authenticated
  using (person_id = (select auth.uid()) or (select public.is_director()))
  with check (person_id = (select auth.uid()) or (select public.is_director()));
create policy entries_remove on public.entries for delete to authenticated
  using ((select public.is_director()));

create policy entry_changes_read on public.entry_changes for select to authenticated
  using ((select public.is_director()));

-- ---------------------------------------------------------------------------------------------
-- What a logged-in person may do at all. Nobody who is not logged in can do anything.
-- ---------------------------------------------------------------------------------------------

revoke all on public.people, public.designs, public.days, public.entries, public.entry_changes from anon, authenticated;

grant select                         on public.people        to authenticated;
grant select                         on public.designs       to authenticated;
grant select, insert, update         on public.days          to authenticated;
grant select, insert, update, delete on public.entries       to authenticated;
grant select                         on public.entry_changes to authenticated;

revoke all on function public.is_director()   from public, anon;
revoke all on function public.london_today()  from public, anon;
revoke all on function public.days_guard()    from public, anon, authenticated;
revoke all on function public.entries_guard() from public, anon, authenticated;
grant execute on function public.is_director()  to authenticated;
grant execute on function public.london_today() to authenticated;
