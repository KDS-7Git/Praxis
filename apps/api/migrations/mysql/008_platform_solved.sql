-- Authoritative all-time solved count per platform account. LeetCode (and similar)
-- expose the true solved total publicly (no cookie) via submitStatsGlobal, while the
-- stored submissions table may be capped (LeetCode's public list is ~20). getOverview
-- merges this with distinct-solved-from-rows (whichever is higher), the same way
-- activity_days backstops totalSubmissions.
-- (A duplicate-column error on re-run is swallowed by the idempotent migration runner.)
alter table platform_accounts add column solved_count int;
