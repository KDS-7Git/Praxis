-- ── The content-pipeline layer ───────────────────────────────────────────────
-- Two tables that exist so AI output stops being taken on trust.
--
-- `ai_cache` is the pipeline's memoisation. Every pipeline run is keyed by
-- (pipeline id, revision, model, hash of the GROUNDED input), so an identical request answered
-- once is answered instantly forever after. This matters far more here than on a cloud API: the
-- dev box runs a 7B model at ~21 tok/s, so an editorial is ~30 s of wall clock. Two learners
-- asking for the editorial of the same problem is not a hypothetical — it is the normal case for
-- a shared library, and it was 30 s every single time.
--
-- The revision column is what makes the cache safe to keep: bump `rev` in the pipeline spec and
-- every stale entry is orphaned rather than served. Without it, a prompt fix would be invisible
-- to anybody whose answer was already cached, which is the classic way a cache turns a bug fix
-- into a bug report.
create table if not exists ai_cache (
  pipeline   varchar(48)  not null,        -- 'editorial' | 'resources' | 'lesson' | …
  rev        int          not null,        -- pipeline revision; bumping it retires old entries
  cache_key  varchar(64)  not null,        -- sha256 of the grounded input (hex, truncated)
  model      varchar(64)  not null,        -- which model produced it — a model swap must not reuse
  payload    jsonb        not null,
  hits       int          not null default 0,
  created_at timestamptz  not null default now(),
  used_at    timestamptz  not null default now(),
  primary key (pipeline, rev, cache_key, model)
);

create index if not exists idx_ai_cache_used on ai_cache (used_at);

-- `link_checks` is the memory of the URL verifier.
--
-- Measured on this box against the configured local model (qwen2.5-coder:7b): of 18 resource URLs
-- it generated across three topics, 5 returned a hard 404, 1 was unreachable, 3 were YouTube links
-- whose video ids do not exist, and 1 Medium article 403'd. Two thirds of a curated reading list
-- was fiction. Verification is therefore not optional — but it is also slow (a network round trip
-- per link) and repeated: the same canonical URLs come back run after run, because a model asked
-- about B-trees reaches for the same handful of sites every time.
--
-- So the check is cached by URL, not by generation. `ok=false` is cached too, and deliberately for
-- LONGER than a success is re-validated: a link that 404s today will almost certainly 404 tomorrow,
-- whereas a site that was merely down deserves another look. See linkTtlMs() in ai/verify/links.ts.
create table if not exists link_checks (
  url         varchar(700) primary key,
  ok          boolean      not null,
  status      int,                          -- last HTTP status, null when the request never landed
  reason      varchar(120) not null,        -- 'ok' | 'http-404' | 'soft-404' | 'unreachable' | …
  final_url   varchar(700),                 -- after redirects, so a shortener is recorded resolved
  title       varchar(250),                 -- the document's own <title> — existence is not relevance
  checked_at  timestamptz  not null default now()
);

create index if not exists idx_link_checks_checked on link_checks (checked_at);

-- Provenance for anything a pipeline wrote. `resources.source` and `quizzes.generated_by` already
-- say "generated", but they cannot say WHAT WAS PROVEN about it — and an unverified lesson sitting
-- indistinguishably beside a hand-authored one is the trust defect that makes generated content
-- worth less than nothing. One row per artefact, recording which checks it passed.
create table if not exists ai_provenance (
  kind        varchar(24)  not null,        -- 'lesson' | 'resource' | 'quiz' | 'practice' | …
  ref_id      varchar(64)  not null,        -- the row id (or slug) it describes
  pipeline    varchar(48)  not null,
  rev         int          not null,
  model       varchar(64)  not null,
  verified    jsonb        not null,        -- {checks:[{name,ok,note}], attempts, degraded}
  created_at  timestamptz  not null default now(),
  primary key (kind, ref_id)
);
