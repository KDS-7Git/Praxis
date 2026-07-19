-- Row-Level Security for multi-tenant Praxis (Phase 6).
--
-- Apply this ONLY when you open signups (AUTH_MODE=multi) and after wiring the app to set the
-- acting user per connection:  SET app.user_id = '<id>';  (do this at the start of each request,
-- inside a transaction, from a connection pool). Until then, demo/single-user runs fine without it.
--
--   psql "$DATABASE_URL" -f infra/deploy/rls.sql
--
-- With RLS on, every query is automatically scoped to the current user — a defence-in-depth
-- guarantee that one user can never read another's rows even if application code has a bug.

do $$
declare t text;
begin
  foreach t in array array[
    'platform_accounts','submissions','rating_history','contest_reminders',
    'mastery','srs_state','mentor_events','quiz_attempts','lesson_progress',
    'lab_instances','flag_submissions','lab_solves','notifications'
  ]
  loop
    execute format('alter table %I enable row level security;', t);
    execute format('drop policy if exists %I_isolation on %I;', t, t);
    execute format(
      'create policy %I_isolation on %I using (user_id = current_setting(''app.user_id'')::int);',
      t, t);
  end loop;
end $$;

-- `users` itself: a user may see only their own row.
alter table users enable row level security;
drop policy if exists users_isolation on users;
create policy users_isolation on users
  using (id = current_setting('app.user_id', true)::int);

-- Global reference tables (problems, contests, tracks, lessons, quizzes, labs) stay readable to
-- all authenticated users — they contain no per-user data — so no RLS is applied to them.
