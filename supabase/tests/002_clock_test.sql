-- Proves the clock functions (005) by acting as two designers and as someone not logged in.
-- Run the whole file at once in the SQL editor. It makes its own test rows and removes them again.
-- It REFUSES to run if either designer has real time recorded today, because it starts and stops
-- their clock. Read the result table: "got" should match "expected" on every line.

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
             where person_id in (clock_test.id('a'), clock_test.id('b')) and day = public.london_today())
     or exists (select 1 from public.entries
                where person_id in (clock_test.id('a'), clock_test.id('b')) and ended_at is null) then
    raise exception 'Not run: a designer has real time recorded today. Run this on a day before they start.';
  end if;
end $$;

with x as (insert into public.designs (crm_card_id, name, fee_ex_vat, crm_active)
           values ('TEST-CLOCK', 'Test design', 900, true) returning id)
select set_config('clock_test.design', id::text, true) from x;

with x as (insert into public.designs (crm_card_id, name, fee_ex_vat, crm_active)
           values ('TEST-CLOCK-OLD', 'Test design, archived', 900, false) returning id)
select set_config('clock_test.old_design', id::text, true) from x;

-- ------------------------------------------------------------------ as designer A
set local role authenticated;
select clock_test.act_as('a');

select clock_test.val('01 acting as', 'authenticated, is designer A: true',
  $q$select current_user || ', is designer A: ' || ((select auth.uid()) = clock_test.id('a'))::text$q$);

select clock_test.rows('02 A starts Concept on a design', '1 row(s)',
  $q$select * from public.clock_start(clock_test.id('design'), 'concept')$q$);
select clock_test.rows('03 that opened A''s day', '1 row(s)',
  $q$select 1 from public.days where day = public.london_today()$q$);
select clock_test.val('04 what is running', 'concept',
  $q$select kind from public.entries where ended_at is null$q$);

select clock_test.rows('05 A switches to Break', '1 row(s)',
  $q$select * from public.clock_start(null, 'break')$q$);
select clock_test.rows('06 still only one clock running', '1 row(s)',
  $q$select 1 from public.entries where ended_at is null$q$);
select clock_test.val('07 the first one was stopped where the second starts', 'true',
  $q$select (a.ended_at = b.started_at)::text
     from public.entries a, public.entries b where a.kind = 'concept' and b.kind = 'break'$q$);

select clock_test.rows('08 A starts "Other" with no note', 'refused',
  $q$select * from public.clock_start(null, 'other', '  ')$q$);
select clock_test.val('09 a refused start leaves the clock as it was', 'break',
  $q$select kind from public.entries where ended_at is null$q$);
select clock_test.rows('10 A starts Concept with no design', 'refused',
  $q$select * from public.clock_start(null, 'concept')$q$);
select clock_test.rows('11 A starts on a design that has left the CRM', 'refused',
  $q$select * from public.clock_start(clock_test.id('old_design'), 'concept')$q$);
select clock_test.rows('12 A starts "Other" on the design with a note', '1 row(s)',
  $q$select * from public.clock_start(clock_test.id('design'), 'design_other', 'Measuring up')$q$);

select clock_test.val('13 my_clock: who, what is running, entries today', 'A: true, design_other, 3',
  $q$select 'A: ' || ((c->'person'->>'id')::uuid = clock_test.id('a'))::text || ', ' ||
            (c->'running'->>'kind') || ', ' || jsonb_array_length(c->'entries')
     from public.my_clock() c$q$);

select clock_test.rows('14 A stops the clock', '1 row(s)', 'select * from public.clock_stop()');
select clock_test.rows('15 A stops again, nothing running', '0 row(s)', 'select * from public.clock_stop()');
select clock_test.rows('16 A sees a total for the design', '1 row(s)',
  $q$select 1 from public.design_totals() where design_id = clock_test.id('design')$q$);

-- ------------------------------------------------------------------ as designer B
select clock_test.act_as('b');
select clock_test.rows('17 B reads entries', '0 row(s)', 'select 1 from public.entries');
select clock_test.rows('18 B sees the total for the design', '1 row(s)',
  $q$select 1 from public.design_totals() where design_id = clock_test.id('design')$q$);
select clock_test.val('19 B''s my_clock shows none of A''s time', 'B: true, running: false, 0',
  $q$select 'B: ' || ((c->'person'->>'id')::uuid = clock_test.id('b'))::text || ', running: ' ||
            (c->'running' <> 'null'::jsonb)::text || ', ' || jsonb_array_length(c->'entries')
     from public.my_clock() c$q$);
select clock_test.rows('20 B stops "the" clock: A''s is untouched, B has none', '0 row(s)',
  'select * from public.clock_stop()');

-- ------------------------------------------------------------------ not logged in
set local role anon;
select set_config('request.jwt.claims', '', true);
select clock_test.rows('21 not logged in starts a clock', 'refused', $q$select * from public.clock_start(null, 'break')$q$);
select clock_test.rows('22 not logged in reads the totals', 'refused', 'select * from public.design_totals()');
select clock_test.rows('23 not logged in reads my_clock', 'refused', 'select public.my_clock()');

-- ------------------------------------------------------------------ tidy up
reset role;
delete from public.entries where person_id in (clock_test.id('a'), clock_test.id('b'))
  and day_id in (select id from public.days where day = public.london_today());
delete from public.days where person_id in (clock_test.id('a'), clock_test.id('b')) and day = public.london_today();
delete from public.designs where crm_card_id in ('TEST-CLOCK', 'TEST-CLOCK-OLD');
update public.people p
set work_days = h.work_days, day_hours = h.day_hours, usual_start = h.usual_start, hours_from = h.hours_from
from clock_test.hours h where h.id = p.id;
drop schema clock_test cascade;

select split_part(l, ' | ', 1) as test,
       split_part(l, ' | ', 2) as expected,
       split_part(l, ' | ', 3) as got,
       case when split_part(l, ' | ', 3) like split_part(l, ' | ', 2) || '%' then 'ok' else 'CHECK' end as result
from regexp_split_to_table(trim(trailing E'\n' from current_setting('clock_test.out')), E'\n') as l;
