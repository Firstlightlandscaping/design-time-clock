-- Reminders that reach a person's computer even when the clock page is closed (Chrome running).
-- Run once in the project's SQL editor, after 010. Needs the edge function "send-reminders".
--
-- Decided by Neal 21/12/26 (his steps 1, 2, 3 and 5; step 4 is in 010):
--   1. a working day with nothing on the clock half an hour after the usual start: "Start your clock";
--   2. a quarter of an hour before the person's hours are up, counted from when they started:
--      "Finish your day before you go";
--   3. at 17:00, a day that is still open or has nothing on it: one more;
--   5. at 10:30 the next morning, anything still not finished or not answered: the directors are told.
--
-- How it travels: every five minutes the database works out what is due and puts it in a list.
-- If there is anything to send, it wakes the edge function, which hands each one to the browser
-- maker's own delivery service (Google's for Chrome). The message is scrambled so that only that
-- one browser can read it. Nothing is sent by email or text.

-- ---------------------------------------------------------------------------------------------
-- Which browsers have said yes to reminders
-- ---------------------------------------------------------------------------------------------

create table if not exists public.push_subscriptions (
  id          bigint generated always as identity primary key,
  person_id   uuid not null references public.people (id),
  endpoint    text not null unique,
  p256dh      text not null,
  auth        text not null,
  created_at  timestamptz not null default now(),
  last_ok_at  timestamptz
);
create index if not exists push_subscriptions_person on public.push_subscriptions (person_id);

-- The one key pair that proves a reminder comes from this clock. The public half is here; the
-- private half is made by the edge function on its first run and kept in the database's locked
-- store (Vault). Nobody is shown it and it is in no file.
create table if not exists public.push_key (
  only_one    boolean primary key default true check (only_one),
  public_key  text not null,
  created_at  timestamptz not null default now()
);

-- The list of reminders. One of each kind per person per day, so nothing is sent twice.
create table if not exists public.reminders (
  id           bigint generated always as identity primary key,
  person_id    uuid not null references public.people (id),
  kind         text not null check (kind in ('start', 'finish', 'five', 'directors', 'test')),
  day          date not null,
  title        text not null,
  body         text not null,
  ttl_seconds  integer not null,      -- how long the delivery service keeps trying a computer that is off
  created_at   timestamptz not null default now(),
  sent_at      timestamptz,
  unique (person_id, kind, day)
);

-- Nobody who is logged in can read or write any of these three; only the functions below.
alter table public.push_subscriptions enable row level security;
alter table public.push_key           enable row level security;
alter table public.reminders          enable row level security;
revoke all on public.push_subscriptions, public.push_key, public.reminders from anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- What the page calls
-- ---------------------------------------------------------------------------------------------

create or replace function public.push_public_key() returns text
language sql stable security definer set search_path = ''
as $$ select k.public_key from public.push_key k $$;

-- "This browser has said yes": remember where to send this person's reminders. Only the browser
-- makers' own delivery services are accepted, so the sender can never be pointed anywhere else.
-- A browser belongs to whoever logged in on it last.
create or replace function public.push_subscribe(p_endpoint text, p_p256dh text, p_auth text) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
begin
  if uid is null or not exists (select 1 from public.people p where p.id = uid and p.active) then
    raise exception 'You are not logged in';
  end if;
  if length(p_endpoint) > 1000 or p_endpoint !~
     '^https://(fcm\.googleapis\.com|[a-z0-9.-]+\.push\.services\.mozilla\.com|[a-z0-9.-]+\.notify\.windows\.com|[a-z0-9.-]+\.push\.apple\.com)/' then
    raise exception 'That is not a browser reminder address';
  end if;
  if p_p256dh !~ '^[A-Za-z0-9_-]{80,100}$' or p_auth !~ '^[A-Za-z0-9_-]{16,40}$' then
    raise exception 'That is not a browser reminder key';
  end if;
  insert into public.push_subscriptions (person_id, endpoint, p256dh, auth)
  values (uid, p_endpoint, p_p256dh, p_auth)
  on conflict (endpoint) do update
    set person_id = excluded.person_id, p256dh = excluded.p256dh, auth = excluded.auth;
  -- at most ten browsers a person; the oldest go
  delete from public.push_subscriptions s
  where s.person_id = uid
    and s.id not in (select x.id from public.push_subscriptions x where x.person_id = uid order by x.id desc limit 10);
end
$$;

-- ---------------------------------------------------------------------------------------------
-- What is due
-- ---------------------------------------------------------------------------------------------

