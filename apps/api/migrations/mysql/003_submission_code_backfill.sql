-- Store submission source code (when available via API/credential) for the AI mentor,
-- and track deep-backfill progress per platform account.
-- (Re-run safe: the migration runner ignores "duplicate column" on MySQL.)
alter table submissions add column code mediumtext;
alter table platform_accounts add column backfill_done tinyint(1) not null default 0;
alter table platform_accounts add column backfill_cursor varchar(64);
