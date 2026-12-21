-- Proves 012: the survey date on a design, and directors' own time (typed in, or run as a clock),
-- which only directors can see or write and which never counts in a design's hours.
-- Run the whole file at once in the SQL editor. It makes its own test rows and removes them again.
-- It REFUSES to run if any clock of either sort is running, or the first director has a day today.
-- Read the result table: "got" should start with "expected" on every line.

create schema dtime_test;

create function dtime_test.note(test text, expected text, got text) returns void language plpgsql as $$
begin
  perform set_config('dtime_test.out',
    coalesce(nullif(current_setting('dtime_test.out', true), ''), '') || test || ' | ' || expected || ' | ' || got || E'\n',
    true);
end $$;

create function dtime_test.id(k text) returns uuid language sql stable as $$
  select nullif(current_setting('dtime_test.' || k, true), '')::uuid
$$;

create function dtime_test.act_as(k text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('sub', dtime_test.id(k), 'role', 'authenticated')::text, true);
end $$;

create function dtime_test.rows(test text, expected text, q text) returns void language plpgsql as $$
declare n bigint;
begin
  begin
    execute 'select count(*) from (' || q || ') s' into n;
    perform dtime_test.note(test, expected, n || ' row(s)');
  exception when others then
    perform dtime_test.note(test, expected, 'refused: ' || sqlerrm);
  end;
end $$;

create function dtime_test.val(test text, expected text, q text) returns void language plpgsql as $$
declare v text;
begin
  begin
    execute q into v;
    perform dtime_test.note(test, expected, coalesce(v, 'nothing'));
  exception when others then
    perform dtime_test.note(test, expected, 'refused: ' || sqlerrm);
  end;
end $$;

grant usage on schema dtime_test to authenticated, anon;
grant execute on all functions in schema dtime_test to authenticated, anon;

select set_config('dtime_test.a',    (select id::text from public.people where not is_director order by name limit 1), true);
select set_config('dtime_test.dir',  (select id::text from public.people where is_director order by name limit 1), true);
select set_config('dtime_test.dir2', (select id::text from public.people where is_director order by name offset 1 limit 1), true);

do $$
begin
  if exists (select 1 from public.entries where ended_at is null)
     or exists (select 1 from public.director_time where seconds is null)
     or exists (select 1 from public.days where person_id = dtime_test.id('dir') and day >= public.london_today() - 1) then
    raise exception 'Not run: a clock is running, or the first director has a day today or yesterday.';
  end if;
end $$;

with x as (insert into public.designs (crm_card_id, name, fee_ex_vat, crm_active, survey_date)
           values ('TEST-DTIME', 'Test design', 900, true, public.london_today() - 10) returning id)
select set_config('dtime_test.design', id::text, true) from x;

-- one row already there, so "sees nothing" below means something
insert into public.director_time (person_id, design_id, kind, day, seconds, how)
values (dtime_test.id('dir2'), dtime_test.id('design'), 'meeting', public.london_today() - 5, 1800, 'typed');

-- ------------------------------------------------------------------ as a designer
set local role authenticated;
select dtime_test.act_as('a');

select dtime_test.rows('01 a designer reads directors'' time', '0 row(s)', 'select 1 from public.director_time');
select dtime_test.rows('02 a designer starts a directors'' clock', 'refused: Directors only',
  $q$select * from public.director_time_start(dtime_test.id('design'), 'survey')$q$);
select dtime_test.rows('03 a designer types directors'' time in', 'refused: Directors only',
  $q$select * from public.director_time_add(dtime_test.id('design'), 'survey', null, public.london_today(), 60)$q$);
select dtime_test.rows('04 a designer deletes directors'' time', 'refused: Directors only',
  $q$select public.director_time_delete((select id from public.director_time limit 1))$q$);
select dtime_test.rows('05 a designer reads the directors'' Designs table', 'refused: Directors only', 'select * from public.director_designs()');

-- ------------------------------------------------------------------ as a director
select dtime_test.act_as('dir');

select dtime_test.rows('06 "Other" with no note', 'refused: "Other" needs a few words',
  $q$select * from public.director_time_add(dtime_test.id('design'), 'other', ' ', public.london_today(), 60)$q$);
