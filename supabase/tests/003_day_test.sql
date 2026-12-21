-- Proves the day rules (006): the 16:30 stop, the gap rule, Finish day and the next-morning check.
-- Run the whole file at once in the SQL editor. It makes its own test rows and removes them again.
-- It REFUSES to run if either designer has time recorded yesterday or today, or if anyone has a
-- clock running, because it runs the stop-the-forgotten-clocks job for real.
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

grant usage on schema clock_test to authenticated, anon;
grant execute on all functions in schema clock_test to authenticated, anon;

select set_config('clock_test.a', (select id::text from public.people where not is_director order by name limit 1), true);
select set_config('clock_test.b', (select id::text from public.people where not is_director order by name offset 1 limit 1), true);

do $$
begin
  if exists (select 1 from public.days
             where person_id in (clock_test.id('a'), clock_test.id('b')) and day >= public.london_today() - 1)
     or exists (select 1 from public.entries where ended_at is null) then
    raise exception 'Not run: a designer has real time yesterday or today, or a clock is running.';
  end if;
end $$;

with x as (insert into public.designs (crm_card_id, name, fee_ex_vat, crm_active)
           values ('TEST-DAY', 'Test design', 900, true) returning id)
select set_config('clock_test.design', id::text, true) from x;

-- Designer A, yesterday: started a clock at 13:10 and forgot it.
with x as (insert into public.days (person_id, day, started_at)
           values (clock_test.id('a'), public.london_today() - 1, clock_test.y('13:10')) returning id)
select set_config('clock_test.a_day', id::text, true) from x;
insert into public.entries (person_id, day_id, design_id, kind, started_at)
values (clock_test.id('a'), clock_test.id('a_day'), clock_test.id('design'), 'concept', clock_test.y('13:10'));

-- Designer B, yesterday: 09:00-10:00, 10:05-10:30 (5 minutes with no clock), 11:00-12:00 (30 minutes
-- with no clock), and never pressed Finish day. The 10:30 stop is 456 millionths of a second past the
-- half hour, as a real clock's would be; a browser would hand back 10:30:00.000.
with x as (insert into public.days (person_id, day, started_at)
           values (clock_test.id('b'), public.london_today() - 1, clock_test.y('09:00')) returning id)
select set_config('clock_test.b_day', id::text, true) from x;
insert into public.entries (person_id, day_id, design_id, kind, started_at, ended_at) values
  (clock_test.id('b'), clock_test.id('b_day'), clock_test.id('design'), 'concept', clock_test.y('09:00'), clock_test.y('10:00')),
  (clock_test.id('b'), clock_test.id('b_day'), null,                    'break',   clock_test.y('10:05'), clock_test.y('10:30') + interval '456 microseconds'),
  (clock_test.id('b'), clock_test.id('b_day'), clock_test.id('design'), 'concept', clock_test.y('11:00'), clock_test.y('12:00'));

-- ------------------------------------------------------------------ the job that stops forgotten clocks
select clock_test.val('01 the job stops the one forgotten clock', '1', 'select public.force_stop_due()::text');
select clock_test.val('02 it was stopped at 16:30 and marked', '16:30, true',
  $q$select to_char(ended_at at time zone 'Europe/London', 'HH24:MI') || ', ' || force_stopped::text
     from public.entries where day_id = clock_test.id('a_day')$q$);
select clock_test.val('03 the day is flagged', 'true',
  $q$select clock_left_running::text from public.days where id = clock_test.id('a_day')$q$);
select clock_test.val('04 run again: nothing more to stop', '0', 'select public.force_stop_due()::text');

-- ------------------------------------------------------------------ as designer A, the next morning
set local role authenticated;
select clock_test.act_as('a');

select clock_test.val('05 acting as', 'authenticated, is designer A: true',
  $q$select current_user || ', is designer A: ' || ((select auth.uid()) = clock_test.id('a'))::text$q$);
select clock_test.rows('06 A runs the stop job herself', 'refused', 'select public.force_stop_due()');
select clock_test.val('07 my_clock shows the day left open', 'yesterday: true, entries: 1, gap limit: 600',
  $q$select 'yesterday: ' || ((c->'stale'->'day'->>'day')::date = public.london_today() - 1)::text ||
            ', entries: ' || jsonb_array_length(c->'stale'->'entries') || ', gap limit: ' || (c->>'gap_seconds')
     from public.my_clock() c$q$);
