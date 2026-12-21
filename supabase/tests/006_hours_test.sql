-- Proves the set hours (010) and what the reminders are made from (011): a working day with no
-- clock must be answered, a short day must be explained, the directors' "today", who is told what
-- and when, and that nobody logged in can touch the reminder lists.
-- Run the whole file at once in the SQL editor. It makes its own test rows and removes them again.
-- For the length of the test the two designers are given made-up hours (every day of the week,
-- 8 hours and 6.5 hours); their real hours are put back at the end.
-- It REFUSES to run if either designer has time or a day off recorded in the last ten days, or if
-- anyone has a clock running.
-- It never sends a reminder: it only asks what would be due at made-up times of day.
-- Read the result table: "got" should start with "expected" on every line.

create schema clock_test;

create function clock_test.note(test text, expected text, got text) returns void language plpgsql as $$
begin
  perform set_config('clock_test.out',
    coalesce(nullif(current_setting('clock_test.out', true), ''), '') || test || ' | ' || expected || ' | ' || got || E'\n',
    true);
end $$;

create function clock_test.id(k text) returns uuid language sql stable as $$
  select nullif(current_setting('clock_test.' || k, true), '')::uuid
$$;

-- the date n days ago, and a time of day on it, London time
create function clock_test.d(n integer) returns date language sql stable as $$
  select public.london_today() - n
$$;
create function clock_test.at(n integer, t time) returns timestamptz language sql stable as $$
  select ((public.london_today() - n) + t) at time zone 'Europe/London'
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

select set_config('clock_test.a',   (select id::text from public.people where not is_director order by name limit 1), true);
select set_config('clock_test.b',   (select id::text from public.people where not is_director order by name offset 1 limit 1), true);
select set_config('clock_test.dir', (select id::text from public.people where is_director order by name limit 1), true);

do $$
begin
  if exists (select 1 from public.days
             where person_id in (clock_test.id('a'), clock_test.id('b')) and day >= public.london_today() - 10)
     or exists (select 1 from public.days_off
                where person_id in (clock_test.id('a'), clock_test.id('b')) and day >= public.london_today() - 10)
     or exists (select 1 from public.entries where ended_at is null) then
    raise exception 'Not run: a designer has real time or a day off in the last ten days, or a clock is running.';
  end if;
end $$;

-- made-up hours for the test, and no bank holidays in the days it uses; both are put back at the end
create table clock_test.hours as select id, work_days, day_hours, usual_start, hours_from from public.people;
create table clock_test.closed as select * from public.closed_days where day >= public.london_today() - 10 and day <= public.london_today();
delete from public.closed_days where day >= public.london_today() - 10 and day <= public.london_today();
update public.people set work_days = null, day_hours = null, usual_start = null, hours_from = null;
update public.people set work_days = '{1,2,3,4,5,6,7}', day_hours = 8, usual_start = '08:00', hours_from = public.london_today() - 30
where id = clock_test.id('a');
update public.people set work_days = '{1,2,3,4,5,6,7}', day_hours = 6.5, usual_start = '08:00', hours_from = public.london_today() - 30
where id = clock_test.id('b');

with x as (insert into public.designs (crm_card_id, name, fee_ex_vat, crm_active)
           values ('TEST-HOURS', 'Test design', 900, true) returning id)
select set_config('clock_test.design', id::text, true) from x;

-- Designer A. Four days ago: a full day, finished (her first day on the clock). Three and two days
-- ago: nothing at all. Yesterday: 09:00 to 12:00 on the clock, never finished.
with x as (insert into public.days (person_id, day, started_at, finished_at, closed_at)
           values (clock_test.id('a'), clock_test.d(4), clock_test.at(4, '08:00'), clock_test.at(4, '16:00'), clock_test.at(4, '16:00'))
           returning id)