select dtime_test.rows('07 a date in the future', 'refused: The date cannot be in the future',
  $q$select * from public.director_time_add(dtime_test.id('design'), 'survey', null, public.london_today() + 1, 60)$q$);
select dtime_test.rows('08 no length', 'refused: Say how long it took',
  $q$select * from public.director_time_add(dtime_test.id('design'), 'survey', null, public.london_today(), 0)$q$);
select dtime_test.rows('09 a kind that is not on the list', 'refused: Choose Survey, Meeting, Concept costings or Other',
  $q$select * from public.director_time_add(dtime_test.id('design'), 'concept', null, public.london_today(), 60)$q$);
select dtime_test.val('09b an hour of concept costings yesterday', '3600, concept_costings',
  $q$with x as (select * from public.director_time_add(dtime_test.id('design'), 'concept_costings', null, public.london_today() - 1, 60))
     select seconds || ', ' || kind from x$q$);
select dtime_test.rows('09c taken away again', '1 row(s)',
  $q$select public.director_time_delete((select id from public.director_time where kind = 'concept_costings'))$q$);
select dtime_test.rows('10 no design', 'refused: Choose a design first',
  $q$select * from public.director_time_add(null, 'survey', null, public.london_today(), 60)$q$);
select dtime_test.val('11 a 90-minute survey three days ago, typed in', '5400, typed',
  $q$select seconds || ', ' || how from public.director_time_add(dtime_test.id('design'), 'survey', null, public.london_today() - 3, 90)$q$);
select set_config('dtime_test.typed', (select id::text from public.director_time where person_id = dtime_test.id('dir') and how = 'typed'), true);

select dtime_test.val('12 start a clock: Survey', 'running, clocked',
  $q$select case when seconds is null then 'running' else 'stopped' end || ', ' || how from public.director_time_start(dtime_test.id('design'), 'survey')$q$);
select dtime_test.rows('13 start another (Meeting)', '1 row(s)',
  $q$select * from public.director_time_start(dtime_test.id('design'), 'meeting')$q$);
select dtime_test.val('13b the first was stopped: one is running', '1 running, 1 stopped',
  $q$select count(*) filter (where seconds is null) || ' running, ' || count(*) filter (where seconds is not null) || ' stopped'
     from public.director_time where person_id = dtime_test.id('dir') and how = 'clocked'$q$);
select dtime_test.rows('14 writes straight into the table', 'refused',
  $q$insert into public.director_time (person_id, design_id, kind, day, seconds) values (dtime_test.id('dir'), dtime_test.id('design'), 'survey', public.london_today(), 60) returning 1$q$);
select dtime_test.rows('15 changes the table directly', 'refused',
  $q$update public.director_time set seconds = 1 where person_id = dtime_test.id('dir') returning 1$q$);
select dtime_test.rows('16 changes a clock that is still running', 'refused: That clock is still running',
  $q$select * from public.director_time_change((select id from public.director_time where seconds is null), dtime_test.id('design'), 'meeting', null, public.london_today(), 30)$q$);
select dtime_test.rows('17 starts the ordinary clock on the design', '1 row(s)',
  $q$select * from public.clock_start(dtime_test.id('design'), 'concept')$q$);
select dtime_test.val('17b that stopped the directors'' clock', '0 directors'' clocks, 1 ordinary',
  $q$select (select count(*) from public.director_time where seconds is null) || ' directors'' clocks, ' ||
            (select count(*) from public.entries where ended_at is null) || ' ordinary'$q$);
select dtime_test.rows('18 starts a directors'' clock', '1 row(s)',
  $q$select * from public.director_time_start(dtime_test.id('design'), 'survey')$q$);
select dtime_test.val('18b that stopped the ordinary clock', '1 directors'' clocks, 0 ordinary',
  $q$select (select count(*) from public.director_time where seconds is null) || ' directors'' clocks, ' ||
            (select count(*) from public.entries where ended_at is null) || ' ordinary'$q$);
select dtime_test.val('19 Stop', 'true',
  $q$select (seconds >= 1)::text from public.director_time_stop()$q$);
