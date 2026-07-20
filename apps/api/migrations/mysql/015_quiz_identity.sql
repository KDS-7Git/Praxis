-- Quiz identity. `seedContent` used to `delete from quizzes where generated_by='seed'` and
-- re-insert on every boot, so a quiz's PRIMARY KEY was re-minted each startup (ids had churned
-- through ~2250 values for 79 live quizzes). `quiz_attempts.quiz_id` had no foreign key and was
-- never remapped, so 100% of recorded attempts pointed at rows that no longer existed — which is
-- why getDayDetail's left join rendered a past day's quiz attempt with `title: null`.
--
-- The fix is upstream (seedContent now upserts on the natural key (track_id, title), so ids are
-- stable across boots); this migration installs the constraints that make the fix enforceable and
-- deals with the attempts already orphaned. Every statement is idempotent — the runner replays
-- the whole directory on each boot and ignores "already exists" errnos (1050/1061/1826).

-- 1. Collapse any pre-existing (track_id, title) duplicates so the unique key below can be
--    created. Attempts are repointed at the surviving (lowest-id) row FIRST so this step never
--    creates new orphans.
update quiz_attempts a
  join quizzes q on q.id = a.quiz_id
  join (select track_id, title, min(id) as keep_id
          from quizzes where track_id is not null group by track_id, title) k
    on k.track_id = q.track_id and k.title = q.title
   set a.quiz_id = k.keep_id
 where q.id <> k.keep_id;

delete q from quizzes q
  join quizzes o on o.track_id = q.track_id and o.title = q.title and o.id < q.id
 where q.track_id is not null;

-- 2. The natural key. `quizzes.title` is unique within a track in every authored content file,
--    which is exactly what makes it a usable upsert target.
create unique index uq_quizzes_track_title on quizzes (track_id, title);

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
  user_id     int not null,
  quiz_id     int not null,   -- the dangling id, preserved as-is
  score       float,
  total       int,
  answers     json,
  taken_at    datetime,
  archived_at datetime not null default current_timestamp
);

insert ignore into quiz_attempts_orphaned (id, user_id, quiz_id, score, total, answers, taken_at)
select a.id, a.user_id, a.quiz_id, a.score, a.total, a.answers, a.taken_at
  from quiz_attempts a
  left join quizzes q on q.id = a.quiz_id
 where q.id is null;

delete a from quiz_attempts a
  left join quizzes q on q.id = a.quiz_id
 where q.id is null;

-- 4. The referential integrity that was missing. With stable ids this can no longer fire on a
--    re-seed; cascade covers a genuine quiz deletion (a quiz dropped from a content file).
alter table quiz_attempts
  add constraint fk_quiz_attempts_quiz
  foreign key (quiz_id) references quizzes (id) on delete cascade;