insert into public.entries (person_id, day_id, design_id, kind, started_at, ended_at)
select clock_test.id('a'), x.id, clock_test.id('design'), 'concept', clock_test.at(4, '08:00'), clock_test.at(4, '16:00') from x;
with x as (insert into public.days (person_id, day, started_at)
           values (clock_test.id('a'), clock_test.d(1), clock_test.at(1, '09:00')) returning id)
select set_config('clock_test.a_day', id::text, true) from x;
insert into public.entries (person_id, day_id, design_id, kind, started_at, ended_at)
values (clock_test.id('a'), clock_test.id('a_day'), clock_test.id('design'), 'concept', clock_test.at(1, '09:00'), clock_test.at(1, '12:00'));

-- Designer B. Four days ago: a full day, finished. Nothing since.
with x as (insert into public.days (person_id, day, started_at, finished_at, closed_at)
           values (clock_test.id('b'), clock_test.d(4), clock_test.at(4, '08:00'), clock_test.at(4, '14:30'), clock_test.at(4, '14:30'))
           returning id)
insert into public.entries (person_id, day_id, design_id, kind, started_at, ended_at)
select clock_test.id('b'), x.id, clock_test.id('design'), 'concept', clock_test.at(4, '08:00'), clock_test.at(4, '14:30') from x;

-- ------------------------------------------------------------------ as designer A
set local role authenticated;
select clock_test.act_as('a');

select clock_test.val('01 A is expected to work 8 hours today', '28800',
  $q$select public.expected_seconds(clock_test.id('a'), public.london_today())::text$q$);
select clock_test.val('02 two of her working days have no clock: 3 and 2 days ago', 'true',
  $q$select (array_agg(m.d order by m.d) = array[clock_test.d(3), clock_test.d(2)])::text from public.missed_days(clock_test.id('a')) as m (d)$q$);
select clock_test.val('03 my_clock tells the page all of it', '2, 28800, 900, 28800, 8',
  $q$select jsonb_array_length(c->'missed') || ', ' || (c->>'expected_today') || ', ' || (c->>'short_seconds') || ', ' ||
            (c->'stale'->>'expected') || ', ' || (c->'person'->>'day_hours')
     from public.my_clock() c$q$);
select clock_test.val('04 A asks how long B is meant to work', 'nothing',
  $q$select public.expected_seconds(clock_test.id('b'), public.london_today())::text$q$);
select clock_test.rows('05 A asks which days B missed', '0 row(s)',
  $q$select * from public.missed_days(clock_test.id('b'))$q$);
select clock_test.val('06 A starts a clock with yesterday still open', 'refused: An earlier day was left open',
  $q$select id::text from public.clock_start(null, 'break')$q$);
select clock_test.val('07 A finishes yesterday at 12:00: three hours on an 8-hour day', 'refused: That day is shorter than your hours',
  $q$select id::text from public.finish_day(clock_test.id('a_day'), clock_test.at(1, '12:00'))$q$);
select clock_test.rows('08 she gives a reason that is not on the list', 'refused',
  $q$select * from public.say_short(clock_test.id('a_day'), 'bored')$q$);
select clock_test.rows('09 she says "Other" without saying what', 'refused',
  $q$select * from public.say_short(clock_test.id('a_day'), 'other')$q$);
select clock_test.rows('10 she gives a reason for B''s day', 'refused',
  $q$select * from public.say_short((select id from public.days where person_id = clock_test.id('b') limit 1), 'sick')$q$);
select clock_test.val('11 she says she started at 08:30, not 09:00', '08:30',
  $q$select to_char(started_at at time zone 'Europe/London', 'HH24:MI') from public.start_earlier(clock_test.id('a_day'), clock_test.at(1, '08:30'))$q$);
select clock_test.val('12 now the half hour before her first clock has to be explained', 'refused: There is time with no clock from 08:30',
  $q$select id::text from public.finish_day(clock_test.id('a_day'), clock_test.at(1, '12:00'))$q$);
select clock_test.val('13 she moves the start to 09:30, after her first clock', 'refused: The start of a day cannot be after its first clock',
  $q$select id::text from public.start_earlier(clock_test.id('a_day'), clock_test.at(1, '09:30'))$q$);
