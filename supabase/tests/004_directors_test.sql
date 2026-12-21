-- Proves the directors' page functions (008): only a director can use them, the sums are right,
-- a director's change to a closed day is kept in the change history, and a day can be opened again.
-- Run the whole file at once in the SQL editor. It makes its own test rows and removes them again.
-- It REFUSES to run if the first designer has time recorded yesterday.
-- Read the result table: "got" should start with "expected" on every line.

create schema clock_test;

-- The set hours (010) have their own test (006). They are switched off while this one runs, and
-- put back at the end (or by the roll-back, if anything here fails).
create table clock_test.hours as select id, work_days, day_hours, usual_start, hours_from from public.people;
update public.people set work_days = null, day_hours = null, usual_start = null, hours_from = null;

create function clock_test.note(test text, expected text, got text) returns void language plpgsql as $$
begin
  perform set_config('clock_test.out',
    coalesce(nullif(current_setting('clock_test.out', true), ''), '') || test || ' | ' || expected || ' | ' || got || E'\n',
    true);
end $$;

create function clock_test.id(k text) returns uuid language sql stable as $$
  select nullif(current_setting('clock_test.' || k, true), '')::uuid
$$;

-- a time of day yesterday, London time
create function clock_test.y(t time) returns timestamptz language sql stable as $$
  select ((public.london_today() - 1) + t) at time zone 'Europe/London'
$$;

