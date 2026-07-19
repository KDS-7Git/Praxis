-- Generation jobs, resources, coding exercises, practice banks, embeddings (Postgres).

create table if not exists gen_jobs (
  id         bigserial primary key,
  user_id    int,
  kind       varchar(32) not null,
  spec       jsonb,
  status     varchar(16) not null default 'queued',
  result     jsonb,
  error      text,
  provider   varchar(32),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_genjobs_status on gen_jobs (status, created_at);

create table if not exists resources (
  id          serial primary key,
  domain      varchar(64) not null,
  topic       varchar(191) not null,
  title       varchar(300) not null,
  url         varchar(512),
  kind        varchar(32) not null default 'article',
  level       varchar(32) not null default 'all',
  note        text,
  source      varchar(32) not null default 'seed',
  order_index int not null default 0,
  constraint uq_resource unique (topic, title)
);

create index if not exists idx_resources_domain on resources (domain, level);

create table if not exists code_exercises (
  id          serial primary key,
  slug        varchar(191) unique not null,
  track_id    int,
  lesson_id   int,
  title       varchar(255) not null,
  language    varchar(32) not null,
  difficulty  varchar(32) not null default 'beginner',
  prompt      text not null,
  starter     text,
  tests       jsonb,
  solution    text,
  source      varchar(32) not null default 'seed',
  order_index int not null default 0
);

create table if not exists code_submissions (
  id          bigserial primary key,
  user_id     int not null,
  exercise_id int,
  language    varchar(32) not null,
  code        text not null,
  passed      int not null default 0,
  total       int not null default 0,
  ok          boolean not null default false,
  detail      jsonb,
  at          timestamptz not null default now()
);

create table if not exists practice_questions (
  id          serial primary key,
  qhash       varchar(64) unique,
  domain      varchar(64) not null,
  topic       varchar(191) not null,
  difficulty  varchar(32) not null default 'beginner',
  prompt      text not null,
  options     jsonb,
  answer      int not null default 0,
  explain_md  text,
  source      varchar(32) not null default 'seed'
);

create index if not exists idx_practice_filter on practice_questions (domain, difficulty);

create table if not exists practice_attempts (
  id          bigserial primary key,
  user_id     int not null,
  question_id int,
  correct     boolean not null,
  at          timestamptz not null default now()
);

-- Embeddings stored as JSONB arrays; cosine similarity is computed in the app (no vector extension required).
create table if not exists embeddings (
  source_type varchar(32) not null,
  source_id   varchar(191) not null,
  content     text,
  embedding   jsonb,
  updated_at  timestamptz not null default now(),
  primary key (source_type, source_id)
);