select clock_test.val('08 the stopped stretch is not in the design total yet (only B''s 2 h)', '7200',
  $q$select worked_seconds::text from public.design_totals() where design_id = clock_test.id('design')$q$);
select clock_test.rows('09 A starts a clock today with yesterday still open', 'refused',
  $q$select * from public.clock_start(null, 'break')$q$);
select clock_test.rows('10 A finishes yesterday without saying when', 'refused',
  $q$select * from public.finish_day(clock_test.id('a_day'))$q$);
select clock_test.rows('11 A says she finished at 17:00, after the stop', 'refused',
  $q$select * from public.finish_day(clock_test.id('a_day'), clock_test.y('17:00'))$q$);
select clock_test.rows('12 A says she finished at 13:00, before that clock started', 'refused',
  $q$select * from public.finish_day(clock_test.id('a_day'), clock_test.y('13:00'))$q$);
select clock_test.rows('13 A says she finished at 15:00', '1 row(s)',
  $q$select * from public.finish_day(clock_test.id('a_day'), clock_test.y('15:00'))$q$);
select clock_test.val('14 the clock now ends at 15:00 and is confirmed', '15:00, true',
  $q$select to_char(ended_at at time zone 'Europe/London', 'HH24:MI') || ', ' || (end_confirmed_at is not null)::text
     from public.entries where day_id = clock_test.id('a_day')$q$);
select clock_test.val('15 the day: finished 15:00, closed, closed next day, clock left running',
  '15:00, true, true, true',
  $q$select to_char(finished_at at time zone 'Europe/London', 'HH24:MI') || ', ' || (closed_at is not null)::text ||
            ', ' || closed_next_day::text || ', ' || clock_left_running::text
     from public.days where id = clock_test.id('a_day')$q$);
select clock_test.val('16 the design total now has A''s 1 h 50 as well', '13800',
  $q$select worked_seconds::text from public.design_totals() where design_id = clock_test.id('design')$q$);
select clock_test.rows('17 A starts Concept today', '1 row(s)',
  $q$select * from public.clock_start(clock_test.id('design'), 'concept')$q$);
select clock_test.rows('18 A presses Finish day with the clock running', '1 row(s)',
  $q$select * from public.finish_day((select id from public.days where day = public.london_today()))$q$);
select clock_test.val('19 that stopped the clock and closed today, on the day', 'running: 0, closed: true, next day: false',
  $q$select 'running: ' || (select count(*) from public.entries where ended_at is null) ||
            ', closed: ' || (closed_at is not null)::text || ', next day: ' || closed_next_day::text
     from public.days where day = public.london_today()$q$);
select clock_test.rows('20 A starts a clock after finishing her day', 'refused',
  $q$select * from public.clock_start(null, 'break')$q$);
select clock_test.rows('21 A adds time to her closed yesterday', 'refused',
  $q$select * from public.fill_gap(clock_test.id('a_day'), clock_test.y('15:00'), clock_test.y('15:30'), null, 'break')$q$);
select clock_test.rows('22 A finishes yesterday a second time', 'refused',
  $q$select * from public.finish_day(clock_test.id('a_day'), clock_test.y('15:00'))$q$);

-- ------------------------------------------------------------------ as designer B, the next morning
select clock_test.act_as('b');
select clock_test.val('23 B''s my_clock shows her open yesterday, 3 entries', 'true, 3',
  $q$select ((c->'stale'->'day'->>'id')::uuid = clock_test.id('b_day'))::text || ', ' ||
            jsonb_array_length(c->'stale'->'entries')
     from public.my_clock() c$q$);
select clock_test.val('24 B finishes at 12:00 with 30 minutes unexplained', 'refused: There is time with no clock from 10:30',
  $q$select id::text from public.finish_day(clock_test.id('b_day'), clock_test.y('12:00'))$q$);
select clock_test.rows('25 B fills a stretch that overlaps a clock', 'refused',
  $q$select * from public.fill_gap(clock_test.id('b_day'), clock_test.y('10:20'), clock_test.y('10:50'), null, 'break')$q$);
select clock_test.rows('26 B fills it as "Other" with no note', 'refused',
  $q$select * from public.fill_gap(clock_test.id('b_day'), clock_test.y('10:30'), clock_test.y('11:00'), null, 'other')$q$);
