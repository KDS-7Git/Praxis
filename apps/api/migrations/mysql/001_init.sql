-- Praxis schema (MySQL 8). Multi-user, multi-platform. Arrays/vectors are JSON.
-- No FK constraints (indexes only) to keep the port robust; the app enforces relationships.

create table if not exists users (
  id            int auto_increment primary key,
  email         varchar(255) unique,
  password_hash varchar(255),
  display_name  varchar(255),
  is_demo       tinyint(1) not null default 0,
  settings      json,
  created_at    datetime not null default current_timestamp
) engine=InnoDB default charset=utf8mb4;

create table if not exists platform_accounts (
  id                   int auto_increment primary key,
  user_id              int not null,
  platform             varchar(64) not null,
  handle               varchar(255) not null,
  auth_tier            int not null default 1,
  encrypted_credential blob,
  display_name         varchar(255),
  rating               int,
  max_rating           int,
  place                varchar(64),
  avatar               varchar(512),
  sync_cursor          varchar(255),
  status               varchar(32) not null default 'ok',
  last_synced_at       datetime,
  created_at           datetime not null default current_timestamp,
  unique key uq_user_platform (user_id, platform)
) engine=InnoDB default charset=utf8mb4;

create table if not exists problems (
  platform            varchar(64) not null,
  platform_problem_id varchar(255) not null,
  name                varchar(512),
  rating              int,
  tags                json,
  url                 varchar(512),
  primary key (platform, platform_problem_id)
) engine=InnoDB default charset=utf8mb4;

create table if not exists submissions (
  id                     bigint auto_increment primary key,
  user_id                int not null,
  platform               varchar(64) not null,
  platform_submission_id varchar(255) not null,
  platform_problem_id    varchar(255),
  verdict                varchar(32),
  language               varchar(128),
  submitted_at           datetime not null,
  runtime_ms             int,
  memory_kb              int,
  authenticity_score     float,
  unique key uq_sub (user_id, platform, platform_submission_id),
  key idx_sub_user_date (user_id, submitted_at),
  key idx_sub_user_verdict (user_id, verdict),
  key idx_sub_user_plat (user_id, platform)
) engine=InnoDB default charset=utf8mb4;

create table if not exists rating_history (
  user_id      int not null,
  platform     varchar(64) not null,
  contest_id   varchar(128) not null,
  contest_name varchar(512),
  rating       int,
  delta        int,
  place        int,
  occurred_at  datetime not null,
  primary key (user_id, platform, contest_id)
) engine=InnoDB default charset=utf8mb4;

create table if not exists contests (
  platform     varchar(64) not null,
  contest_id   varchar(191) not null,
  name         varchar(512),
  url          varchar(512),
  starts_at    datetime,
  duration_min int,
  phase        varchar(32),
  primary key (platform, contest_id),
  key idx_contests_start (starts_at)
) engine=InnoDB default charset=utf8mb4;

create table if not exists contest_reminders (
  id          int auto_increment primary key,
  user_id     int not null,
  platform    varchar(64) not null,
  contest_id  varchar(191) not null,
  remind_at   datetime not null,
  channels    json,
  sent        tinyint(1) not null default 0,
  unique key uq_reminder (user_id, platform, contest_id, remind_at)
) engine=InnoDB default charset=utf8mb4;

create table if not exists mastery (
  user_id    int not null,
  topic      varchar(191) not null,
  score      float not null default 0,
  solved     int not null default 0,
  attempts   int not null default 0,
  updated_at datetime not null default current_timestamp,
  primary key (user_id, topic)
) engine=InnoDB default charset=utf8mb4;

create table if not exists srs_state (
  user_id       int not null,
  item_type     varchar(32) not null,
  item_id       varchar(191) not null,
  ease          float not null default 2.5,
  interval_days int not null default 0,
  reps          int not null default 0,
  due_at        datetime not null default current_timestamp,
  reason        varchar(64),
  primary key (user_id, item_type, item_id)
) engine=InnoDB default charset=utf8mb4;

create table if not exists mentor_events (
  id         bigint auto_increment primary key,
  user_id    int not null,
  platform   varchar(64),
  problem_id varchar(255),
  hint_level int,
  revealed   tinyint(1) not null default 0,
  provider   varchar(64),
  created_at datetime not null default current_timestamp
) engine=InnoDB default charset=utf8mb4;

create table if not exists tracks (
  id          int auto_increment primary key,
  slug        varchar(191) unique not null,
  title       varchar(255) not null,
  domain      varchar(64) not null,
  summary     text,
  order_index int not null default 0
) engine=InnoDB default charset=utf8mb4;

create table if not exists lessons (
  id          int auto_increment primary key,
  track_id    int not null,
  slug        varchar(191) not null,
  title       varchar(255) not null,
  kind        varchar(32) not null default 'read',
  body        mediumtext,
  order_index int not null default 0,
  unique key uq_lesson (track_id, slug)
) engine=InnoDB default charset=utf8mb4;

create table if not exists quizzes (
  id           int auto_increment primary key,
  track_id     int,
  lesson_id    int,
  title        varchar(255) not null,
  questions    json,
  generated_by varchar(32)
) engine=InnoDB default charset=utf8mb4;

create table if not exists quiz_attempts (
  id       bigint auto_increment primary key,
  user_id  int not null,
  quiz_id  int not null,
  score    float,
  total    int,
  answers  json,
  taken_at datetime not null default current_timestamp
) engine=InnoDB default charset=utf8mb4;

create table if not exists lesson_progress (
  user_id      int not null,
  lesson_id    int not null,
  completed    tinyint(1) not null default 0,
  completed_at datetime,
  primary key (user_id, lesson_id)
) engine=InnoDB default charset=utf8mb4;

create table if not exists labs (
  id          int auto_increment primary key,
  slug        varchar(191) unique not null,
  title       varchar(255) not null,
  category    varchar(64) not null,
  difficulty  varchar(32) not null default 'easy',
  summary     text,
  guide       mediumtext,
  requires    json,
  compose_ref varchar(255),
  flag_hash   varchar(128),
  points      int not null default 100
) engine=InnoDB default charset=utf8mb4;

create table if not exists lab_instances (
  id          bigint auto_increment primary key,
  user_id     int not null,
  lab_id      int not null,
  status      varchar(32) not null default 'provisioning',
  container   varchar(255),
  network     varchar(255),
  access_url  varchar(255),
  started_at  datetime not null default current_timestamp,
  expires_at  datetime
) engine=InnoDB default charset=utf8mb4;

create table if not exists flag_submissions (
  id      bigint auto_increment primary key,
  user_id int not null,
  lab_id  int not null,
  correct tinyint(1) not null,
  at      datetime not null default current_timestamp
) engine=InnoDB default charset=utf8mb4;

create table if not exists lab_solves (
  user_id   int not null,
  lab_id    int not null,
  solved_at datetime not null default current_timestamp,
  primary key (user_id, lab_id)
) engine=InnoDB default charset=utf8mb4;

create table if not exists notifications (
  id         bigint auto_increment primary key,
  user_id    int not null,
  type       varchar(64) not null,
  payload    json,
  channel    varchar(32),
  status     varchar(32) not null default 'pending',
  created_at datetime not null default current_timestamp
) engine=InnoDB default charset=utf8mb4;
