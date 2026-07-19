-- Practice (challenge) labs: a spoiler-free brief is shown, and the full guide
-- (walkthrough/solution) is revealed only when the learner explicitly asks.
alter table labs add column mode varchar(16) not null default 'guided';
alter table labs add column brief text;

-- Records an explicit solution reveal (parallels the mentor's gated reveals).
create table if not exists lab_reveals (
  user_id     int not null,
  lab_id      int not null,
  revealed_at timestamptz not null default now(),
  primary key (user_id, lab_id)
);
