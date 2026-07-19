-- App-wide (user-independent) settings as a small JSON key/value store. Used for global
-- toggles that steer background jobs — e.g. the GPU-heavy LLM tag cross-check, which is off
-- by default and only runs when explicitly enabled here (problems are shared across users,
-- so tagging policy belongs at the app level, not per-user).
create table if not exists app_settings (
  k          varchar(128) primary key,
  v          jsonb not null,
  updated_at timestamptz not null default now()
);

-- Stamped when a problem's tags have been LLM cross-checked. Distinct from tags_enriched
-- (which marks the tagless-backfill pass) so the cross-check is independently resumable and
-- never re-bills the model on a problem it already reconciled.
alter table problems add column if not exists tags_crosschecked timestamptz;
