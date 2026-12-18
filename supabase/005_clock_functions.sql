-- The clock: what the designer's screen calls. Run once in the project's SQL editor, after 004.
--
-- The page never sends a time. Start and stop use the database's own clock, so a computer whose
-- clock is wrong cannot bend anyone's hours. The rules in 001 still apply to every one of these:
-- they run as the person who is logged in.

-- Start a clock now. If one is already running it is stopped at the same moment, so switching
-- from one thing to another leaves no gap and no overlap. The first start of the day opens the day.
create or replace function public.clock_start(p_design uuid, p_kind text, p_note text default null)
returns public.entries
language plpgsql security invoker set search_path = ''
as $$
declare
  uid   uuid := (select auth.uid());
  today date := public.london_today();
  t     timestamptz := clock_timestamp();
  d_id  uuid;
  e     public.entries;
begin
  if uid is null then
    raise exception 'You are not logged in';
  end if;
  if p_design is not null
     and not exists (select 1 from public.designs g where g.id = p_design and g.crm_active) then
    raise exception 'That design is not open in the CRM any more';
  end if;

  select id into d_id from public.days where person_id = uid and day = today;
  if d_id is null then
    insert into public.days (person_id, day) values (uid, today) returning id into d_id;
  end if;

  update public.entries set ended_at = t where person_id = uid and ended_at is null;

  insert into public.entries (person_id, day_id, design_id, kind, note, started_at, how)
  values (uid, d_id, p_design, p_kind, nullif(btrim(coalesce(p_note, '')), ''), t, 'clocked')
  returning * into e;
  return e;
end
$$;

-- Stop the running clock now. Returns the entry it stopped, or nothing if none was running.
create or replace function public.clock_stop() returns setof public.entries
language sql security invoker set search_path = ''
as $$
  update public.entries set ended_at = clock_timestamp()
  where person_id = (select auth.uid()) and ended_at is null
  returning *;
$$;

-- Everything the screen needs about the person who is logged in: who they are, the database's
-- time, today's day, the running clock and today's entries. Only ever their own.
create or replace function public.my_clock() returns jsonb
language sql security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'now',    clock_timestamp(),
    'today',  public.london_today(),
    'person', (select jsonb_build_object('id', p.id, 'name', p.name, 'is_director', p.is_director,
                                         'crm_names', p.crm_names)
               from public.people p where p.id = (select auth.uid())),
    'day',    (select to_jsonb(d) from public.days d
               where d.person_id = (select auth.uid()) and d.day = public.london_today()),
    'running', (select to_jsonb(e) from public.entries e
                where e.person_id = (select auth.uid()) and e.ended_at is null),
    'entries', (select coalesce(jsonb_agg(to_jsonb(e) order by e.started_at), '[]'::jsonb)
                from public.entries e
                join public.days d on d.id = e.day_id
                where e.person_id = (select auth.uid()) and d.day = public.london_today())
  );
$$;

-- Time worked on each design by everyone, as one number per design (decided by Neal 18/12/26:
-- a designer sees the whole design's total). It gives totals only: never who, never when.
create or replace function public.design_totals()
returns table (design_id uuid, worked_seconds bigint)
language sql security definer set search_path = ''
as $$
  select e.design_id,
         floor(extract(epoch from sum(coalesce(e.ended_at, clock_timestamp()) - e.started_at)))::bigint
  from public.entries e
  where e.design_id is not null
  group by e.design_id;
$$;

revoke all on function public.clock_start(uuid, text, text) from public, anon;
revoke all on function public.clock_stop()                  from public, anon;
revoke all on function public.my_clock()                    from public, anon;
revoke all on function public.design_totals()               from public, anon;
grant execute on function public.clock_start(uuid, text, text) to authenticated;
grant execute on function public.clock_stop()                  to authenticated;
grant execute on function public.my_clock()                    to authenticated;
grant execute on function public.design_totals()               to authenticated;