-- Every reminder that is due at the moment given. It only reads; the time is passed in so that
-- the rules can be proved against made-up days.
create or replace function public.reminders_due(p_now timestamptz)
returns table (person_id uuid, kind text, day date, title text, body text, ttl_seconds integer)
language plpgsql stable security definer set search_path = ''
as $$
declare
  local_now timestamp := p_now at time zone 'Europe/London';
  today     date := local_now::date;
  tod       time := local_now::time;
  day_text  text := to_char(today, 'FMDay FMDD FMMonth');
  waiting   text;
begin
  -- 1. nothing on the clock half an hour after the usual start
  return query
  select p.id, 'start'::text, today, 'Start your clock'::text,
         'Nothing is on the clock yet today. Click here to open the clock.'::text, 4 * 3600
  from public.people p
  where p.active and public.expected_seconds(p.id, today) is not null
    and local_now >= today + p.usual_start + interval '30 minutes'
    and local_now <  today + p.usual_start + interval '4 hours 30 minutes'
    and not exists (select 1 from public.days d where d.person_id = p.id and d.day = today)
    and not exists (select 1 from public.days_off o where o.person_id = p.id and o.day = today);

  -- 2. a quarter of an hour before the hours are up, counted from when the day started
  return query
  select p.id, 'finish'::text, today, 'Finish your day before you go'::text,
         'You started at ' || to_char(d.started_at at time zone 'Europe/London', 'HH24:MI') ||
         ', so your day is up at ' ||
         to_char((d.started_at + make_interval(secs => x.expected)) at time zone 'Europe/London', 'HH24:MI') || '.' ||
         case when l.running or p_now - coalesce(l.last_end, d.started_at) <= public.gap_limit() then ''
              else ' Nothing has been on the clock since ' ||
                   to_char(coalesce(l.last_end, d.started_at) at time zone 'Europe/London', 'HH24:MI') || '.' end ||
         ' Click here to open the clock.',
         2 * 3600
  from public.people p
  join public.days d on d.person_id = p.id and d.day = today and d.closed_at is null
  cross join lateral (select public.expected_seconds(p.id, today) as expected) x
  cross join lateral (select max(e.ended_at) as last_end, coalesce(bool_or(e.ended_at is null), false) as running
                      from public.entries e where e.day_id = d.id) l
  where p.active and x.expected is not null
    and p_now >= d.started_at + make_interval(secs => x.expected) - interval '15 minutes'
    and p_now <  d.started_at + make_interval(secs => x.expected) + interval '2 hours';

  -- 3. at 17:00: the day is still open with no clock running, or nothing is on it at all.
  --    Kept for 18 hours, so a computer that is already off shows it first thing next morning.
  if tod >= time '17:00' and tod < time '19:00' then
    return query
    select p.id, 'five'::text, today, 'Your day is not finished'::text,
           day_text || ' is still open on the clock. It has to be finished before the next day''s clock can start. Click here to do it now.',
           18 * 3600
    from public.people p
    join public.days d on d.person_id = p.id and d.day = today and d.closed_at is null
    where p.active and public.expected_seconds(p.id, today) is not null
      and not exists (select 1 from public.entries e where e.day_id = d.id and e.ended_at is null);

    return query
    select p.id, 'five'::text, today, 'Nothing on the clock today'::text,
           'Nothing is on the clock for ' || day_text || '. It has to be put on, or you have to say why not, before the next day''s clock can start. Click here to do it now.',
           18 * 3600
    from public.people p
    where p.active and public.expected_seconds(p.id, today) is not null
      and exists (select 1 from public.days d where d.person_id = p.id)
      and not exists (select 1 from public.days d where d.person_id = p.id and d.day = today)
      and not exists (select 1 from public.days_off o where o.person_id = p.id and o.day = today);
  end if;

  -- 5. at 10:30 on a weekday: every earlier working day still not finished or not answered goes
  --    to the directors, in one message.
  if tod >= time '10:30' and tod < time '12:30' and extract(isodow from today) <= 5
     and not exists (select 1 from public.closed_days c where c.day = today) then
    select string_agg(w.line, E'\n' order by w.d, w.name) filter (where w.n <= 4) ||
           case when count(*) > 4 then E'\nand ' || (count(*) - 4) || ' more' else '' end
    into waiting
    from (
      select u.name, u.d, u.name || ': ' || to_char(u.d, 'FMDay FMDD FMMonth') || u.what as line,
             row_number() over (order by u.d, u.name) as n
      from (
        select p.name, d.day as d, ', not finished' as what
        from public.people p
        join public.days d on d.person_id = p.id and d.day < today and d.closed_at is null
        where p.active and p.day_hours is not null
        union all
        select p.name, m.d, ', no clock and no reason'
        from public.people p
        cross join lateral public.missed_days(p.id) as m (d)
        where p.active and p.day_hours is not null
      ) u
    ) w;
    if waiting is not null then
      return query
      select p.id, 'directors'::text, today, 'Clock: days not accounted for'::text,
             waiting || E'\nClick here to open the clock.', 4 * 3600
      from public.people p
      where p.active and p.is_director;
    end if;
  end if;
