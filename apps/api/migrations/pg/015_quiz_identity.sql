-- Quiz identity. `seedContent` used to `delete from quizzes where generated_by='seed'` and
-- re-insert on every boot, so a quiz's PRIMARY KEY was re-minted each startup (ids had churned
-- through ~2250 values for 79 live quizzes). `quiz_attempts.quiz_id` had no foreign key and was
-- never remapped, so 100% of recorded attempts pointed at rows that no longer existed — which is
-- why getDayDetail's left join rendered a past day's quiz attempt with `title: null`.
--
-- The fix is upstream (seedContent now upserts on the natural key (track_id, title), so ids are
-- stable across boots); this migration installs the constraints that make the fix enforceable and
-- deals with the attempts already orphaned. Every statement is idempotent — the runner replays
-- the whole directory on each boot.

-- 1. Collapse any pre-existing (track_id, title) duplicates so the unique index below can be
--    created. Attempts are repointed at the surviving (lowest-id) row FIRST so this step never
--    creates new orphans.
update quiz_attempts a
   set quiz_id = k.keep_id
  from quizzes q
  join (select track_id, title, min(id) as keep_id
          from quizzes where track_id is not null group by track_id, title) k
    on k.track_id = q.track_id and k.title = q.title
 where a.quiz_id = q.id and q.id <> k.keep_id;

-- Keep the LOWEST id — the same row step 1a just repointed every attempt at.
-- This read `o.id > q.id`, which keeps max(id) and deletes min(id): the repair
-- would re-orphan the very attempts it had just rescued, and step 3 would then
-- archive and delete them. Harmless only where no real duplicates exist.
delete from quizzes q
 using quizzes o
 where q.track_id is not null
   and o.track_id = q.track_id and o.title = q.title and o.id < q.id;

-- 2. The natural key. `quizzes.title` is unique within a track in every authored content file,
--    which is exactly what makes it a usable upsert target.
create unique index if not exists uq_quizzes_track_title on quizzes (track_id, title);

-- 3. Orphaned attempts: ARCHIVE, don't silently drop.
--    Remapping them is impossible, not merely inconvenient. A quiz_attempts row records only
--    (user_id, quiz_id, score, total, answers) — the quiz_id refers to a deleted row, and nothing
--    in the schema or the payload preserves which quiz that row WAS. Recovering it would mean
--    reconstructing, per historical boot, the id block the re-seed happened to allocate, and the
--    seed set has itself changed size as tracks were added — a guess, not a remap, and a wrong
--    guess would attribute a user's score to a quiz they never took. So the honest options are
--    "delete" or "set aside", and the attempts are kept verbatim in a side table: the FK below
--    becomes enforceable without destroying user history, and the rows stay available if a
--    reliable mapping is ever found.
create table if not exists quiz_attempts_orphaned (
  id          bigint primary key,
  user_id     integer not null,
  quiz_id     integer not null,   -- the dangling id, preserved as-is
  score       real,
  total       integer,
  answers     jsonb,
  taken_at    timestamptz,
  archived_at timestamptz not null default now()
);

insert into quiz_attempts_orphaned (id, user_id, quiz_id, score, total, answers, taken_at)
select a.id, a.user_id, a.quiz_id, a.score, a.total, a.answers, a.taken_at
  from quiz_attempts a
 where not exists (select 1 from quizzes q where q.id = a.quiz_id)
on conflict (id) do nothing;

delete from quiz_attempts a
 where not exists (select 1 from quizzes q where q.id = a.quiz_id);

-- 4. The referential integrity that was missing. With stable ids this can no longer fire on a
--    re-seed; cascade covers a genuine quiz deletion (a quiz dropped from a content file).
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'fk_quiz_attempts_quiz') then
    alter table quiz_attempts
      add constraint fk_quiz_attempts_quiz
      foreign key (quiz_id) references quizzes (id) on delete cascade;
  end if;
end $$;
