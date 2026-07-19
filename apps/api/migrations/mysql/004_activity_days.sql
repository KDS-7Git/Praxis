-- Per-day activity counts from platform calendar APIs (LeetCode userCalendar,
-- GfG yearwise submissions). Complements the submissions table: those APIs cover
-- the FULL account history without cookies, while per-submission APIs are capped.
create table if not exists activity_days (
  user_id  int not null,
  platform varchar(64) not null,
  day      date not null,
  cnt      int not null default 0,
  primary key (user_id, platform, day)
) engine=InnoDB default charset=utf8mb4;
