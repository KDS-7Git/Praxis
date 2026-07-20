-- Daily-plan completion, per user per DAY per ITEM. Until now the daily plan was recomputed
-- on every request with no persistence at all, and the client ticked items in localStorage
-- keyed by ARRAY INDEX — so a tick pointed at "slot 3", not at a problem, and drifted the
-- moment the plan was regenerated. `item_key` is a STABLE content key (e.g.
-- 'solve:codeforces:1934A', 'read:res:1712') so a tick survives regeneration and history.
create table if not exists plan_progress (
  user_id  int not null,
  date     date not null,
  item_key varchar(191) not null,
  done     boolean not null default false,
  done_at  timestamptz,
  primary key (user_id, date, item_key)
);

create index if not exists idx_plan_progress_user_date on plan_progress (user_id, date);

-- Prior versions of a persisted plan. Regenerating a month used to overwrite `plans.payload`
-- in place, silently discarding the plan the user may already have been working to. Every
-- overwrite now archives the outgoing payload here first, so a regenerate is non-destructive
-- and an earlier plan stays inspectable.
create table if not exists plan_versions (
  id         bigserial primary key,
  user_id    int not null,
  kind       varchar(16) not null,   -- 'month' | 'week'
  period     varchar(16) not null,   -- '2026-07' | '2026-W29'
  payload    jsonb,
  created_at timestamptz not null default now()  -- when the archived version was REPLACED
);

create index if not exists idx_plan_versions_lookup on plan_versions (user_id, kind, period, id);