select clock_test.val('14 she moves the start onto the day before', 'refused: The start time must be on the day itself',
  $q$select id::text from public.start_earlier(clock_test.id('a_day'), clock_test.at(2, '23:00'))$q$);
select clock_test.val('15 she puts the start back to 09:00, her first clock', '09:00',
  $q$select to_char(started_at at time zone 'Europe/London', 'HH24:MI') from public.start_earlier(clock_test.id('a_day'), clock_test.at(1, '09:00'))$q$);
select clock_test.val('16 she says why the day was short: an appointment', 'appointment',
  $q$select short_reason from public.say_short(clock_test.id('a_day'), 'appointment')$q$);
select clock_test.val('17 and now yesterday closes at 12:00, with the reason kept', 'true, appointment, true',
  $q$select (closed_at is not null)::text || ', ' || short_reason || ', ' || closed_next_day::text
     from public.finish_day(clock_test.id('a_day'), clock_test.at(1, '12:00'))$q$);

select clock_test.val('18 A starts a clock with two working days unanswered', 'refused: A working day has no clock',
  $q$select id::text from public.clock_start(null, 'break')$q$);
select clock_test.val('19 A says a day she did work was a holiday', 'refused: That is not a working day waiting for an answer',
  $q$select public.day_off(clock_test.d(4), 'holiday')::text$q$);
select clock_test.rows('20 A says "Other" for three days ago without saying what', 'refused',
  $q$select public.day_off(clock_test.d(3), 'other')$q$);
select clock_test.val('21 A says three days ago she was sick', '1',
  $q$select public.day_off(clock_test.d(3), 'sick')::text$q$);
select clock_test.val('22 A opens a day from six days ago, before her first day', 'refused: A day can only be started on the day itself',
  $q$select id::text from public.open_missed_day(clock_test.d(6), clock_test.at(6, '08:00'))$q$);
select clock_test.val('23 A opens two days ago with a start time on another day', 'refused: The start time must be on the day itself',
  $q$select id::text from public.open_missed_day(clock_test.d(2), clock_test.at(3, '08:00'))$q$);
select clock_test.val('24 A says she worked two days ago, from 08:00: the day opens, marked', 'true, false',
  $q$select opened_after::text || ', ' || (closed_at is not null)::text from public.open_missed_day(clock_test.d(2), clock_test.at(2, '08:00'))$q$);
select set_config('clock_test.a_back', (select id::text from public.days where day = clock_test.d(2)), true);
select clock_test.rows('25 nothing is waiting for an answer any more', '0 row(s)',
  $q$select * from public.missed_days(clock_test.id('a'))$q$);
select clock_test.val('26 but today still cannot start: that day is open', 'refused: An earlier day was left open',
  $q$select id::text from public.clock_start(null, 'break')$q$);
select clock_test.val('27 A closes it at 16:00 with nothing on it', 'refused: There is time with no clock from 08:00',
  $q$select id::text from public.finish_day(clock_test.id('a_back'), clock_test.at(2, '16:00'))$q$);
select clock_test.rows('28 "I did not work that day after all": the empty day goes', '1 row(s)',
  $q$select public.unopen_missed_day(clock_test.id('a_back'))$q$);
select clock_test.rows('28b and that day is waiting for an answer again', '1 row(s)',
  $q$select * from public.missed_days(clock_test.id('a'))$q$);
select clock_test.rows('29 she opens it again from 08:00', '1 row(s)',
  $q$select * from public.open_missed_day(clock_test.d(2), clock_test.at(2, '08:00'))$q$);
select set_config('clock_test.a_back', (select id::text from public.days where day = clock_test.d(2)), true);
select clock_test.val('30 and says 08:00 to 16:00 was Concept: marked filled in after', 'filled_in_after',
  $q$select how from public.fill_gap(clock_test.id('a_back'), clock_test.at(2, '08:00'), clock_test.at(2, '16:00'), clock_test.id('design'), 'concept')$q$);
