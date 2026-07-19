-- Persisted planning hierarchy: a monthly roadmap and its derived weekly plans, so the plan
-- is stable across a period (not recomputed every request) and the daily track can be derived
-- from the active week. All levels are surfaced to the user.
create table if not exists plans (
  user_id    int not null,
  kind       varchar(16) not null,   -- 'month' | 'week'
  period     varchar(16) not null,   -- '2026-07' (month) | '2026-W29' (ISO week)
  payload    jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, kind, period)
);
