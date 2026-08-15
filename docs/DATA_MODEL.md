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
tracks           (id, slug, title, domain, summary, order_index)
                 -- domain: dsa|os|dbms|cn|oop|lang|cyber|systemdesign|webdev|devops|aiml|core|aptitude|tools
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

`practice_questions.domain` mostly mirrors `tracks.domain`, with one legacy spelling:
practice rows tagged `system-design` name the same domain as tracks' `systemdesign`. The
skill-roadmap engine canonicalizes the former to the latter on read (`canonDomain` in
`learn/skillmap.ts`) rather than migrating the rows, so the bank and attempt counts reach the
`systemdesign` roadmap instead of orbiting a domain no track has.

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

## General-purpose chat

```sql
chat_conversations  (id, user_id, title varchar(191) NOT NULL, created_at, updated_at)
                    -- threads; title derived from the first user turn, renameable, never NULL
chat_messages       (id, conversation_id, role 'user'|'assistant', content text,
                     provider, model, created_at)
                    -- append-only transcript; provider/model are per ASSISTANT row, never per
                    -- thread, so a fallback cannot relabel history a different model wrote
```

Two tables rather than one JSON blob per thread: a transcript is append-only and read back a page
at a time, so one turn is inserted — and a *failed* turn is not inserted — without rewriting the
whole conversation, and a long thread cannot overflow a JSON column and lose its earlier half.
`chat_messages` rows are never written with `role='assistant'` on a failed turn; the failure is
reported to the client instead (see `docs/AI_ASSISTANT.md`).

## Planning (roadmap & daily plan)

```sql
plans            (user_id, kind, period, payload jsonb, updated_at,
                  PRIMARY KEY(user_id, kind, period))
                 -- kind: month|week|day|skillfocus
                 -- period: '2026-07' | '2026-W29' | '2026-08-15' | 'all'
plan_versions    (id, user_id, kind, period, payload jsonb, created_at)  -- every regeneration, kept
plan_progress    (user_id, date, item_key, done, done_at,
                  PRIMARY KEY(user_id, date, item_key))
```

`plan_progress` (migration 012) is what makes a day's checklist survive a reload — items are keyed
by a stable `item_key` rather than by list position, so regenerating the plan does not silently
re-tick or un-tick unrelated work. Progress used to live in `localStorage` keyed by **array index**,
so a tick pointed at "slot 3" and re-attached itself to whatever later occupied that slot.
`plan_versions` keeps each superseded plan instead of overwriting it, which is what
`GET /api/roadmap/history` reads; `savePlan()` archives with an `insert … select` *before* the
upsert, and that archive step is deliberately allowed to fail without blocking the save — losing a
history row is recoverable, losing the plan the user is about to work from is not.

**A day with no row is a day that did not happen.** The absence of a `plans` row for a past date is
information, and `GET /api/plan?date=<past>` used to discard it: with nothing stored it rebuilt the
day from *today's* live suggestions and returned it indistinguishably from a real record, so a day
the user never opened Praxis showed a full slate they had supposedly been set. It now returns
`recorded: false` and empty solve/read lists, while keeping the ticks, revisions and actual solves —
those are real history regardless of whether a slate was pinned. The write path is guarded to match:
progress against a **future** date is a 400, against an unrecorded past day a **409**, and a
malformed date a 400 rather than being silently rewritten to today — so a stray `plan_progress` row
can never become the only trace of a day that never existed. A *failed* slate lookup is not treated
as a rejection: only a definite "no slate" blocks the write, since the insert is the source of truth.

Because a week can straddle a month boundary, `weeksOfMonth()` lists it under **both** months, and
`buildMonth()` re-slices the topic pool per month — so the same week appears in two months' `weeks[]`
arrays with a **different theme and target in each**. Its standalone `plans` row, however, is keyed
by the ISO week alone (`kind='week', period='2026-W31'`), so only one of those two versions is ever
persisted: whichever month built it first, recorded in the payload's own `month` field. That is why
the client passes the owning month explicitly (`#/roadmap/week/<key>?period=<month>`) instead of
re-deriving one from the week's Monday — a date-derived lookup can land on the other month and show
the user a different plan than the card they clicked.

**`kind='skillfocus'` is a choice, not a plan.** The skill-roadmap engine (`learn/skillmap.ts`,
see [`ARCHITECTURE.md`](ARCHITECTURE.md)) computes every domain's roadmap live from
`lesson_progress` and persists nothing about it — a projection recomputed on request cannot drift
from the truth the way a stored copy could. The one thing it stores is which domains the user has
put on the daily plan and at what pace, because that is a decision, not a derivable fact: a single
row per user with `period='all'` and payload `{ domains: { <domain>: { pace, since } } }`.
Unfocusing a domain removes its key from the payload; the row itself stays.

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

`lab_reveals` is the gate for a practice lab's walkthrough, and `revealLabSolution()` is its only
writer. Because that writer refuses to record a reveal for a lab the learner has not attempted, a
reveal row *implies* an attempt — so the read path checks `revealed` alone rather than re-deriving
attempt state, which could only let the two disagree. Both refusals (`not-started`,
`no-walkthrough`) are checked **before** the insert: the earlier order recorded the reveal and then
returned no guide, permanently charging the learner for something never delivered.

## Code Lab

```sql
code_exercises   (id, slug, track_id, lesson_id, title, language, difficulty,
                  prompt, starter, tests jsonb, solution, source, order_index)
                 -- language: python|javascript|cpp|c|java|go|bash|sql
code_submissions (id, user_id, exercise_id, language, code, passed, total, ok,
                  detail jsonb, at)
```

`tests` is an array of `{ stdin, expected }`, and `expected` is never hand-written: at boot the
seeder derives it by running the exercise's reference solution against each `stdin` through the
real sandbox, so a seeded exercise is correct by construction. For every language but SQL,
`stdin` is the program's standard input. For `language='sql'` it means something different: a full
seed script (`CREATE TABLE`s + `INSERT`s) executed in the same in-memory SQLite session as the
submission (`cat input.txt main.sql | sqlite3 --batch --bail :memory:`), so the query runs against
the tables the test just built. Because the two "stdin"s are not interchangeable, SQL exercises
lock to SQL and stdin→stdout exercises exclude SQL — the submit route rejects a cross-language
attempt with a 400 rather than judging apples against parse errors.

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
- Chat (017) indexes the two access paths it actually has: `idx_chat_conv_user` on
  `chat_conversations(user_id, updated_at)` for the most-recently-used thread rail, and
  `idx_chat_msg_conv` on `chat_messages(conversation_id, id)` for reading one transcript in order.
