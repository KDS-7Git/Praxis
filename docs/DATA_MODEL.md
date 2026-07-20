# Data Model

PostgreSQL **or** MySQL — the `DATABASE_URL` scheme picks the dialect, and parallel migration sets
live in `apps/api/migrations/pg/` and `apps/api/migrations/mysql/`. Every domain table carries
`user_id` from day one (single-user = one user row), so multi-tenancy is enabled later via
row-level security, not a migration of shape. Embeddings are stored as JSON and compared in-process
(no `pgvector` dependency), so AI recall works identically on both engines. Below is the canonical
schema in condensed form.

> Migrations are replayed on every boot. PG expresses idempotency in the DDL (`if not exists`, a
> `do $$ … pg_constraint` guard); MySQL relies on the runner swallowing duplicate-object errnos
> (1050/1060/1061/1826).

## Identity & connections

```sql
users            (id, email, password_hash, display_name, is_demo, settings jsonb, created_at)

platform_accounts(id, user_id, platform, handle, auth_tier,
                  encrypted_credential bytea NULL,   -- token/cookie, AES-256-GCM at rest
                  display_name, rating, max_rating, place, avatar, solved_count,
                  sync_cursor, status, last_synced_at, created_at,
                  backfill_done, backfill_cursor,        -- deep full-history backfill
                  submissions_cursor int NOT NULL DEFAULT 0,   -- resumable page cursor
                  submissions_fetch_done bool NOT NULL DEFAULT false,
                  last_fetch_error varchar(500),
                  UNIQUE(user_id, platform))             -- status: ok | needs_auth | rate_limited
```

There is no per-user data-encryption key: stored credentials are encrypted with one server-wide
key derived from `ENCRYPTION_PEPPER` (see [`SECURITY.md`](SECURITY.md)).

`submissions_cursor` / `submissions_fetch_done` (migration 013) make source-code fetching
**resumable** — a run that stops half-way resumes from the cursor instead of restarting, and
`last_fetch_error` keeps the reason visible instead of failing silently.

## Tracker

```sql
problems         (platform, platform_problem_id, name, rating, url,
                  tags jsonb, tags_enriched, tags_crosschecked,
                  difficulty varchar(32),              -- platform's own label: easy|medium|hard|basic
                  PRIMARY KEY(platform, platform_problem_id))

submissions      (id, user_id, platform, platform_submission_id, platform_problem_id,
                  verdict, language, submitted_at, runtime_ms, memory_kb,
                  authenticity_score real,           -- "peeked?" signal, see INTEGRATIONS
                  code text,                           -- full source when a Tier-3 cookie allows it
                  UNIQUE(user_id, platform, platform_submission_id))

rating_history   (user_id, platform, contest_id, rating, delta, place, occurred_at)
                 -- `place`, not `rank` — `rank` is reserved in MySQL 8

activity_days    (user_id, platform, day, cnt, PRIMARY KEY(user_id, platform, day))
                 -- unified heatmap source, pre-aggregated per day
```

`problems.difficulty` (migration 014) exists because GfG has no numeric rating and was storing its
difficulty label *inside* `tags`, which polluted the skill graph with fake topics like `easy`. The
label was lifted into its own column and the junk tags (and matching `mastery` rows) deleted.

## Contests

```sql
contests         (id, platform, name, url, starts_at, ends_at, duration_min)
contest_reminders(user_id, contest_id, remind_at, channels text[], sent bool)
```

## Learning

```sql
tracks           (id, slug, title, domain, summary, order_index)  -- domain: dsa|os|dbms|cn|oop|lang|cyber|webdev|devops|aiml
lessons          (id, track_id, slug, title, kind, body, order_index,
                  UNIQUE(track_id, slug))               -- kind: read|interactive|lab; body is markdown

quizzes          (id, track_id, lesson_id, title, questions jsonb, generated_by,
                  UNIQUE(track_id, title))              -- uq_quizzes_track_title, migration 015
quiz_attempts    (id, user_id, quiz_id, score, total, answers jsonb, taken_at,
                  FK quiz_id -> quizzes(id) ON DELETE CASCADE)   -- fk_quiz_attempts_quiz, 015
quiz_attempts_orphaned                                   -- archive; see below
                 (id, user_id, quiz_id, score, total, answers jsonb, taken_at, archived_at)

lesson_progress  (user_id, lesson_id, completed, completed_at, PRIMARY KEY(user_id, lesson_id))
practice_questions(id, qhash, domain, topic, difficulty, prompt, options jsonb, answer,
                  explain_md, source)                   -- `explain_md`: `explain` is reserved in MySQL
practice_attempts(id, user_id, question_id, correct, at)
resources        (id, domain, topic, title, url, kind, level, note, body, source, order_index)

mastery          (user_id, topic, score real, solved, attempts, updated_at)  -- skill graph
srs_state        (user_id, item_type, item_id, ease, interval_days, reps, due_at, reason)
```

