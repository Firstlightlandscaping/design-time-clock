-- Proves the report routes (009): only a director or a report reader can use them, the sums are
-- right, and a report reader can read nothing else and write nothing.
-- Run the whole file at once in the SQL editor. It makes its own test rows and removes them again.
-- It REFUSES to run if the first designer has time recorded in the week that holds yesterday.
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

-- two made-up logins with no row in "people": one is a report reader, one is nobody
select set_config('clock_test.a_name', (select name from public.people where id = clock_test.id('a')), true);
select set_config('clock_test.rep', gen_random_uuid()::text, true);
select set_config('clock_test.nobody', gen_random_uuid()::text, true);
insert into public.report_readers (user_id, note) values (clock_test.id('rep'), 'TEST');

do $$
begin
  if exists (select 1 from public.days where person_id = clock_test.id('a')
             and date_trunc('week', day) = date_trunc('week', public.london_today() - 1)) then
    raise exception 'Not run: the designer has real time in the week that holds yesterday.';
  end if;
end $$;

with x as (insert into public.designs (crm_card_id, name, fee_ex_vat, crm_active)
           values ('TEST-REP', 'Test design', 900, true) returning id)
select set_config('clock_test.design', id::text, true) from x;

-- Designer A, yesterday, 09:00 to 13:00, finished and closed the next day:
-- Concept 09:00-11:00 (clocked), Amendments 11:00-12:00 (filled in after), Break 12:00-12:30,
-- Concept 12:30-13:00 on a clock the system stopped and she has not confirmed.
with x as (insert into public.days (person_id, day, started_at, finished_at, closed_at, closed_next_day)
           values (clock_test.id('a'), public.london_today() - 1, clock_test.y('09:00'), clock_test.y('13:00'), now(), true)
           returning id)
select set_config('clock_test.a_day', id::text, true) from x;
insert into public.entries (person_id, day_id, design_id, kind, started_at, ended_at, how, force_stopped) values
  (clock_test.id('a'), clock_test.id('a_day'), clock_test.id('design'), 'concept',    clock_test.y('09:00'), clock_test.y('11:00'), 'clocked', false),
  (clock_test.id('a'), clock_test.id('a_day'), clock_test.id('design'), 'amendments', clock_test.y('11:00'), clock_test.y('12:00'), 'filled_in_after', false),
  (clock_test.id('a'), clock_test.id('a_day'), null,                    'break',      clock_test.y('12:00'), clock_test.y('12:30'), 'clocked', false),
  (clock_test.id('a'), clock_test.id('a_day'), clock_test.id('design'), 'concept',    clock_test.y('12:30'), clock_test.y('13:00'), 'clocked', true);

-- ------------------------------------------------------------------ as designer A
set local role authenticated;
select clock_test.act_as('a');
select clock_test.val('01 acting as', 'authenticated, is designer A: true',
  $q$select current_user || ', is designer A: ' || ((select auth.uid()) = clock_test.id('a'))::text$q$);
select clock_test.rows('02 a designer reads the design report', 'refused: Reports only',
  'select * from public.report_designs()');
select clock_test.rows('03 a designer reads the weeks report', 'refused: Reports only',
  'select * from public.report_weeks()');
select clock_test.rows('04 a designer reads the list of report readers', 'refused: permission denied',
  'select * from public.report_readers');

-- ------------------------------------------------------------------ as a login that is nobody
select clock_test.act_as('nobody');
select clock_test.rows('05 a login that is nobody reads the design report', 'refused: Reports only',
  'select * from public.report_designs()');
select clock_test.rows('06 a login that is nobody reads the weeks report', 'refused: Reports only',
  'select * from public.report_weeks()');

-- ------------------------------------------------------------------ as the report reader
select clock_test.act_as('rep');
select clock_test.val('07 acting as the report reader, who is not a director', 'true, false',
  $q$select public.can_read_reports()::text || ', ' || public.is_director()::text$q$);
select clock_test.val('08 the design: Active, quoted 17.0, worked 3 h, amendments 1 h, not confirmed 30 min, left 14 h',
  'Active, 17.0, 3.00, 1.00, 0.50, 14.00',
  $q$select state || ', ' || hours_quoted || ', ' || hours_worked || ', ' || amendment_hours || ', ' ||
            hours_not_confirmed || ', ' || hours_left
     from public.report_designs() where crm_card_id = 'TEST-REP'$q$);