select clock_test.rows('31 "I did not work that day" is refused now there is time on it', 'refused',
  $q$select public.unopen_missed_day(clock_test.id('a_back'))$q$);
select clock_test.rows('32 she gives a reason for a short day, though the day is full', '1 row(s)',
  $q$select * from public.say_short(clock_test.id('a_back'), 'holiday')$q$);
select clock_test.val('33 it closes at 16:00; a full day keeps no reason; still marked as opened afterwards', 'true, no reason, true',
  $q$select (closed_at is not null)::text || ', ' || coalesce(short_reason, 'no reason') || ', ' || opened_after::text
     from public.finish_day(clock_test.id('a_back'), clock_test.at(2, '16:00'))$q$);

select clock_test.rows('34 now A can start today', '1 row(s)',
  $q$select * from public.clock_start(clock_test.id('design'), 'concept')$q$);
select clock_test.val('35 Finish day straight away: far short of 8 hours', 'refused: That day is shorter than your hours',
  $q$select id::text from public.finish_day((select id from public.days where day = public.london_today()))$q$);
select clock_test.val('36 the refusal left her clock running', '1',
  $q$select count(*)::text from public.entries where ended_at is null$q$);
select clock_test.rows('37 she says she is going home sick', '1 row(s)',
  $q$select * from public.say_short((select id from public.days where day = public.london_today()), 'sick')$q$);
select clock_test.val('38 and today closes, on the day, with the reason', 'true, sick, false',
  $q$select (closed_at is not null)::text || ', ' || short_reason || ', ' || closed_next_day::text
     from public.finish_day((select id from public.days where day = public.london_today()))$q$);
select clock_test.rows('39 A sees her own day off and nobody else''s', '1 row(s)', 'select 1 from public.days_off');
select clock_test.rows('40 A writes a day off straight into the table', 'refused',
  $q$insert into public.days_off (person_id, day, reason, said_by) values (clock_test.id('a'), clock_test.d(5), 'holiday', clock_test.id('a')) returning 1$q$);
select clock_test.rows('41 A looks at the directors'' "today"', 'refused', 'select public.director_today()');
select clock_test.rows('42 A answers for B, as a director would', 'refused',
  $q$select public.director_day_off(clock_test.id('b'), clock_test.d(1), 'sick')$q$);

-- the reminder lists
select clock_test.rows('43 A signs up a browser at an address that is not a browser maker''s', 'refused',
  $q$select public.push_subscribe('https://example.com/push/abc', repeat('A', 87), repeat('B', 22))$q$);
select clock_test.rows('44 A signs up a browser at Chrome''s delivery service', '1 row(s)',
  $q$select public.push_subscribe('https://fcm.googleapis.com/fcm/send/CLOCK-TEST-ONLY', repeat('A', 87), repeat('B', 22))$q$);
select clock_test.rows('45 A reads the list of browsers', 'refused', 'select 1 from public.push_subscriptions');
select clock_test.rows('46 A reads the list of reminders', 'refused', 'select 1 from public.reminders');
select clock_test.rows('47 A asks what is due', 'refused', 'select * from public.reminders_due(now())');
select clock_test.rows('48 A runs the timer''s job', 'refused', 'select public.reminders_tick()');
select clock_test.val('49 A asks for the key pair', 'refused', 'select public.push_keys()::text');
select clock_test.rows('50 A asks for what is waiting to be sent', 'refused', 'select * from public.reminders_to_send()');
select clock_test.rows('51 A may ask for the public half of the key', '1 row(s)', 'select public.push_public_key()');

-- ------------------------------------------------------------------ as designer B: back from three days away
select clock_test.act_as('b');
select clock_test.val('52 B has three working days waiting, and 6.5 hours expected today', '3, 23400',
  $q$select (select count(*) from public.missed_days(clock_test.id('b'))) || ', ' || public.expected_seconds(clock_test.id('b'), public.london_today())$q$);
