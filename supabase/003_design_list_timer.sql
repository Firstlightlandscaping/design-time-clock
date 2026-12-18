-- Design list: the timer that runs the "sync-designs" job, and the key that lets it in.
-- Run once in the project's SQL editor, after 002.

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net  with schema extensions;

-- The key is made here, inside the database, and kept in the database's locked store (Vault).
-- Nobody is shown it and it is in no file. Only the timer sends it, and only the job checks it.
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'sync_designs_key') then
    perform vault.create_secret(
      encode(extensions.gen_random_bytes(32), 'hex'),
      'sync_designs_key',
      'Lets the timer call the sync-designs job');
  end if;
end $$;

-- The job asks: is this the right key? It gets yes or no, never the key.
create or replace function public.job_key_ok(candidate text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from vault.decrypted_secrets
    where name = 'sync_designs_key' and decrypted_secret = candidate
  );
$$;

-- Asks the job to run now. The timer calls this; so can whoever maintains the project,
-- from the SQL editor:  select public.request_design_sync();
create or replace function public.request_design_sync() returns bigint
language sql security definer set search_path = '' as $$
  select net.http_post(
    url     := 'https://qtcoqtwrljioghvgbuzy.supabase.co/functions/v1/sync-designs',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-job-key', (select decrypted_secret from vault.decrypted_secrets where name = 'sync_designs_key')),
    body    := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
$$;

revoke all on function public.job_key_ok(text)        from public, anon, authenticated;
revoke all on function public.request_design_sync()   from public, anon, authenticated;
grant execute on function public.job_key_ok(text) to service_role;

-- Every half hour from 06:00 to 18:30 UTC, every day.
select cron.schedule('sync-designs', '*/30 6-18 * * *', $job$ select public.request_design_sync(); $job$);
