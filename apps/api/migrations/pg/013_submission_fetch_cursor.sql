-- Resumable submission-history paging.
--
-- Until now a sync asked the adapter for `max` submissions and stored whatever came back,
-- with no memory of how far it had got. The UI sends max=300 on connect and max=500 on
-- sync-all, so a cookie'd LeetCode account with 393 solved problems parked forever at
-- exactly 300 stored rows: every run re-walked the same first 300 and stopped, and nothing
-- recorded that LeetCode still had more to give.
--
-- submissions_cursor    — offset to RESUME from; 0 once the history has been walked to the end.
-- submissions_fetch_done — the platform itself confirmed there is nothing older left. Distinct
--                          from backfill_done, which only means "a deep pass was attempted".
-- last_fetch_error      — why the last pass stopped short (expired cookie, Cloudflare 403,
--                          rate limit). Surfaced on /api/platforms/progress instead of being
--                          swallowed into a silently short result.
alter table platform_accounts add column if not exists submissions_cursor int not null default 0;
alter table platform_accounts add column if not exists submissions_fetch_done boolean not null default false;
alter table platform_accounts add column if not exists last_fetch_error varchar(500);
