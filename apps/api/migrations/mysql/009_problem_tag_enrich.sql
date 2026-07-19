-- Marks problems whose topic tags have been backfilled via the platform's problem-meta API.
-- (A duplicate-column error on re-run is swallowed by the idempotent migration runner.)
alter table problems add column tags_enriched datetime;
