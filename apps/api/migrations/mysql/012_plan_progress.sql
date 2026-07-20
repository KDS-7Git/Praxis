-- Daily-plan completion, per user per DAY per ITEM. `item_key` is a STABLE content key
-- (e.g. 'solve:codeforces:1934A', 'read:res:1712') rather than an array index, so a tick
-- survives plan regeneration.
create table if not exists plan_progress (
  user_id  int not null,
  date     date not null,
  item_key varchar(191) not null,
  done     tinyint(1) not null default 0,
  done_at  datetime,
  primary key (user_id, date, item_key),
  key idx_plan_progress_user_date (user_id, date)
);

-- Prior versions of a persisted plan, archived before `plans.payload` is overwritten, so a
-- regenerate never silently discards the plan the user was already working to.
create table if not exists plan_versions (
  id         bigint auto_increment primary key,
  user_id    int not null,
  kind       varchar(16) not null,
  period     varchar(16) not null,
  payload    json,
  created_at datetime not null default current_timestamp,
  key idx_plan_versions_lookup (user_id, kind, period, id)
);