create function clock_test.act_as(k text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', clock_test.id(k), 'role', 'authenticated')::text, true);
end $$;

create function clock_test.rows(test text, expected text, q text) returns void language plpgsql as $$
declare n bigint;
begin
  begin
    execute 'select count(*) from (' || q || ') s' into n;
    perform clock_test.note(test, expected, n || ' row(s)');
  exception when others then
    perform clock_test.note(test, expected, 'refused: ' || sqlerrm);
  end;
end $$;

create function clock_test.val(test text, expected text, q text) returns void language plpgsql as $$
declare v text;
begin
  begin
    execute q into v;
    perform clock_test.note(test, expected, coalesce(v, 'nothing'));
  exception when others then
    perform clock_test.note(test, expected, 'refused: ' || sqlerrm);
  end;
end $$;

-- a change or a delete: how many rows it touched, or why it was refused
create function clock_test.did(test text, expected text, q text) returns void language plpgsql as $$
declare n bigint;
begin
  begin
    execute q;
    get diagnostics n = row_count;
    perform clock_test.note(test, expected, n || ' row(s)');
  exception when others then
    perform clock_test.note(test, expected, 'refused: ' || sqlerrm);
  end;
end $$;

grant usage on schema clock_test to authenticated, anon;
grant execute on all functions in schema clock_test to authenticated, anon;

select set_config('clock_test.a', (select id::text from public.people where not is_director order by name limit 1), true);
select set_config('clock_test.dir', (select id::text from public.people where is_director order by name limit 1), true);

do $$
begin
  if exists (select 1 from public.days where person_id = clock_test.id('a') and day = public.london_today() - 1) then
    raise exception 'Not run: the designer has real time yesterday.';
  end if;
end $$;

with x as (insert into public.designs (crm_card_id, name, fee_ex_vat, crm_active)
           values ('TEST-DIR', 'Test design', 900, true) returning id)
select set_config('clock_test.design', id::text, true) from x;

-- Designer A, yesterday, finished and closed the next day: Concept 09:00-11:00 (clocked),
-- Amendments 11:00-12:00 (filled in after), Break 12:00-12:30.
with x as (insert into public.days (person_id, day, started_at, finished_at, closed_at, closed_next_day)
           values (clock_test.id('a'), public.london_today() - 1, clock_test.y('09:00'), clock_test.y('12:30'), now(), true)
           returning id)
select set_config('clock_test.a_day', id::text, true) from x;
insert into public.entries (person_id, day_id, design_id, kind, started_at, ended_at, how) values
  (clock_test.id('a'), clock_test.id('a_day'), clock_test.id('design'), 'concept',    clock_test.y('09:00'), clock_test.y('11:00'), 'clocked'),
  (clock_test.id('a'), clock_test.id('a_day'), clock_test.id('design'), 'amendments', clock_test.y('11:00'), clock_test.y('12:00'), 'filled_in_after'),
  (clock_test.id('a'), clock_test.id('a_day'), null,                    'break',      clock_test.y('12:00'), clock_test.y('12:30'), 'clocked');

-- ------------------------------------------------------------------ as designer A
set local role authenticated;
select clock_test.act_as('a');
select clock_test.val('01 acting as', 'authenticated, is designer A: true',
  $q$select current_user || ', is designer A: ' || ((select auth.uid()) = clock_test.id('a'))::text$q$);
select clock_test.rows('02 a designer reads the directors'' design list', 'refused: Directors only',
  'select * from public.director_designs()');
select clock_test.rows('03 a designer reads the directors'' people list', 'refused: Directors only',
  'select * from public.director_people(public.london_today() - 7, public.london_today())');
select clock_test.rows('04 a designer opens her own closed day again', 'refused: Directors only',
  $q$select * from public.reopen_day(clock_test.id('a_day'))$q$);
select clock_test.did('05 a designer changes an entry on her closed day', 'refused: That day is closed',
  $q$update public.entries set kind = 'general_admin' where day_id = clock_test.id('a_day') and kind = 'break'$q$);
select clock_test.did('05b a designer deletes an entry of her own', '0 row(s)',
  $q$delete from public.entries where day_id = clock_test.id('a_day') and kind = 'break'$q$);

-- ------------------------------------------------------------------ as a director
select clock_test.act_as('dir');
select clock_test.val('06 acting as a director', 'true', 'select public.is_director()::text');
select clock_test.val('07 the design: quoted 17.0, worked 3 h, of which amendments 1 h, nothing unconfirmed', '17.0, 10800, 3600, 0',
  $q$select hours_quoted || ', ' || worked_seconds || ', ' || amendments_seconds || ', ' || unconfirmed_seconds
     from public.director_designs() where design_id = clock_test.id('design')$q$);
select clock_test.val('08 the list has every design', 'true',
  $q$select (count(*) = (select count(*) from public.designs))::text from public.director_designs()$q$);
select clock_test.val('09 designer A yesterday: designs 3 h, non-billable 30 min, filled in 1 h, 1 day, 1 not closed on the day',
  '10800, 1800, 3600, 0, 1, 1, 0',
  $q$select design_seconds || ', ' || other_seconds || ', ' || filled_seconds || ', ' || unconfirmed_seconds || ', ' ||
            days || ', ' || days_not_closed_on_the_day || ', ' || days_clock_left_running
     from public.director_people(public.london_today() - 1, public.london_today() - 1)
     where person_id = clock_test.id('a')$q$);
select clock_test.rows('10 a week with none of her days in it has no row for her', '0 row(s)',
  $q$select 1 from public.director_people(public.london_today() - 30, public.london_today() - 20)
     where person_id = clock_test.id('a')$q$);
select clock_test.rows('11 the director reads her entries', '3 row(s)',
  $q$select 1 from public.entries where day_id = clock_test.id('a_day')$q$);
select clock_test.did('12 the director shortens her break to 12:20', '1 row(s)',
  $q$update public.entries set ended_at = clock_test.y('12:20')
     where day_id = clock_test.id('a_day') and kind = 'break'$q$);
select clock_test.val('13 the old version is kept, with who changed it', 'update, by the director: true, was 12:30',
  $q$select action || ', by the director: ' || (changed_by = clock_test.id('dir'))::text || ', was ' ||
            to_char((before->>'ended_at')::timestamptz at time zone 'Europe/London', 'HH24:MI')
     from public.entry_changes c join public.entries e on e.id = c.entry_id
     where e.day_id = clock_test.id('a_day')$q$);
select clock_test.did('14 the director stretches Concept over Amendments (overlap)', 'refused: conflicting key value',
  $q$update public.entries set ended_at = clock_test.y('11:30')
     where day_id = clock_test.id('a_day') and kind = 'concept'$q$);
select clock_test.did('15 the director deletes the break', '1 row(s)',
  $q$delete from public.entries where day_id = clock_test.id('a_day') and kind = 'break'$q$);
select clock_test.val('16 the deleted entry is kept in the history too', '1',
  $q$select count(*)::text from public.entry_changes where action = 'delete' and (before->>'day_id')::uuid = clock_test.id('a_day')$q$);
select clock_test.rows('17 the director opens the day again', '1 row(s)',
  $q$select * from public.reopen_day(clock_test.id('a_day'))$q$);
select clock_test.rows('18 opening it a second time', 'refused: That day is not finished',
  $q$select * from public.reopen_day(clock_test.id('a_day'))$q$);

-- ------------------------------------------------------------------ as designer A again
select clock_test.act_as('a');
select clock_test.val('19 she is now asked to finish that day again', 'true',
  $q$select ((c->'stale'->'day'->>'id')::uuid = clock_test.id('a_day'))::text from public.my_clock() c$q$);
select clock_test.rows('20 and can add the half hour back herself', '1 row(s)',
  $q$select * from public.fill_gap(clock_test.id('a_day'), clock_test.y('12:00'), clock_test.y('12:30'), null, 'break')$q$);
select clock_test.rows('21 and finish it', '1 row(s)',
  $q$select * from public.finish_day(clock_test.id('a_day'), clock_test.y('12:30'))$q$);

-- ------------------------------------------------------------------ tidy up
reset role;
select set_config('request.jwt.claims', '', true);
delete from public.entry_changes where (before->>'day_id')::uuid = clock_test.id('a_day');
delete from public.entries where day_id = clock_test.id('a_day');
delete from public.days where id = clock_test.id('a_day');
delete from public.designs where crm_card_id = 'TEST-DIR';
update public.people p
set work_days = h.work_days, day_hours = h.day_hours, usual_start = h.usual_start, hours_from = h.hours_from
from clock_test.hours h where h.id = p.id;
drop schema clock_test cascade;

select split_part(l, ' | ', 1) as test,
       split_part(l, ' | ', 2) as expected,
       split_part(l, ' | ', 3) as got,
       case when split_part(l, ' | ', 3) like split_part(l, ' | ', 2) || '%' then 'ok' else 'CHECK' end as result
from regexp_split_to_table(trim(trailing E'\n' from current_setting('clock_test.out')), E'\n') as l;
