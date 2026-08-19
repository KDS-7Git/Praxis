-- ── The content-pipeline layer ───────────────────────────────────────────────
-- See migrations/pg/020_ai_pipeline.sql for the reasoning; this is the MySQL spelling.
--
-- One dialect note that is not cosmetic: `url` is the primary key of link_checks and MySQL's
-- InnoDB index limit is 3072 bytes, which is 768 characters at utf8mb4. 700 fits with room to
-- spare and is longer than any real documentation URL; the verifier rejects anything longer
-- before it reaches here, so a giant tracking URL cannot fail the insert.
create table if not exists ai_cache (
  pipeline   varchar(48)  not null,
  rev        int          not null,
  cache_key  varchar(64)  not null,
  model      varchar(64)  not null,
  payload    json         not null,
  hits       int          not null default 0,
  created_at datetime     not null default current_timestamp,
  used_at    datetime     not null default current_timestamp,
  primary key (pipeline, rev, cache_key, model),
  key idx_ai_cache_used (used_at)
);

create table if not exists link_checks (
  url         varchar(700) not null,
  ok          tinyint(1)   not null,
  status      int,
  reason      varchar(120) not null,
  final_url   varchar(700),
  title       varchar(250),
  checked_at  datetime     not null default current_timestamp,
  primary key (url),
  key idx_link_checks_checked (checked_at)
);

create table if not exists ai_provenance (
  kind        varchar(24)  not null,
  ref_id      varchar(64)  not null,
  pipeline    varchar(48)  not null,
  rev         int          not null,
  model       varchar(64)  not null,
  verified    json         not null,
  created_at  datetime     not null default current_timestamp,
  primary key (kind, ref_id)
);
