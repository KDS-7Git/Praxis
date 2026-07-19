-- App-wide (user-independent) settings as a small JSON key/value store (global toggles for
-- background jobs, e.g. the GPU-heavy LLM tag cross-check — off by default).
create table if not exists app_settings (
  k          varchar(128) primary key,
  v          json not null,
  updated_at datetime not null default current_timestamp on update current_timestamp
);

-- Stamped when a problem's tags have been LLM cross-checked (distinct from tags_enriched).
-- (A duplicate-column error on re-run is swallowed by the idempotent migration runner.)
alter table problems add column tags_crosschecked datetime;