select clock_test.val('53 "Holiday, the same for all of them"', '3',
  $q$select public.day_off(clock_test.d(3), 'holiday', null, true)::text$q$);
select clock_test.rows('54 nothing is waiting now', '0 row(s)', $q$select * from public.missed_days(clock_test.id('b'))$q$);

-- ------------------------------------------------------------------ as a director
select clock_test.act_as('dir');
select clock_test.val('55 the directors'' "today": both designers are on it, nothing waiting', '2, 0',
  $q$select (select count(*) from jsonb_array_elements(t->'people') p
             where (p->>'id')::uuid in (clock_test.id('a'), clock_test.id('b'))) || ', ' || jsonb_array_length(t->'waiting')
     from public.director_today() t$q$);
select clock_test.val('56 A shows as finished and short (sick); B as not started, expected 6.5 hours', 'sick, true, 23400',
  $q$select (select p->'day'->>'short_reason' from jsonb_array_elements(t->'people') p where (p->>'id')::uuid = clock_test.id('a')) || ', ' ||
            (select ((p->'day') = 'null'::jsonb)::text || ', ' || (p->>'expected') from jsonb_array_elements(t->'people') p where (p->>'id')::uuid = clock_test.id('b'))
     from public.director_today() t$q$);
select clock_test.rows('57 a director takes B''s answer for yesterday away', '1 row(s)',
  $q$select public.director_day_off_remove(clock_test.id('b'), clock_test.d(1))$q$);
select clock_test.val('58 now yesterday shows as waiting: no clock', 'no_clock, true',
  $q$select (t->'waiting'->0->>'what') || ', ' || ((t->'waiting'->0->>'day')::date = clock_test.d(1))::text from public.director_today() t$q$);
select clock_test.rows('59 a director says a day A has time on was a holiday', 'refused',
  $q$select public.director_day_off(clock_test.id('a'), clock_test.d(1), 'holiday')$q$);

-- ------------------------------------------------------------------ what would be due, at made-up times of day
-- (as the database itself, which is how the timer runs it). B has nothing on the clock today and
-- yesterday is still unanswered. A's today is made to have started at 08:00 and be open, with
-- nothing on it, so that the answers do not depend on the time of day this test is run.
reset role;
select set_config('request.jwt.claims', '', true);
delete from public.entries where day_id = (select id from public.days where person_id = clock_test.id('a') and day = public.london_today());
update public.days set closed_at = null, finished_at = null, started_at = clock_test.at(0, '08:00')
where person_id = clock_test.id('a') and day = public.london_today();

select clock_test.val('60 08:20: too early for "Start your clock"', '0',
  $q$select count(*)::text from public.reminders_due(clock_test.at(0, '08:20')) where kind = 'start'$q$);
select clock_test.val('61 08:35: B is told to start; A, who has started, is not', 'true, 1',
  $q$select bool_and(person_id = clock_test.id('b'))::text || ', ' || count(*) from public.reminders_due(clock_test.at(0, '08:35')) where kind = 'start'$q$);
select clock_test.val('62 13:00: the morning reminder is over', '0',
  $q$select count(*)::text from public.reminders_due(clock_test.at(0, '13:00')) where kind = 'start'$q$);
select clock_test.val('63 15:40, 7 h 40 after A started: not yet', '0',
  $q$select count(*)::text from public.reminders_due(clock_test.at(0, '15:40')) where kind = 'finish'$q$);
select clock_test.val('64 15:46: "Finish your day", her day is up at 16:00, and nothing has been on the clock since 08:00', 'true, true, 1',
  $q$select bool_and(person_id = clock_test.id('a'))::text || ', ' ||
            bool_and(body like 'You started at 08:00, so your day is up at 16:00. Nothing has been on the clock since 08:00.%')::text || ', ' || count(*)
     from public.reminders_due(clock_test.at(0, '15:46')) where kind = 'finish'$q$);
