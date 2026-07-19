-- Generation jobs, resources, coding exercises, practice banks, embeddings (MySQL 8).

create table if not exists gen_jobs (
  id         bigint auto_increment primary key,
  user_id    int,
  kind       varchar(32) not null,
  spec       json,
  status     varchar(16) not null default 'queued',
  result     json,
  error      text,
  provider   varchar(32),
  created_at datetime not null default current_timestamp,
  updated_at datetime not null default current_timestamp,
  key idx_genjobs_status (status, created_at)
) engine=InnoDB default charset=utf8mb4;

create table if not exists resources (
  id          int auto_increment primary key,
  domain      varchar(64) not null,
  topic       varchar(191) not null,
  title       varchar(300) not null,
  url         varchar(512),
  kind        varchar(32) not null default 'article',
  level       varchar(32) not null default 'all',
  note        text,
  source      varchar(32) not null default 'seed',
  order_index int not null default 0,
  unique key uq_resource (topic, title),
  key idx_resources_domain (domain, level)
) engine=InnoDB default charset=utf8mb4;

create table if not exists code_exercises (
  id          int auto_increment primary key,
  slug        varchar(191) unique not null,
  track_id    int,
  lesson_id   int,
  title       varchar(255) not null,
  language    varchar(32) not null,
  difficulty  varchar(32) not null default 'beginner',
  prompt      mediumtext not null,
  starter     mediumtext,
  tests       json,
  solution    mediumtext,
  source      varchar(32) not null default 'seed',
  order_index int not null default 0
) engine=InnoDB default charset=utf8mb4;

create table if not exists code_submissions (
  id          bigint auto_increment primary key,
  user_id     int not null,
  exercise_id int,
  language    varchar(32) not null,
  code        mediumtext not null,
  passed      int not null default 0,
  total       int not null default 0,
  ok          tinyint(1) not null default 0,
  detail      json,
  at          datetime not null default current_timestamp
) engine=InnoDB default charset=utf8mb4;

create table if not exists practice_questions (
  id          int auto_increment primary key,
  qhash       varchar(64) unique,
  domain      varchar(64) not null,
  topic       varchar(191) not null,
  difficulty  varchar(32) not null default 'beginner',
  prompt      text not null,
  options     json,
  answer      int not null default 0,
  explain_md  text,
  source      varchar(32) not null default 'seed',
  key idx_practice_filter (domain, difficulty)
) engine=InnoDB default charset=utf8mb4;

create table if not exists practice_attempts (
  id          bigint auto_increment primary key,
  user_id     int not null,
  question_id int,
  correct     tinyint(1) not null,
  at          datetime not null default current_timestamp
) engine=InnoDB default charset=utf8mb4;

-- Embeddings stored as JSON arrays; cosine similarity is computed in the app (MySQL 8 has no vector type).
create table if not exists embeddings (
  source_type varchar(32) not null,
  source_id   varchar(191) not null,
  content     text,
  embedding   json,
  updated_at  datetime not null default current_timestamp,
  primary key (source_type, source_id)
) engine=InnoDB default charset=utf8mb4;