select clock_test.rows('27 B fills time on A''s day', 'refused',
  $q$select * from public.fill_gap(clock_test.id('a_day'), clock_test.y('15:00'), clock_test.y('15:30'), null, 'break')$q$);
select clock_test.rows('28 B fills time dated today on yesterday''s day', 'refused',
  $q$select * from public.fill_gap(clock_test.id('b_day'), clock_test.y('23:50'), clock_test.y('23:50') + interval '15 minutes', null, 'break')$q$);
select clock_test.rows('29 B says 10:30-10:45 was an enquiry (given to the millisecond, as a browser does)', '1 row(s)',
  $q$select * from public.fill_gap(clock_test.id('b_day'), clock_test.y('10:30'), clock_test.y('10:45'), null, 'enquiry')$q$);
select clock_test.rows('30 and 10:45-11:00 was Other on the design, with a note', '1 row(s)',
  $q$select * from public.fill_gap(clock_test.id('b_day'), clock_test.y('10:45'), clock_test.y('11:00'),
                                   clock_test.id('design'), 'design_other', 'Looking at levels')$q$);
select clock_test.val('31 both are marked filled in after', '2',
  $q$select count(*)::text from public.entries where day_id = clock_test.id('b_day') and how = 'filled_in_after'$q$);
select clock_test.val('31b the first starts exactly where the 10:30 clock stopped', 'true',
  $q$select (f.started_at = c.ended_at)::text from public.entries f, public.entries c
     where f.day_id = clock_test.id('b_day') and f.kind = 'enquiry'
       and c.day_id = clock_test.id('b_day') and c.kind = 'break'$q$);
select clock_test.val('32 B finishes at 12:30: 30 minutes after her last clock', 'refused: There is time with no clock from 12:00',
  $q$select id::text from public.finish_day(clock_test.id('b_day'), clock_test.y('12:30'))$q$);
select clock_test.val('33 B finishes at 11:30: before her last clock ended', 'refused: You had a clock running until 12:00',
  $q$select id::text from public.finish_day(clock_test.id('b_day'), clock_test.y('11:30'))$q$);
select clock_test.rows('34 B finishes at 12:05 (the 5-minute gaps are let through)', '1 row(s)',
  $q$select * from public.finish_day(clock_test.id('b_day'), clock_test.y('12:05'))$q$);
select clock_test.val('35 the day: closed next day, no clock left running', 'true, false',
  $q$select closed_next_day::text || ', ' || clock_left_running::text from public.days where id = clock_test.id('b_day')$q$);
select clock_test.rows('36 B starts Break today', '1 row(s)', $q$select * from public.clock_start(null, 'break')$q$);
select clock_test.rows('37 B sees only her own two days', '2 row(s)', 'select 1 from public.days');

-- ------------------------------------------------------------------ not logged in
set local role anon;
select set_config('request.jwt.claims', '', true);
select clock_test.rows('38 not logged in finishes a day', 'refused',
  $q$select * from public.finish_day(clock_test.id('b_day'))$q$);
select clock_test.rows('39 not logged in fills a gap', 'refused',
  $q$select * from public.fill_gap(clock_test.id('b_day'), clock_test.y('12:05'), clock_test.y('12:10'), null, 'break')$q$);

-- ------------------------------------------------------------------ tidy up
reset role;
delete from public.entries where person_id in (clock_test.id('a'), clock_test.id('b'))
  and day_id in (select id from public.days where day >= public.london_today() - 1);
delete from public.days where person_id in (clock_test.id('a'), clock_test.id('b')) and day >= public.london_today() - 1;
delete from public.designs where crm_card_id = 'TEST-DAY';
update public.people p
set work_days = h.work_days, day_hours = h.day_hours, usual_start = h.usual_start, hours_from = h.hours_from
from clock_test.hours h where h.id = p.id;
drop schema clock_test cascade;

select split_part(l, ' | ', 1) as test,
       split_part(l, ' | ', 2) as expected,
       split_part(l, ' | ', 3) as got,
       case when split_part(l, ' | ', 3) like split_part(l, ' | ', 2) || '%' then 'ok' else 'CHECK' end as result
from regexp_split_to_table(trim(trailing E'\n' from current_setting('clock_test.out')), E'\n') as l;
