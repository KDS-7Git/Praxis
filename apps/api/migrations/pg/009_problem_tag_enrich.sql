-- Marks problems whose topic tags have been backfilled via the platform's problem-meta API.
-- LeetCode/AtCoder don't return tags on submissions, so a solved LeetCode problem lands with
-- tags=[] and never contributes to topic coverage/mastery. A background pass fetches real
-- topic tags for solved problems and stamps this column so it isn't re-fetched.
alter table problems add column if not exists tags_enriched timestamptz;
