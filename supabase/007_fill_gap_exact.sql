-- Say what a stretch with no clock was (replaces 006's).
-- New: a browser keeps time to the millisecond and the database to the microsecond, so a stretch
-- that should start exactly where a clock stopped could arrive a fraction of a millisecond early
-- and be refused as an overlap. The two ends are now moved onto the neighbouring entries when
-- they are within a second of them.
-- Run once in the project's SQL editor, after 006.

create or replace function public.fill_gap(p_day uuid, p_from timestamptz, p_to timestamptz,
                                           p_design uuid, p_kind text, p_note text default null)
returns public.entries
language plpgsql security invoker set search_path = ''
as $$
declare
  uid   uuid := (select auth.uid());
  e     public.entries;
  v_from timestamptz := p_from;
  v_to   timestamptz := p_to;
  edge   timestamptz;
begin
  if uid is null then
    raise exception 'You are not logged in';
  end if;
  if not exists (select 1 from public.days d where d.id = p_day and d.person_id = uid) then
    raise exception 'That is not one of your days';
  end if;

  -- the entry just before: start where it ended
  select max(x.ended_at) into edge from public.entries x
  where x.day_id = p_day and x.started_at < v_from
    and x.ended_at > v_from and x.ended_at < v_from + interval '1 second';
  if edge is not null then v_from := edge; end if;
  -- the entry just after: end where it starts
  select min(x.started_at) into edge from public.entries x
  where x.day_id = p_day and x.started_at < v_to and x.started_at > v_to - interval '1 second'
    and (x.ended_at is null or x.ended_at > v_to);
  if edge is not null then v_to := edge; end if;

  if exists (select 1 from public.days d where d.id = p_day
             and ((v_from at time zone 'Europe/London')::date <> d.day
               or (v_to at time zone 'Europe/London')::date <> d.day)) then
    raise exception 'That time is not on the day itself';
  end if;
  if p_design is not null and not exists (select 1 from public.designs g where g.id = p_design) then
    raise exception 'That design is not on the list';
  end if;
  insert into public.entries (person_id, day_id, design_id, kind, note, started_at, ended_at, how)
  values (uid, p_day, p_design, p_kind, nullif(btrim(coalesce(p_note, '')), ''), v_from, v_to, 'filled_in_after')
  returning * into e;
  return e;
end
$$;