**Quiz identity (migration 015).** `seedContent` used to delete and re-insert seeded quizzes on
every boot, re-minting each quiz's primary key. `quiz_attempts.quiz_id` had no foreign key and was
never remapped, so every recorded attempt eventually pointed at a row that no longer existed — a
past day's quiz result rendered with a null title rather than an error. The fix is upstream
(`seedContent` now upserts on the natural key `(track_id, title)`, so ids are stable), and the
migration repairs history: it repoints attempts at the surviving quiz, adds the unique index and
the missing FK, and moves attempts whose quiz is genuinely gone into `quiz_attempts_orphaned`
rather than deleting them. The archive table intentionally carries **no** FK — its whole purpose is
to hold dangling ids.

## AI / mentor

```sql
embeddings       (source_type, source_id, content, embedding jsonb, updated_at,
                  PRIMARY KEY(source_type, source_id))  -- JSON vector; cosine computed in-process
mentor_events    (id, user_id, platform, problem_id, hint_level, revealed, provider,
                  hint text, code text, created_at)
gen_jobs         (id, user_id, kind, spec jsonb, status, result jsonb, error, provider,
                  created_at, updated_at)               -- AI Studio generation queue
```

The learner profile is derived on demand from `mastery` + `submissions` rather than stored, so
there is no `learner_profile` table.

## Planning (roadmap & daily plan)

```sql
plans            (user_id, kind, period, payload jsonb, updated_at,
                  PRIMARY KEY(user_id, kind, period))   -- kind: month|week; period: '2026-07' | '2026-W29'
plan_versions    (id, user_id, kind, period, payload jsonb, created_at)  -- every regeneration, kept
plan_progress    (user_id, date, item_key, done, done_at,
                  PRIMARY KEY(user_id, date, item_key))
```

`plan_progress` (migration 012) is what makes a day's checklist survive a reload — items are keyed
by a stable `item_key` rather than by list position, so regenerating the plan does not silently
re-tick or un-tick unrelated work. `plan_versions` keeps each superseded plan instead of
overwriting it, which is what `GET /api/roadmap/history` reads.

## App settings

```sql
app_settings     (k, v jsonb, updated_at)   -- global, user-independent toggles
```

Holds server-wide switches that are not environment variables because they are changed from the
UI: `suggestMode` (`equal` | `weighted`), `suggestWeights`, `analysisContestCount`,
`llmTagCrosscheck`, `aiAskLibrary`, `aiExplainBack`.

## Cyber labs

```sql
labs             (id, slug, title, category, difficulty, summary, guide, brief,
                  requires jsonb, compose_ref, flag_hash, points, mode)  -- mode: guided|blind
lab_instances    (id, user_id, lab_id, status, container, network, access_url,
                  started_at, expires_at)
                 -- status: provisioning | running | solved | expired | torn_down
flag_submissions (id, user_id, lab_id, submitted_flag, correct bool, at)
lab_solves       (user_id, lab_id, solved_at, PRIMARY KEY(user_id, lab_id))
lab_reveals      (user_id, lab_id, revealed_at, PRIMARY KEY(user_id, lab_id))
```

## Code Lab

```sql
code_exercises   (id, slug, track_id, lesson_id, title, language, difficulty,
                  prompt, starter, tests jsonb, solution, source, order_index)
code_submissions (id, user_id, exercise_id, language, code, passed, total, ok,
                  detail jsonb, at)
```

## Notifications

```sql
notifications    (id, user_id, type, payload jsonb, channel, status, created_at)
contest_reminders(user_id, contest_id, remind_at, channels, sent)

push_devices     (id, user_id, token varchar(512), provider, platform, label,
                  created_at, last_ok_at, last_error, disabled,
                  UNIQUE(token))                        -- uq_push_devices_token
                 -- provider: fcm|expo (inferred from the token, never trusted from the client)
                 -- platform: android|ios|web
```

Per-user notification preferences are **not** a table — they live under `users.settings.notify`
(`{ channels, leadMinutes, telegramChatId, email }`) and are patched with a JSON merge so a write
cannot clobber sibling settings keys.

`push_devices` (migration 016) deliberately has **no** FK on `user_id`: a physical device can move
between profiles, and the unique key is the token, so re-registering simply re-points the install
at the current user. `disabled` is set only when the transport that *owns* the token reports a
permanent failure — a rejection from the other transport is not evidence the device is dead.

## Indexing & performance notes

- Hot query — the heatmap — is a single indexed scan on `activity_days(user_id, platform, day)`,
  which is already the primary key and already pre-aggregated per day.
- `submissions` partitioned by `user_id` hash when multi-tenant scale arrives (partition key
  chosen now so it's painless later).
- Embeddings are scanned and compared in-process, so recall cost is linear in corpus size. That is
  fine at the current scale (low thousands); a real vector index is the upgrade path if the corpus
  grows, and it is the one place the dual-dialect choice costs something.
- Supporting indexes added by later migrations: `idx_plan_progress_user_date` on
  `plan_progress(user_id, date)`, `idx_plan_versions_lookup` on
  `plan_versions(user_id, kind, period, id)`, and `idx_push_devices_user` on
  `push_devices(user_id, disabled)`.
