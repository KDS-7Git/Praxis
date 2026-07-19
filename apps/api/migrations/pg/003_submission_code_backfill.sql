-- Store submission source code (when available via API/credential) for the AI mentor,
-- and track deep-backfill progress per platform account.
-- (Re-run safe: IF NOT EXISTS makes these idempotent on Postgres.)
alter table submissions add column if not exists code text;
alter table platform_accounts add column if not exists backfill_done boolean not null default false;
alter table platform_accounts add column if not exists backfill_cursor varchar(64);
