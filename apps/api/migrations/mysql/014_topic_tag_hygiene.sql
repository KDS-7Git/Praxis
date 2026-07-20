-- Topic-tag pipeline repair (MySQL). See migrations/pg/014_topic_tag_hygiene.sql for the full
-- rationale. Every statement is idempotent: the runner replays the directory on each boot.
-- The `add column` has no `if not exists` here — a duplicate-column error (1060) is swallowed
-- by the idempotent migration runner, matching migration 009's convention.

-- 1. A home for the platform difficulty BUCKET, which the GfG adapter wrote into problems.tags.
--    tags is unnested as TOPIC tags by updateMastery, so "medium"/"easy"/"hard" became the
--    user's top three skills and led every mentor prompt.
alter table problems add column difficulty varchar(32);

-- 2. Lift the difficulty label out of tags into the new column (gfg only — no other adapter
--    ever wrote these words into tags).
update problems
   set difficulty = coalesce(difficulty, json_unquote(json_extract(tags, '$[0]')))
 where platform = 'gfg'
   and difficulty is null
   and json_unquote(json_extract(tags, '$[0]')) in ('easy', 'medium', 'hard', 'basic');

-- 3. Empty those tag arrays and clear the enrichment stamp so enrichProblemTags backfills the
--    REAL topic_tags from GfG's problem-detail API. Guarded on EVERY element being a difficulty
--    label so a row that already carries real topic tags is left alone.
update problems
   set tags = json_array(), tags_enriched = null
 where platform = 'gfg'
   and json_type(tags) = 'ARRAY'
   and json_length(tags) > 0
   and json_length(tags) = (
     json_contains(tags, '"easy"') + json_contains(tags, '"medium"')
     + json_contains(tags, '"hard"') + json_contains(tags, '"basic"'));

-- 4. Re-open rows that sync.ts wiped: `tags=values(tags)` overwrote enriched tags with the empty
--    array LeetCode submissions always carry, while tags_enriched stayed stamped — and enrich.ts
--    requires `tags_enriched is null`, so the row could never be repaired.
update problems
   set tags_enriched = null
 where tags_enriched is not null
   and (tags is null or json_length(tags) = 0);

-- 5. Remove the difficulty labels from the skill model itself.
delete from mastery
 where topic in ('easy', 'medium', 'hard', 'basic', 'school', 'general', '*special', 'special');

-- Case-split mastery rows are repaired by repairMastery() in tracker/sync.ts at startup, not
-- here: merging them needs canonicalTag() plus the per-problem dedupe, both in TypeScript.