select dtime_test.rows('20 Stop again', 'refused: There is no clock running', 'select * from public.director_time_stop()');
select dtime_test.val('21 the Designs table: survey date, directors'' time on its own, none of it in "worked"', 'true, true, true',
  $q$select (survey_date = public.london_today() - 10)::text || ', ' || (directors_seconds between 7200 and 7260)::text || ', ' || (worked_seconds < 60)::text
     from public.director_designs() where design_id = dtime_test.id('design')$q$);
select dtime_test.val('22 what the Finance base reads has none of it either', 'true',
  $q$select (hours_worked < 0.05)::text from public.report_designs() where crm_card_id = 'TEST-DTIME'$q$);
select dtime_test.val('23 change the typed one to a 2-hour meeting', '7200, meeting',
  $q$select seconds || ', ' || kind from public.director_time_change(dtime_test.id('typed'), dtime_test.id('design'), 'meeting', null, public.london_today() - 3, 120)$q$);

-- ------------------------------------------------------------------ the other director
select dtime_test.act_as('dir2');
select dtime_test.rows('24 the other director sees all of it', '5 row(s)', 'select 1 from public.director_time');
select dtime_test.val('25 and may put the first director''s entry right', '3600',
  $q$select seconds::text from public.director_time_change(dtime_test.id('typed'), dtime_test.id('design'), 'meeting', null, public.london_today() - 3, 60)$q$);
select dtime_test.rows('26 or delete it', '1 row(s)', $q$select public.director_time_delete(dtime_test.id('typed'))$q$);
select dtime_test.rows('27 deleting it twice', 'refused: That entry is not there any more', $q$select public.director_time_delete(dtime_test.id('typed'))$q$);
select dtime_test.rows('28 runs the timer''s job for forgotten clocks', 'refused', 'select public.director_time_stop_due()');

-- ------------------------------------------------------------------ a forgotten clock (as the timer)
reset role;
select set_config('request.jwt.claims', '', true);
insert into public.director_time (person_id, design_id, kind, day, started_at, how)
values (dtime_test.id('dir'), dtime_test.id('design'), 'survey', public.london_today() - 2,
        ((public.london_today() - 2) + time '10:00') at time zone 'Europe/London', 'clocked');
insert into public.director_time (person_id, design_id, kind, day, started_at, how)
values (dtime_test.id('dir2'), dtime_test.id('design'), 'survey', public.london_today(), now(), 'clocked');
select dtime_test.val('29 the timer stops the clock started at 10:00 two days ago, not the one started today', '1',
  'select public.director_time_stop_due()::text');
select dtime_test.val('30 it was stopped at that midnight (14 hours) and marked; today''s is still running', '50400, true, 1 running',
  $q$select t.seconds || ', ' || t.left_running || ', ' || (select count(*) from public.director_time where seconds is null) || ' running'
     from public.director_time t where t.day = public.london_today() - 2 and t.person_id = dtime_test.id('dir')$q$);

set local role authenticated;
select dtime_test.act_as('dir');
select dtime_test.val('31 giving the real length takes the mark off', '5400, false',
  $q$select seconds || ', ' || left_running from public.director_time_change(
       (select id from public.director_time where left_running), dtime_test.id('design'), 'survey', null, public.london_today() - 2, 90)$q$);

-- ------------------------------------------------------------------ not logged in
set local role anon;
select dtime_test.rows('32 not logged in reads directors'' time', 'refused', 'select 1 from public.director_time');
select dtime_test.rows('33 not logged in starts a directors'' clock', 'refused',
  $q$select * from public.director_time_start(dtime_test.id('design'), 'survey')$q$);

-- ------------------------------------------------------------------ tidy up
reset role;
delete from public.director_time where design_id = dtime_test.id('design');
delete from public.entries where design_id = dtime_test.id('design');
delete from public.days where person_id = dtime_test.id('dir') and day = public.london_today();
delete from public.designs where crm_card_id = 'TEST-DTIME';
drop schema dtime_test cascade;

select split_part(l, ' | ', 1) as test,
       split_part(l, ' | ', 2) as expected,
       split_part(l, ' | ', 3) as got,
       case when split_part(l, ' | ', 3) like split_part(l, ' | ', 2) || '%' then 'ok' else 'CHECK' end as result
from regexp_split_to_table(trim(trailing E'\n' from current_setting('dtime_test.out')), E'\n') as l;