select clock_test.val('65 18:01: that reminder is over', '0',
  $q$select count(*)::text from public.reminders_due(clock_test.at(0, '18:01')) where kind = 'finish'$q$);
select clock_test.val('66 16:55: nothing yet', '0',
  $q$select count(*)::text from public.reminders_due(clock_test.at(0, '16:55')) where kind = 'five'$q$);
select clock_test.val('67 17:05: A "day not finished", B "nothing on the clock today"', 'Your day is not finished, Nothing on the clock today',
  $q$select (select title from public.reminders_due(clock_test.at(0, '17:05')) where kind = 'five' and person_id = clock_test.id('a')) || ', ' ||
            (select title from public.reminders_due(clock_test.at(0, '17:05')) where kind = 'five' and person_id = clock_test.id('b'))$q$);
select clock_test.val('68 10:25: the directors are not told yet', '0',
  $q$select count(*)::text from public.reminders_due(clock_test.at(0, '10:25')) where kind = 'directors'$q$);
select clock_test.val('69 10:35 on a weekday: every director is told about B''s unanswered day (nobody at a weekend)', 'true, true',
  $q$select (count(*) = case when extract(isodow from public.london_today()) <= 5
                              then (select count(*) from public.people where is_director and active) else 0 end)::text || ', ' ||
            coalesce(bool_and(body like '%no clock and no reason%' and person_id in (select id from public.people where is_director)), true)::text
     from public.reminders_due(clock_test.at(0, '10:35')) where kind = 'directors'$q$);
select clock_test.val('70 asking what is due wrote nothing to the reminder list', '0',
  $q$select count(*)::text from public.reminders where person_id in (clock_test.id('a'), clock_test.id('b')) and created_at > now() - interval '1 minute'$q$);
select clock_test.val('71 the test browser is on the list, under A', '1',
  $q$select count(*)::text from public.push_subscriptions where person_id = clock_test.id('a') and endpoint like '%CLOCK-TEST-ONLY'$q$);

-- ------------------------------------------------------------------ not logged in
set local role anon;
select clock_test.rows('72 not logged in asks for the directors'' "today"', 'refused', 'select public.director_today()');
select clock_test.rows('73 not logged in says a day was a holiday', 'refused', $q$select public.day_off(clock_test.d(1), 'holiday')$q$);
select clock_test.rows('74 not logged in signs up a browser', 'refused',
  $q$select public.push_subscribe('https://fcm.googleapis.com/fcm/send/CLOCK-TEST-ANON', repeat('A', 87), repeat('B', 22))$q$);
select clock_test.rows('75 not logged in reads the days off', 'refused', 'select 1 from public.days_off');

-- ------------------------------------------------------------------ tidy up
reset role;
delete from public.push_subscriptions where endpoint like '%CLOCK-TEST-%';
delete from public.entries where person_id in (clock_test.id('a'), clock_test.id('b'))
  and day_id in (select id from public.days where day >= public.london_today() - 10);
delete from public.days where person_id in (clock_test.id('a'), clock_test.id('b')) and day >= public.london_today() - 10;
delete from public.days_off where person_id in (clock_test.id('a'), clock_test.id('b')) and day >= public.london_today() - 10;
delete from public.designs where crm_card_id = 'TEST-HOURS';
update public.people p
set work_days = h.work_days, day_hours = h.day_hours, usual_start = h.usual_start, hours_from = h.hours_from
from clock_test.hours h where h.id = p.id;
insert into public.closed_days select * from clock_test.closed on conflict (day) do nothing;
drop schema clock_test cascade;

select split_part(l, ' | ', 1) as test,
       split_part(l, ' | ', 2) as expected,
       split_part(l, ' | ', 3) as got,
       case when split_part(l, ' | ', 3) like split_part(l, ' | ', 2) || '%' then 'ok' else 'CHECK' end as result
from regexp_split_to_table(trim(trailing E'\n' from current_setting('clock_test.out')), E'\n') as l;
