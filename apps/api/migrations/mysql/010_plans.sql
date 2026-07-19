-- Persisted planning hierarchy (monthly roadmap + derived weekly plans).
create table if not exists plans (
  user_id    int not null,
  kind       varchar(16) not null,
  period     varchar(16) not null,
  payload    json,
  updated_at datetime not null default current_timestamp,
  primary key (user_id, kind, period)
);
