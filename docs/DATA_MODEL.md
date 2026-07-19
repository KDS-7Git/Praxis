# Data Model

PostgreSQL. Every domain table carries `user_id` from day one (single-user = one user row),
so multi-tenancy is enabled later via row-level security, not a migration of shape. `pgvector`
powers AI recall. Below is the canonical schema in condensed form.

## Identity & connections

```sql
users            (id, email, display_name, password_hash, created_at, settings jsonb)
-- per-user data encryption key, itself encrypted with a key derived from the user's password
user_keys        (user_id, wrapped_dek, kdf_params)

platform_accounts(id, user_id, platform, handle, auth_tier,
                  encrypted_credential bytea NULL,   -- token/password, encrypted with user DEK
                  sync_cursor, last_synced_at, status)   -- status: ok | needs_auth | rate_limited
```

## Tracker

```sql
problems         (id, platform, platform_problem_id, title, url, difficulty,
                  topics text[], UNIQUE(platform, platform_problem_id))

submissions      (id, user_id, platform, platform_submission_id, problem_id,
                  verdict, language, submitted_at, runtime_ms, memory_kb,
                  authenticity_score real,           -- "peeked?" signal, see INTEGRATIONS
                  code_ref,                            -- pointer to stored source (optional)
                  UNIQUE(platform, platform_submission_id))

rating_history   (user_id, platform, contest_id, rating, delta, rank, occurred_at)

activity         (user_id, date, platform, kind, weight)   -- unified heatmap source
                 -- kind: solve | commit | lab | lesson | contest
```

## Contests

```sql
contests         (id, platform, name, url, starts_at, ends_at, duration_min)
contest_reminders(user_id, contest_id, remind_at, channels text[], sent bool)
```

## Learning

```sql
tracks           (id, slug, title, domain, description, order_index)  -- domain: dsa|os|dbms|cn|oop|lang|cyber
lessons          (id, track_id, slug, title, body_ref, kind, order_index) -- kind: read|interactive|lab
practice_tests   (id, track_id, title, spec jsonb, generated_by, version)
test_attempts    (id, user_id, test_id, score, answers jsonb, taken_at)
mastery          (user_id, topic, score real, confidence real, updated_at)  -- skill graph
srs_state        (user_id, item_type, item_id, ease, interval_days, due_at) -- spaced repetition
```

## AI / mentor

```sql
learner_profile  (user_id, summary text, style jsonb, updated_at)  -- distilled profile
embeddings       (id, user_id, source_type, source_id, embedding vector(1024))  -- pgvector; RAG recall
mentor_events    (id, user_id, problem_id, hint_level, revealed_solution bool, created_at)
ai_usage         (user_id, day, provider, tokens_in, tokens_out, cost_estimate)
```

## Cyber labs

```sql
labs             (id, slug, category, difficulty, requires text[],  -- e.g. {'pc'}
                  manifest_ref, flags jsonb, version, generated_by)
lab_instances    (id, user_id, lab_id, status, network_id, started_at, expires_at)
                 -- status: provisioning | running | solved | expired | torn_down
flag_submissions (id, user_id, lab_id, submitted_flag, correct bool, at)
```

## Notifications

```sql
notification_prefs(user_id, contest_lead_min int[], channels jsonb)  -- push|email|telegram
notifications     (id, user_id, type, payload jsonb, channel, status, created_at)
```

## Indexing & performance notes

- Hot query — the heatmap — is a single indexed scan on `activity(user_id, date)`; pre-aggregate
  nightly into a materialized view once volume grows.
- `submissions` partitioned by `user_id` hash when multi-tenant scale arrives (partition key
  chosen now so it's painless later).
- Vector index (`ivfflat`/`hnsw`) on `embeddings.embedding` for sub-100ms mentor recall.
