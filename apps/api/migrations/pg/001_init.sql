-- Praxis schema (Postgres). Multi-user, multi-platform. Arrays/vectors are JSONB.
-- No FK constraints (indexes only) to keep the port robust; the app enforces relationships.

create table if not exists users (
  id            serial primary key,
  email         varchar(255) unique,
  password_hash varchar(255),
  display_name  varchar(255),
  is_demo       boolean not null default false,
  settings      jsonb,
  created_at    timestamptz not null default now()
);

create table if not exists platform_accounts (
  id                   serial primary key,
  user_id              int not null,
  platform             varchar(64) not null,
  handle               varchar(255) not null,
  auth_tier            int not null default 1,
  encrypted_credential bytea,
  display_name         varchar(255),
  rating               int,
  max_rating           int,
  place                varchar(64),
  avatar               varchar(512),
  sync_cursor          varchar(255),
  status               varchar(32) not null default 'ok',
  last_synced_at       timestamptz,
  created_at           timestamptz not null default now(),
  constraint uq_user_platform unique (user_id, platform)
);

create table if not exists problems (
  platform            varchar(64) not null,
  platform_problem_id varchar(255) not null,
  name                varchar(512),
  rating              int,
  tags                jsonb,
  url                 varchar(512),
  primary key (platform, platform_problem_id)
);

create table if not exists submissions (
  id                     bigserial primary key,
  user_id                int not null,
  platform               varchar(64) not null,
  platform_submission_id varchar(255) not null,
  platform_problem_id    varchar(255),
  verdict                varchar(32),
  language               varchar(128),
  submitted_at           timestamptz not null,
  runtime_ms             int,
  memory_kb              int,
  authenticity_score     real,
  constraint uq_sub unique (user_id, platform, platform_submission_id)
);

create index if not exists idx_sub_user_date on submissions (user_id, submitted_at);
create index if not exists idx_sub_user_verdict on submissions (user_id, verdict);
create index if not exists idx_sub_user_plat on submissions (user_id, platform);

create table if not exists rating_history (
  user_id      int not null,
  platform     varchar(64) not null,
  contest_id   varchar(128) not null,
  contest_name varchar(512),
  rating       int,
  delta        int,
  place        int,
  occurred_at  timestamptz not null,
  primary key (user_id, platform, contest_id)
);

create table if not exists contests (
  platform     varchar(64) not null,
  contest_id   varchar(191) not null,
  name         varchar(512),
  url          varchar(512),
  starts_at    timestamptz,
  duration_min int,
  phase        varchar(32),
  primary key (platform, contest_id)
);

create index if not exists idx_contests_start on contests (starts_at);

create table if not exists contest_reminders (
  id          serial primary key,
  user_id     int not null,
  platform    varchar(64) not null,
  contest_id  varchar(191) not null,
  remind_at   timestamptz not null,
  channels    jsonb,
  sent        boolean not null default false,
  constraint uq_reminder unique (user_id, platform, contest_id, remind_at)
);

create table if not exists mastery (
  user_id    int not null,
  topic      varchar(191) not null,
  score      real not null default 0,
  solved     int not null default 0,
  attempts   int not null default 0,
  updated_at timestamptz not null default now(),
  primary key (user_id, topic)
);

create table if not exists srs_state (
  user_id       int not null,
  item_type     varchar(32) not null,
  item_id       varchar(191) not null,
  ease          real not null default 2.5,
  interval_days int not null default 0,
  reps          int not null default 0,
  due_at        timestamptz not null default now(),
  reason        varchar(64),
  primary key (user_id, item_type, item_id)
);

create table if not exists mentor_events (
  id         bigserial primary key,
  user_id    int not null,
  platform   varchar(64),
  problem_id varchar(255),
  hint_level int,
  revealed   boolean not null default false,
  provider   varchar(64),
  created_at timestamptz not null default now()
);

create table if not exists tracks (
  id          serial primary key,
  slug        varchar(191) unique not null,
  title       varchar(255) not null,
  domain      varchar(64) not null,
  summary     text,
  order_index int not null default 0
);

create table if not exists lessons (
  id          serial primary key,
  track_id    int not null,
  slug        varchar(191) not null,
  title       varchar(255) not null,
  kind        varchar(32) not null default 'read',
  body        text,
  order_index int not null default 0,
  constraint uq_lesson unique (track_id, slug)
);

create table if not exists quizzes (
  id           serial primary key,
  track_id     int,
  lesson_id    int,
  title        varchar(255) not null,
  questions    jsonb,
  generated_by varchar(32)
);

create table if not exists quiz_attempts (
  id       bigserial primary key,
  user_id  int not null,
  quiz_id  int not null,
  score    real,
  total    int,
  answers  jsonb,
  taken_at timestamptz not null default now()
);

create table if not exists lesson_progress (
  user_id      int not null,
  lesson_id    int not null,
  completed    boolean not null default false,
  completed_at timestamptz,
  primary key (user_id, lesson_id)
);

create table if not exists labs (
  id          serial primary key,
  slug        varchar(191) unique not null,
  title       varchar(255) not null,
  category    varchar(64) not null,
  difficulty  varchar(32) not null default 'easy',
  summary     text,
  guide       text,
  requires    jsonb,
  compose_ref varchar(255),
  flag_hash   varchar(128),
  points      int not null default 100
);

create table if not exists lab_instances (
  id          bigserial primary key,
  user_id     int not null,
  lab_id      int not null,
  status      varchar(32) not null default 'provisioning',
  container   varchar(255),
  network     varchar(255),
  access_url  varchar(255),
  started_at  timestamptz not null default now(),
  expires_at  timestamptz
);

create table if not exists flag_submissions (
  id      bigserial primary key,
  user_id int not null,
  lab_id  int not null,
  correct boolean not null,
  at      timestamptz not null default now()
);

create table if not exists lab_solves (
  user_id   int not null,
  lab_id    int not null,
  solved_at timestamptz not null default now(),
  primary key (user_id, lab_id)
);

create table if not exists notifications (
  id         bigserial primary key,
  user_id    int not null,
  type       varchar(64) not null,
  payload    jsonb,
  channel    varchar(32),
  status     varchar(32) not null default 'pending',
  created_at timestamptz not null default now()
);