end
$$;

-- Run by the timer every five minutes. Lists what has become due, drops anything that was never
-- sent and no longer applies (the person has started their clock since), and wakes the sender
-- only when there is something to send and a browser to send it to.
create or replace function public.reminders_tick() returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  n integer;
begin
  insert into public.reminders (person_id, kind, day, title, body, ttl_seconds)
  select d.person_id, d.kind, d.day, d.title, d.body, d.ttl_seconds from public.reminders_due(now()) d
  on conflict (person_id, kind, day) do nothing;

  delete from public.reminders r
  where r.sent_at is null and r.kind <> 'test'
    and not exists (select 1 from public.reminders_due(now()) d
                    where d.person_id = r.person_id and d.kind = r.kind and d.day = r.day);
  delete from public.reminders r where r.created_at < now() - interval '14 days';

  select count(*) into n
  from public.reminders r
  where r.sent_at is null and r.created_at > now() - interval '3 hours'
    and exists (select 1 from public.push_subscriptions s where s.person_id = r.person_id);

  -- The sender is also woken while there is no key pair yet: it makes one the first time it runs, and
  -- no browser can sign up without it. So nothing has to be done by hand, in any order, after this file.
  if n > 0 or not exists (select 1 from public.push_key) then
    perform net.http_post(
      url     := 'https://qtcoqtwrljioghvgbuzy.supabase.co/functions/v1/send-reminders',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-job-key', (select decrypted_secret from vault.decrypted_secrets where name = 'sync_designs_key')),
      body    := '{}'::jsonb,
      timeout_milliseconds := 30000);
  end if;
  return n;
end
$$;

-- ---------------------------------------------------------------------------------------------
-- What the sender (the edge function) calls. Nobody else can.
-- ---------------------------------------------------------------------------------------------

-- Both halves of the key pair, or nothing if it has not been made yet.
create or replace function public.push_keys() returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'public_key', k.public_key,
    'private_jwk', (select s.decrypted_secret from vault.decrypted_secrets s where s.name = 'push_private_key'))
  from public.push_key k
$$;

-- Keep a newly made key pair, unless there already is one.
create or replace function public.push_keys_init(p_public text, p_private text) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.push_key (public_key) values (p_public) on conflict (only_one) do nothing;
  if found then
    perform vault.create_secret(p_private, 'push_private_key', 'Signs the clock''s reminders');
  end if;
end
$$;

create or replace function public.reminders_to_send()
returns table (reminder_id bigint, subscription_id bigint, endpoint text, p256dh text, auth text,
               kind text, title text, body text, ttl_seconds integer)
language sql stable security definer set search_path = ''
as $$
  select r.id, s.id, s.endpoint, s.p256dh, s.auth, r.kind, r.title, r.body, r.ttl_seconds
  from public.reminders r
  join public.push_subscriptions s on s.person_id = r.person_id
  where r.sent_at is null and r.created_at > now() - interval '3 hours'
  order by r.id, s.id
$$;

-- What happened: which reminders were handed over, which browsers took one, which browsers have
-- gone for good (the person cleared it, or switched reminders off).
create or replace function public.reminders_done(p_sent bigint[], p_ok bigint[], p_gone bigint[]) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  update public.reminders set sent_at = now() where id = any (p_sent) and sent_at is null;
  update public.push_subscriptions set last_ok_at = now() where id = any (p_ok);
  delete from public.push_subscriptions where id = any (p_gone);
end
$$;

revoke all on function public.push_public_key()                       from public, anon;
revoke all on function public.push_subscribe(text, text, text)        from public, anon;
revoke all on function public.reminders_due(timestamptz)              from public, anon, authenticated;
revoke all on function public.reminders_tick()                        from public, anon, authenticated;
revoke all on function public.push_keys()                             from public, anon, authenticated;
revoke all on function public.push_keys_init(text, text)              from public, anon, authenticated;
revoke all on function public.reminders_to_send()                     from public, anon, authenticated;
revoke all on function public.reminders_done(bigint[], bigint[], bigint[]) from public, anon, authenticated;
grant execute on function public.push_public_key()                to authenticated;
grant execute on function public.push_subscribe(text, text, text) to authenticated;
grant execute on function public.push_keys()                      to service_role;
grant execute on function public.push_keys_init(text, text)       to service_role;
grant execute on function public.reminders_to_send()              to service_role;
grant execute on function public.reminders_done(bigint[], bigint[], bigint[]) to service_role;

-- Every five minutes, all day.
select cron.schedule('reminders', '*/5 * * * *', $job$ select public.reminders_tick(); $job$);
