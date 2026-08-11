-- Durable record of interview problems already served, so a restart does not
-- reset the "don't hand me the same problem twice" memory.
--
-- Interviews are stateless by design (the client holds the transcript), but the
-- anti-repeat memory used to be in-process only — it died with the server, and
-- the candidate queries had no ORDER BY, so the first exercise in the physical
-- table order was served again and again. That combination is the "interview
-- always gives the same question" bug. This table makes recency survive a
-- restart: pickExercise consults the last ~40 seen slugs and skips them.
create table if not exists interview_seen (
  id       int auto_increment primary key,
  user_id  int not null,
  slug     varchar(191) not null,
  seen_at  datetime not null default current_timestamp,
  key idx_interview_seen_user (user_id, seen_at)
) engine=InnoDB default charset=utf8mb4;
