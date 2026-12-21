-- Proves the database rules by acting as two designers, a director, and someone not logged in.
-- Run the whole file at once in the SQL editor. It makes its own test rows and removes them again.
-- Read the result table: "got" should match "expected" on every line.

create schema rules_test;

-- The set hours (010) have their own test (006). They are switched off while this one runs, and
-- put back at the end (or by the roll-back, if anything here fails).
create table rules_test.hours as select id, work_days, day_hours, usual_start, hours_from from public.people;
update public.people set work_days = null, day_hours = null, usual_start = null, hours_from = null;

create function rules_test.note(test text, expected text, got text) returns void language plpgsql as $$
begin
  perform set_config('rules_test.out',
    coalesce(nullif(current_setting('rules_test.out', true), ''), '') || test || ' | ' || expected || ' | ' || got || E'\n',
    true);
end $$;

create function rules_test.id(k text) returns uuid language sql stable as $$
  select nullif(current_setting('rules_test.' || k, true), '')::uuid
$$;

create function rules_test.act_as(k text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', rules_test.id(k), 'role', 'authenticated')::text, true);
end $$;

create function rules_test.try(test text, expected text, stmt text) returns void language plpgsql as $$
declare n bigint;
begin
  begin
    execute stmt;
    get diagnostics n = row_count;
    perform rules_test.note(test, expected, 'allowed, ' || n || ' row(s)');
  exception when others then
    perform rules_test.note(test, expected, 'refused: ' || sqlerrm);
  end;
end $$;

create function rules_test.rows(test text, expected text, q text) returns void language plpgsql as $$
declare n bigint;
begin
  begin
    execute 'select count(*) from (' || q || ') s' into n;
    perform rules_test.note(test, expected, n || ' row(s)');
  exception when others then
    perform rules_test.note(test, expected, 'refused: ' || sqlerrm);
  end;
end $$;

grant usage on schema rules_test to authenticated, anon;
grant execute on all functions in schema rules_test to authenticated, anon;

-- Who plays whom: designers A and B are the first two non-directors by name; the first director.
select set_config('rules_test.a',   (select id::text from public.people where not is_director order by name limit 1), true);
select set_config('rules_test.b',   (select id::text from public.people where not is_director order by name offset 1 limit 1), true);
select set_config('rules_test.dir', (select id::text from public.people where is_director order by name limit 1), true);

-- Test rows, made with no login behind them (as the timed jobs would).
with x as (insert into public.designs (crm_card_id, name, fee_ex_vat) values ('TEST-RULES', 'Test design', 900) returning id)
select set_config('rules_test.design', id::text, true) from x;

-- A's day starts where her first clock does (3 hours ago): since 010 the time between the start of
-- a day and its first clock counts as time with no clock.
with x as (insert into public.days (person_id, day, started_at)
           values (rules_test.id('a'), public.london_today(), now() - interval '3 hours') returning id)
select set_config('rules_test.day_a', id::text, true) from x;

with x as (insert into public.days (person_id, day, started_at)
           values (rules_test.id('b'), public.london_today(), now() - interval '4 hours') returning id)
select set_config('rules_test.day_b', id::text, true) from x;

with x as (insert into public.days (person_id, day, started_at, finished_at, closed_at)
           values (rules_test.id('a'), public.london_today() - 1, now() - interval '28 hours',
                   now() - interval '22 hours', now() - interval '22 hours') returning id)
select set_config('rules_test.day_a_closed', id::text, true) from x;

with x as (insert into public.entries (person_id, day_id, design_id, kind, started_at, ended_at)
           values (rules_test.id('a'), rules_test.id('day_a'), rules_test.id('design'), 'concept',
                   now() - interval '3 hours', now() - interval '2 hours') returning id)
select set_config('rules_test.entry_a', id::text, true) from x;

with x as (insert into public.entries (person_id, day_id, design_id, kind, started_at, ended_at)
           values (rules_test.id('b'), rules_test.id('day_b'), rules_test.id('design'), 'amendments',
                   now() - interval '3 hours', now() - interval '2 hours') returning id)
select set_config('rules_test.entry_b', id::text, true) from x;

with x as (insert into public.entries (person_id, day_id, design_id, kind, started_at, ended_at)
           values (rules_test.id('a'), rules_test.id('day_a_closed'), rules_test.id('design'), 'concept',
                   now() - interval '27 hours', now() - interval '26 hours') returning id)
select set_config('rules_test.entry_a_closed', id::text, true) from x;

-- ------------------------------------------------------------------ as designer A
set local role authenticated;
select rules_test.act_as('a');

select rules_test.note('01 acting as', 'authenticated, is designer A: true',
  current_user || ', is designer A: ' || ((select auth.uid()) = rules_test.id('a'))::text);

select rules_test.rows('02 A reads entries', '2 row(s)', 'select 1 from public.entries');
select rules_test.rows('03 A reads entries of anyone else', '0 row(s)',
  $q$select 1 from public.entries where person_id <> rules_test.id('a')$q$);
select rules_test.rows('04 A reads people', '1 row(s)', 'select 1 from public.people');
select rules_test.rows('05 A reads days', '2 row(s)', 'select 1 from public.days');
select rules_test.rows('06 A reads the change log', '0 row(s)', 'select 1 from public.entry_changes');

select rules_test.try('07 A changes B''s entry', 'allowed, 0 row(s)',
  $q$update public.entries set note = 'x' where id = rules_test.id('entry_b')$q$);
select rules_test.try('08 A adds time for B', 'refused',
  $q$insert into public.entries (person_id, day_id, kind, started_at, ended_at, how)
     values (rules_test.id('b'), rules_test.id('day_b'), 'break', now() - interval '90 minutes', now() - interval '80 minutes', 'filled_in_after')$q$);
select rules_test.try('09 A changes an entry on a closed day', 'refused',
  $q$update public.entries set note = 'x' where id = rules_test.id('entry_a_closed')$q$);
select rules_test.try('10 A adds time to a closed day', 'refused',
  $q$insert into public.entries (person_id, day_id, kind, started_at, ended_at, how)
     values (rules_test.id('a'), rules_test.id('day_a_closed'), 'break', now() - interval '25 hours', now() - interval '24 hours', 'filled_in_after')$q$);
select rules_test.try('11 A reopens a closed day', 'refused',
  $q$update public.days set closed_at = null where id = rules_test.id('day_a_closed')$q$);
select rules_test.try('12 A starts a clock', 'allowed, 1 row(s)',
  $q$insert into public.entries (person_id, day_id, design_id, kind, started_at)
     values (rules_test.id('a'), rules_test.id('day_a'), rules_test.id('design'), 'amendments', now())$q$);
select rules_test.try('13 A starts a second clock', 'refused',
  $q$insert into public.entries (person_id, day_id, kind, started_at)
     values (rules_test.id('a'), rules_test.id('day_a'), 'general_admin', now())$q$);
select rules_test.try('14 A adds a "clocked" entry in the past', 'refused',
  $q$insert into public.entries (person_id, day_id, kind, started_at, ended_at)
     values (rules_test.id('a'), rules_test.id('day_a'), 'general_admin', now() - interval '110 minutes', now() - interval '100 minutes')$q$);
select rules_test.try('15 A fills in "Other" with no note', 'refused',
  $q$insert into public.entries (person_id, day_id, kind, started_at, ended_at, how)
     values (rules_test.id('a'), rules_test.id('day_a'), 'other', now() - interval '110 minutes', now() - interval '100 minutes', 'filled_in_after')$q$);
-- the break fills everything between her first entry and the clock she has just started: since 010
-- the database itself refuses to close a day that has time with no clock (step 24)
select rules_test.try('16 A fills in a break afterwards', 'allowed, 1 row(s)',
  $q$insert into public.entries (person_id, day_id, kind, started_at, ended_at, how)
     values (rules_test.id('a'), rules_test.id('day_a'), 'break', now() - interval '2 hours', now(), 'filled_in_after')$q$);
select rules_test.try('17 A fills in time that overlaps', 'refused',
  $q$insert into public.entries (person_id, day_id, kind, started_at, ended_at, how)
     values (rules_test.id('a'), rules_test.id('day_a'), 'break', now() - interval '150 minutes', now() - interval '130 minutes', 'filled_in_after')$q$);
select rules_test.try('18 A adds design work with no design', 'refused',
  $q$insert into public.entries (person_id, day_id, kind, started_at, ended_at, how)
     values (rules_test.id('a'), rules_test.id('day_a'), 'concept', now() - interval '95 minutes', now() - interval '90 minutes', 'filled_in_after')$q$);
select rules_test.try('19 A deletes own entry', 'allowed, 0 row(s)',
  $q$delete from public.entries where id = rules_test.id('entry_a')$q$);
select rules_test.try('20 A opens a day in the past', 'refused',
  $q$insert into public.days (person_id, day) values (rules_test.id('a'), public.london_today() - 2)$q$);
select rules_test.try('21 A makes themselves a director', 'refused',
  $q$update public.people set is_director = true where id = rules_test.id('a')$q$);
select rules_test.try('22 A closes the day with the clock running', 'refused',
  $q$update public.days set finished_at = clock_timestamp(), closed_at = clock_timestamp() where id = rules_test.id('day_a')$q$);
select rules_test.try('23 A stops the clock', 'allowed, 1 row(s)',
  $q$update public.entries set ended_at = clock_timestamp() where person_id = rules_test.id('a') and ended_at is null$q$);
select rules_test.try('24 A closes the day', 'allowed, 1 row(s)',
  $q$update public.days set finished_at = clock_timestamp(), closed_at = clock_timestamp() where id = rules_test.id('day_a')$q$);
select rules_test.try('25 A changes an entry after closing', 'refused',
  $q$update public.entries set note = 'x' where id = rules_test.id('entry_a')$q$);

-- ------------------------------------------------------------------ as designer B
select rules_test.act_as('b');
select rules_test.rows('26 B reads entries', '1 row(s)', 'select 1 from public.entries');
select rules_test.rows('27 B reads A''s days', '0 row(s)',
  $q$select 1 from public.days where person_id = rules_test.id('a')$q$);

-- ------------------------------------------------------------------ as a director
select rules_test.act_as('dir');
select rules_test.rows('28 director reads entries', '5 row(s)', 'select 1 from public.entries');
select rules_test.rows('29 director reads people', '4 row(s)', 'select 1 from public.people');
select rules_test.try('30 director corrects B''s entry', 'allowed, 1 row(s)',
  $q$update public.entries set kind = 'concept' where id = rules_test.id('entry_b')$q$);
select rules_test.try('31 director corrects A''s closed day', 'allowed, 1 row(s)',
  $q$update public.entries set note = 'corrected' where id = rules_test.id('entry_a_closed')$q$);
select rules_test.rows('32 change log keeps the old versions', '2 row(s)', 'select 1 from public.entry_changes');
select rules_test.note('33 hours for a 900 design', '17.0',
  (select hours_quoted::text from public.designs where id = rules_test.id('design')));

-- ------------------------------------------------------------------ not logged in
set local role anon;
select set_config('request.jwt.claims', '', true);
select rules_test.rows('34 not logged in reads entries', 'refused', 'select 1 from public.entries');
select rules_test.rows('35 not logged in reads designs', 'refused', 'select 1 from public.designs');

-- ------------------------------------------------------------------ tidy up
reset role;
delete from public.entry_changes where entry_id in (
  select id from public.entries
  where day_id in (rules_test.id('day_a'), rules_test.id('day_b'), rules_test.id('day_a_closed')));
delete from public.entries
  where day_id in (rules_test.id('day_a'), rules_test.id('day_b'), rules_test.id('day_a_closed'));
delete from public.days
  where id in (rules_test.id('day_a'), rules_test.id('day_b'), rules_test.id('day_a_closed'));
delete from public.designs where id = rules_test.id('design');
update public.people p
set work_days = h.work_days, day_hours = h.day_hours, usual_start = h.usual_start, hours_from = h.hours_from
from rules_test.hours h where h.id = p.id;
drop schema rules_test cascade;

select split_part(l, ' | ', 1) as test,
       split_part(l, ' | ', 2) as expected,
       split_part(l, ' | ', 3) as got,
       case when split_part(l, ' | ', 3) like split_part(l, ' | ', 2) || '%' then 'ok' else 'CHECK' end as result
from regexp_split_to_table(trim(trailing E'\n' from current_setting('rules_test.out')), E'\n') as l;
