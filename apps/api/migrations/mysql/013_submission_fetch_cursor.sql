-- Resumable submission-history paging. See the pg/ copy of this migration for the full
-- rationale. (Each statement is separate so the idempotent migration runner can swallow a
-- duplicate-column error on re-run; MySQL has no `add column if not exists`.)
alter table platform_accounts add column submissions_cursor int not null default 0;
alter table platform_accounts add column submissions_fetch_done tinyint(1) not null default 0;
alter table platform_accounts add column last_fetch_error varchar(500);
