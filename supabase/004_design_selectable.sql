-- Design list: remember whether the card is still Active in the CRM.
-- A design can be picked on the clock while its card is Active, even after it has moved on
-- to quoting ("finished"), because late changes still happen. Run once, after 003.

alter table public.designs add column if not exists crm_active boolean not null default false;