select clock_test.val('09 the design report has every design, each once', 'true',
  $q$select (count(*) = (select count(*) from public.designs) and count(*) = count(distinct crm_card_id))::text
     from public.report_designs()$q$);
select clock_test.val('10 her week: on the clock 4 h, designs 3 h, non-billable 30 min, filled in 1 h, not confirmed 30 min, 1 day, 0 unfinished, 1 late',
  '4.00, 3.00, 0.50, 1.00, 0.50, 1, 0, 1',
  $q$select hours_on_the_clock || ', ' || hours_on_designs || ', ' || hours_non_billable || ', ' ||
            hours_filled_in_afterwards || ', ' || hours_not_confirmed || ', ' || days_worked || ', ' ||
            days_not_finished || ', ' || days_not_closed_on_the_day
     from public.report_weeks(public.london_today() - 1)
     where person = current_setting('clock_test.a_name')$q$);
select clock_test.val('11 the week starts on the Monday and the key is name plus that date', 'true, true',
  $q$select (week_starting = date_trunc('week', public.london_today() - 1)::date)::text || ', ' ||
            (key = person || ' ' || to_char(week_starting, 'YYYY-MM-DD'))::text
     from public.report_weeks(public.london_today() - 1)
     where person = current_setting('clock_test.a_name')$q$);
select clock_test.rows('12 with no date given it still has her week', '1 row(s)',
  $q$select 1 from public.report_weeks()
     where person = current_setting('clock_test.a_name')$q$);
select clock_test.rows('13 the report reader reads the entries', '0 row(s)', 'select 1 from public.entries');
select clock_test.rows('14 the report reader reads the days', '0 row(s)', 'select 1 from public.days');
select clock_test.rows('15 the report reader reads the people', '0 row(s)', 'select 1 from public.people');
select clock_test.rows('16 the report reader reads the change history', '0 row(s)', 'select 1 from public.entry_changes');
select clock_test.rows('17 the report reader reads the list of report readers', 'refused: permission denied',
  'select * from public.report_readers');
select clock_test.rows('18 the report reader uses the directors'' design list', 'refused: Directors only',
  'select * from public.director_designs()');
select clock_test.did('19 the report reader adds a day for itself', 'refused',
  $q$insert into public.days (person_id, day) values (clock_test.id('rep'), public.london_today())$q$);
select clock_test.did('20 the report reader changes her entries', '0 row(s)',
  $q$update public.entries set note = 'x' where day_id = clock_test.id('a_day')$q$);
select clock_test.did('21 the report reader deletes her entries', '0 row(s)',
  $q$delete from public.entries where day_id = clock_test.id('a_day')$q$);
select clock_test.did('22 the report reader changes a design', 'refused: permission denied',
  $q$update public.designs set name = 'x' where crm_card_id = 'TEST-REP'$q$);

-- ------------------------------------------------------------------ as a director
select clock_test.act_as('dir');
select clock_test.val('23 a director can read both reports too', 'true, true',
  $q$select ((select count(*) from public.report_designs()) > 0)::text || ', ' ||
            ((select count(*) from public.report_weeks(public.london_today() - 1)) > 0)::text$q$);

-- ------------------------------------------------------------------ tidy up
reset role;
select set_config('request.jwt.claims', '', true);
delete from public.report_readers where note = 'TEST';
delete from public.entries where day_id = clock_test.id('a_day');
delete from public.days where id = clock_test.id('a_day');
delete from public.designs where crm_card_id = 'TEST-REP';
update public.people p
set work_days = h.work_days, day_hours = h.day_hours, usual_start = h.usual_start, hours_from = h.hours_from
from clock_test.hours h where h.id = p.id;
drop schema clock_test cascade;

select split_part(l, ' | ', 1) as test,
       split_part(l, ' | ', 2) as expected,
       split_part(l, ' | ', 3) as got,
       case when split_part(l, ' | ', 3) like split_part(l, ' | ', 2) || '%' then 'ok' else 'CHECK' end as result
from regexp_split_to_table(trim(trailing E'\n' from current_setting('clock_test.out')), E'\n') as l;
