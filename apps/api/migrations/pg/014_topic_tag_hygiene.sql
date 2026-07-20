-- Topic-tag pipeline repair. Every statement is idempotent: the migration runner replays the
-- whole directory on each boot, so each step must be a no-op once it has already applied.
--
-- 1. problems.difficulty — a home for the platform difficulty BUCKET ("easy"/"medium"/"hard"),
--    which the GfG adapter used to write into problems.tags. tags is unnested as TOPIC tags by
--    updateMastery, so those labels became the user's top three "skills" (medium: 224 solved,
--    score 0.966) and every mentor prompt opened with "Strongest areas: medium, easy, hard".
alter table problems add column if not exists difficulty varchar(32);

-- 2. Lift the difficulty labels out of tags into the new column, then empty the tag array.
--    Restricted to gfg because only that adapter wrote difficulty into tags; Codeforces uses
--    the same words for nothing and LeetCode/AtCoder never wrote them.
update problems
   set difficulty = coalesce(difficulty, tags::jsonb ->> 0)
 where platform = 'gfg'
   and difficulty is null
   and tags::jsonb ->> 0 in ('easy', 'medium', 'hard', 'basic');

-- 3. Empty those tag arrays so enrichProblemTags picks the problems up (it selects rows whose
--    tags are empty AND tags_enriched is null) and backfills the REAL topic_tags from GfG's
--    problem-detail API. tags_enriched is cleared for the same reason: these rows were never
--    genuinely enriched, they were pre-filled with junk.
update problems
   set tags = '[]'::jsonb, tags_enriched = null
 where platform = 'gfg'
   and jsonb_typeof(tags::jsonb) = 'array'
   and jsonb_array_length(tags::jsonb) > 0
   and not exists (
     select 1 from jsonb_array_elements_text(tags::jsonb) t(v)
      where t.v not in ('easy', 'medium', 'hard', 'basic'));

-- 4. Re-open the rows that sync.ts wiped. A blind `tags=excluded.tags` overwrote AI-enriched
--    tags with the empty array LeetCode submissions always carry, while tags_enriched stayed
--    stamped — and enrich.ts requires `tags_enriched is null`, so the row could never be
--    repaired and the tags were gone for good. Clearing the stamp on empty-tag rows requeues
--    exactly those problems for enrichment.
update problems
   set tags_enriched = null
 where tags_enriched is not null
   and (tags is null or jsonb_array_length(tags::jsonb) = 0);

-- 5. Drop the difficulty labels out of the skill model itself. updateMastery rebuilds mastery
--    from problems.tags and now prunes rows it no longer produces, but these must go even if a
--    recompute has not run yet — they are the rows feeding "Strongest areas: medium, easy".
delete from mastery
 where topic in ('easy', 'medium', 'hard', 'basic', 'school', 'general', '*special', 'special');

-- Case-split mastery rows ("greedy" 42 solved beside "Greedy" 5) are NOT repaired here: merging
-- them correctly needs canonicalTag(), which lives in TypeScript, and re-deriving the counts in
-- SQL would have to re-implement the per-problem dedupe too. mastery is fully derived state, so
-- repairMastery() in tracker/sync.ts rebuilds it from submissions at startup instead — see the
-- note there. This migration only removes rows that are unambiguously junk.
