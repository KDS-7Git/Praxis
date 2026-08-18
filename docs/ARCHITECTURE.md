# Architecture

Praxis is a modular monolith at its core (one deployable API) with clearly separated modules,
plus a pool of asynchronous workers. This is deliberate: a modular monolith is the fastest way
to build for one user, and because the module boundaries are enforced now, any hot module can be
peeled off into its own service later without touching callers.

## High-level view

```
                         ┌───────────────────────────────────────────┐
   Web (Next.js) ─┐      │                  API                       │
   Mobile (RN)  ──┼─────▶│  Auth · Tracker · Contests · Learn · AI    │
                  │      │  gateway  (REST + WebSocket)               │
                  │      └───────┬───────────────┬───────────────────┘
                  │              │               │
                  │        ┌─────▼─────┐   ┌──────▼───────┐
                  │        │ Postgres  │   │  Redis        │  queue + cache + pub/sub
                  │        │ (+pgvector)│  └──────┬───────┘
                  │        └───────────┘          │
                  │                          ┌────▼──────────────────────────┐
                  │                          │ Workers (BullMQ)              │
                  │                          │  · platform sync              │
                  │                          │  · contest crawl              │
                  │                          │  · AI jobs (embeddings, hints)│
                  │                          │  · content/test generation    │
                  │                          └────┬───────────────┬─────────┘
                  │                               │               │
                  │                      ┌────────▼───┐    ┌───────▼─────────┐
                  └─────── notifications │ AI Gateway │    │ Lab Orchestrator│
                       (push/email/TG)   │ cloud|local│    │ Docker/Firecracker│
                                         └────────────┘    └─────────────────┘
```

## Modules (enforced boundaries inside the API)

| Module | Responsibility | Talks to |
|--------|----------------|----------|
| `auth` | Local accounts, sessions/JWT, per-user encryption keys | Postgres |
| `tracker` | Submissions, ratings, solved sets, heatmap aggregation | integrations, Postgres |
| `contests` | Unified contest calendar, reminders | integrations, scheduler |
| `learn` | Tracks, lessons, practice tests, skill roadmaps, mastery model | content, ai |
| `mentor` | Personalization profile, hints, revision scheduling | ai, tracker |
| `chat` | General-purpose conversation threads + saved transcripts | ai, DB |
| `cyber` | Cyber tracks + lab lifecycle | labs orchestrator, ai |
| `notify` | Fan-out to push / email / Telegram, device registry | scheduler, DB |
| `figures` | LaTeX/TikZ → SVG rendering + content-addressed cache | filesystem, TeX toolchain |
| `code` | Sandboxed multi-language runner + judged exercises (stdin→stdout and SQL) | Docker daemon |
| `practice` | Practice banks, resources | DB |

**Rule:** modules never import each other's internals — only their public service interface
(`packages/core`). This is what makes later extraction to microservices mechanical.

> **What ships today vs. the target above.** The diagram is the destination. The current build is a
> single Fastify process (`apps/api`, `tsx src/server.ts`) that serves the REST API *and* the static
> SPA in `apps/web`; there is no Redis, no BullMQ, and no Next.js. Background work runs on an
> in-process `node-cron` scheduler, and the generation queue is the `gen_jobs` table drained by a
> single-flight worker. The module boundaries below are real and are what make the queue/worker swap
> mechanical; the infrastructure is not in place yet.

### The rendering, notification and analysis modules

Three modules were added in the presentation/correctness cycle:

**`figures`** (`apps/api/src/figures/`) renders LaTeX and TikZ to SVG *on the server*, so lessons can
carry real diagrams and typeset maths without shipping a client-side TeX engine. `POST /api/figures`
takes `{ kind, source }` where `kind` is `tikz` or `math`, and returns a URL; the SVG itself is
served by `GET /api/figures/<sha256>.svg`. `GET /api/figures/status` reports toolchain availability.

The design has three load-bearing properties:

1. **Content-addressed.** The cache key is `sha256(kind + "\0" + source)` and the artifact lands in
   `FIGURES_DIR` (default `data/figures/`). A hit costs one `stat()` and never forks LaTeX;
   identical source always yields identical bytes (`SOURCE_DATE_EPOCH=0`). Concurrent requests for
   the same hash collapse onto one compile.
2. **Sandboxed.** LaTeX is a Turing-complete language with filesystem access, so it is treated as
   hostile input: a source denylist rejects shell-escape and file-IO primitives before compiling;
   the engine runs with `-no-shell-escape` and `openin_any`/`openout_any=p`, with `HOME`,
   `TEXMFOUTPUT` and `TEXMFVAR` redirected into a throwaway directory so no user `texmf` can
   re-enable shell escape; compiles are killed by process *group* on timeout; and concurrency plus
   queue depth are bounded so a heavy lesson cannot exhaust the box.
3. **Optional.** A server with no TeX installed is a supported configuration, not a broken one. The
   toolchain is probed once at boot, `GET /api/health` reports `figures.available`, render requests
   answer `503 { unavailable: true }`, and the client degrades to showing the source.

It prefers `latex` → `dvisvgm` and falls back to `pdflatex` → `pdftocairo`. Setting
`FIGURES_PREWARM=true` renders every figure in `content/tracks/` at boot, off the critical path.

**Figure *forms*** (`apps/api/src/figures/forms/`) is the part that decides what a generated picture
looks like, and it exists because the previous answer — hand a local 7B model a page of TikZ rules —
did not merely produce weak figures, it produced *the same figure every time*. Measured: 8 of 8 fresh
generations copied one rounded-box-and-arrow template regardless of the request ("a latency
distribution with p50/p95/p99 marked" came back as four boxes joined by arrows labelled
"distribution", "long tail", "right"), and 390 of the 787 figures already in `content/tracks/` fail
the project's own readability lint.

The split is at the seam where each side is competent:

- the **model** picks a form from a registry of 18 and returns small JSON for it — semantics;
- the **code** owns every coordinate — geometry.

Each form (`flow`, `sequence`, `timeline`, `quadrant`, `budget`, `curve`, `packet`, …) is one file
exporting `{ id, when, notFor, shape, example, parse, emit }`. `parse` clamps what it can and throws
a `SpecError` written *for the model* when it cannot; `emit` measures its text, computes a layout and
returns a self-contained `tikzpicture`. An emitter cannot overlap itself, so the readability lint is
no longer load-bearing — it survives only for the `custom` freehand escape hatch and for auditing the
figures that shipped before any of this existed.

Three CLIs sit on top (all under `apps/api`): `npm run figures:gallery` draws every form's worked
example and renders it to SVG *and* PNG — looking at the PNG is the only check that catches a figure
which compiles perfectly and is still unreadable; `npm run figures:audit` grades the stored corpus on
three independent axes (does it compile, does it survive the lint, does its shape match what its
caption promises); and `npm run figures:redraw` re-derives the failures through the form pipeline,
journalled so a multi-hour local-model run resumes after an interrupt, and replacing a stored figure
only if the new one compiles.

**`notify`** (`apps/api/src/notify/`) grew from a fan-out helper into a configurable subsystem,
because the channels existed but nothing in the product could actually configure them. It now owns
per-user settings (`GET`/`PUT /api/notify/settings`, stored under `users.settings.notify`), Telegram
chat-id discovery (`POST /api/notify/telegram/discover`), per-channel test sends
(`POST /api/notify/test`, which reports each channel's result separately rather than one aggregate
boolean), and a device registry (`POST`/`GET /api/notify/devices`,
`DELETE /api/notify/devices/:id`). `push.ts` speaks **FCM HTTP v1** directly — it mints and caches
its own service-account JWT rather than depending on `firebase-admin` — and falls back to Expo's
push service, which needs no credentials. `console` remains the always-available channel, so a send
is never silently lost.

**`contests/analysis.ts`** answers "how did that contest actually go?" (`GET /api/contests/analysis`,
`GET /api/contests/analysis/:platform/:contestId`). The hard part is that no platform stamps a
contest id on a submission. Where the problem id embeds the contest — Codeforces prefixes, AtCoder
before-underscore — the match is exact; everywhere else it falls back to a time window and then
subtracts problems whose first-ever submission predates the round. Which strategy was used is
reported to the client as `matchMethod`, and the window's origin as `window.startSource`, because a
correlation this heuristic should not present itself as ground truth.

**`ai/decay.ts`** is the one scorer that knows *when* a topic was last touched, rather than only how
much of it you have done. Staleness is flat for a three-week grace period (a week off
is rest, not decay) and then ramps linearly — linear, not exponential, because the number is
shown to the user as a reason. Untagged history is bucketed and reported separately instead of being
dropped, so a topic can never read "untouched" merely because the platform supplied no tags.

The same signal is served in two shapes, which is intentional rather than duplication:
`GET /api/decay` returns the flat `{ topics }` the daily plan consumes, and `GET /api/coverage/decay`
returns the full report (`decaying`, `steady`, `summary`, `counts`, `methodology`) because decay is
also a coverage dimension. Every join in the module is a `LEFT` join — an inner join silently
dropped every submission whose problem is untagged, roughly 73% of history, and the resulting
scores looked entirely plausible.

### The skill-roadmap engine

**`learn/skillmap.ts`** gives every learning domain the month→week→day treatment, not just DSA.
The two roadmaps are deliberately driven by different signals: the DSA roadmap (`ai/roadmap.ts`)
is coverage-driven — what your solved problems say you know — while a skill roadmap is
curriculum-driven: a domain's tracks in order are the stages, its lessons are the steps, and
quizzes, practice banks, judged exercises and (for cyber) labs are the practical layer attached to
each stage.

Three routes serve it. `GET /api/skillmap` is the hub — every domain's lessons done/total,
per-track progress, next lessons and grand totals. `GET /api/skillmap/:domain` is one domain in
full: per-lesson stage detail, the "position" (the first incomplete lesson walking stages in
order), this week's slice (the next pace×7 lessons), monthly finish-by milestones per remaining
track, a 28-day activity strip, and the practical layer. `POST /api/skillmap/:domain/focus`
`{ focused, pace }` puts a domain on the daily plan (pace 1–10 lessons/day, default 2); an unknown
domain is a 404, because a focus row for a typo would sit in the daily plan forever claiming a
curriculum with zero lessons.

Everything above is **computed on request, never persisted**. The curriculum is stable and lesson
completion is monotonic, so a projection recomputed live can never drift from the truth the way a
stored copy could. The one persisted thing is the focus choice itself — a decision, not a fact —
one `plans` row per user (`kind='skillfocus'`, see [`DATA_MODEL.md`](DATA_MODEL.md)). Focused
domains feed `GET /api/plan`'s additive `skills` field: today is the lessons completed today (they
stay visible as done — an item must never vanish the moment it is finished) topped up with the
next incomplete lessons to pace per focused domain, capped at 12; a past date is the lessons
actually completed that day — observed history, never a reconstruction. `done` is server-observed
from `lesson_progress`, so skill items have no tick keys.

### The code runner

**`code/`** executes untrusted submissions in a throwaway container — `--network none`, all
capabilities dropped, `no-new-privileges`, memory/CPU/pids/file-size quotas, an in-container
`timeout` — and judges them against hidden test cases with trimmed output comparison, revealing
per-test pass/fail but never the expected outputs. The image tag is versioned
(**`praxis-runner:v2`**) and the version bump *is* the upgrade mechanism: `ensureRunnerImage()`
builds only when the tag is absent, so bumping it makes every install rebuild on next run — how a
new toolchain reaches machines that already have the old image, with no separate migration step.
v2 added `sqlite` for SQL judging.

SQL is the one language whose "stdin" is not standard input: the submission is judged as
`cat input.txt main.sql | sqlite3 --batch --bail :memory:`, so each test's input — a full seed
script of `CREATE TABLE`s and `INSERT`s — runs in the *same* in-memory SQLite session before the
submitted query, and `--bail` turns a SQL error into a non-zero exit so a broken query judges as
failed rather than silently printing nothing. Because that input is not language-portable, SQL
exercises lock to SQL and stdin→stdout exercises exclude SQL, enforced on the server as a 400 as
well as in the client. Expected outputs are never hand-written: at boot the seeder derives each
test's `expected` by running the exercise's reference solution through this same sandbox, so a
seeded exercise is correct by construction.

## Why these technologies

| Concern | Choice | Reason |
|---------|--------|--------|
| API | **Fastify (Node/TypeScript)** *(target: NestJS)* | One language across API, web, and mobile clients. Fastify keeps the current build a single dependency-light process; the module layout above is maintained by convention rather than by a framework. |
| DB | **PostgreSQL or MySQL** | Relational integrity for submissions/ratings. The `DATABASE_URL` scheme picks the driver and the migration set. Embeddings are stored as JSON and compared in-process, so AI recall needs no `pgvector` and no second datastore. |
| Cache/queue | **`node-cron` + a DB job table** *(target: Redis + BullMQ)* | One process, no extra infrastructure to run at home. Job *bodies* are already separated from their trigger, so moving them onto a real queue is a transport swap. |
| Web | **Vanilla-JS SPA** *(target: Next.js/React)* | `apps/web` is a hand-written SPA served statically by the API — zero build step, which is why the dashboard has no toolchain to break. SSR and shared TS types are the upgrade, not the status quo. |
| Mobile | **React Native (Expo)** | Reuses the API client and design tokens; one team ships both. |
| Containers | **Docker Compose** (profiles) | The deployment switch; upgrade path to Firecracker microVMs for untrusted labs. |
| AI | **Provider abstraction** | Cloud (Claude) default; local (Ollama) swap. See AI doc. |

> These are recommendations, not dogma. If you already prefer Python/FastAPI for the API, the
> module map and data model port directly — only the framework glue changes.

## Scaling path (build-for-one → ship-for-many)

Everything below is already true in the single-user build, so scaling is turning knobs, not rewriting:

1. **Row-level tenancy from day one.** Every domain table carries `user_id`. Single-user just
   means one row in `users`. Multi-user is "let people sign up" + row-level security policies.
2. **Stateless API.** Sessions live in Redis/JWT, not memory, so you can run N API replicas
   behind the reverse proxy the moment you outgrow one.
3. **Workers already separate from the API process.** Heavy sync/AI/lab load scales by adding
   worker replicas (or moving them to the PC in a hybrid Pi deployment) independently.
4. **Module → service extraction.** When (say) the lab orchestrator needs its own beefy host,
   it already only speaks through a service interface; give it an HTTP transport and move it.

## Configuration is a boundary, not a bag of globals

All environment parsing lives in `apps/api/src/config.ts`; no other module reads `process.env`
directly for its own settings. Two consequences worth knowing:

**The text collation is asked for, not assumed.** On MySQL, `D.asText()` pins a charset and
collation that `probeTextCollation()` (`db.ts`) reads off the live server at boot, because the bare
`cast(x as char)` it used to emit raised `ER_CANT_AGGREGATE_2COLLATIONS` and killed the embedding
backfill. The value is not hardcoded: no migration declares one, and a literal `utf8mb4_0900_ai_ci`
does not exist on MySQL 5.7 or MariaDB, where it would make every `asText()` call fail with
`ER_UNKNOWN_COLLATION`. The probe never throws — it returns the reason it failed, and `server.ts`
logs an unresolved probe as a **warning**, since falling back to the bare cast is a degradation
rather than a neutral default. `ai/decay.ts` deliberately goes the other way with `exactText()`
(`cast(… as binary)`): the pinned collation is case-insensitive, so it would match `'Math'` and
`'math'` to two mapping rows and double every count.

**The database is never guessed.** `DATABASE_URL` is required and has no fallback. If it is unset,
`resolveDb()` throws at import time and the process dies before serving anything — a wrong guess
starts *cleanly* against the wrong data, which is far worse than refusing to start. The URL scheme
selects the driver; `DB_PROVIDER`, if set, is only cross-checked against it and a contradiction is a
startup error rather than a silent winner. `DB_SETUP` (`docker` | `local`) tunes the wording of the
diagnostic.

**The configuration reference is generated, not maintained.** `scripts/gen-env-docs.mjs` derives
[`ENV_REFERENCE.md`](ENV_REFERENCE.md) (and a LaTeX/PDF) from `.env.example` plus `config.ts`, and
cross-checks in *both* directions — a variable the code reads but `.env.example` does not document
fails, and so does a documented variable no code reads any more. A pre-commit hook
(`bash scripts/install-hooks.sh`) runs it whenever `config.ts` or `.env.example` is staged and blocks
the commit on a mismatch, which is what stops the reference drifting.

Settings that a user changes from the UI are *not* environment variables — they live in the
`app_settings` table (see [`DATA_MODEL.md`](DATA_MODEL.md)). `suggestMode` / `suggestWeights` are the
notable pair: by default problem suggestions are drawn from every connected platform with equal
probability, and `weighted` mode lets a user bias that per platform (weight `0` excludes one
outright).

## Data flow examples

**Submission sync:** scheduler enqueues `sync:codeforces:{userId}` → worker calls the
integration adapter → normalizes to the canonical `submissions` shape → upserts → emits
`tracker.updated` → `notify` + WebSocket push refresh the heatmap live.

**Stuck-on-a-problem hint:** web sends the problem + the user's current attempt → `mentor`
builds a prompt from the user's *personalization profile* (recent mistakes, preferred hint depth)
→ `ai/provider.ts` resolves the active provider per call (settings → env → gating) → returns a
**hint at the right altitude**, never the full solution unless explicitly unlocked.

**A chat turn that fails:** web posts the message → `chat` commits the *user* row first →
calls the resolved provider directly (never `chatWithFallback`, because output here is persisted)
→ on failure it writes **nothing** and answers `200` with a typed `status` and a human-readable
reason → the client renders the saved question with the reason beside it and a Retry that
re-answers the stored row rather than re-asking. This asymmetry — commit the question, withhold
the answer — is what keeps a failed turn from ever reading as a reply.

**A response that arrives after you have navigated away:** every view in `apps/web/app.js` has the
same shape — paint a placeholder, `await api()`, write the real content — so a hash change while
those fetches are in flight let the *old* view's late write land in the container the *new* view
already owned. `api()` is the one place every view's data passes through, so the check lives there:
a monotonic `_nav` counter is sampled per call, and a response belonging to a navigation the user
has left never returns to its caller. It **throws** a `NAV_STALE` sentinel rather than returning an
error value, because unwinding is the only thing that stops *both* writes — many views paint an
`{error}` box straight from `api()`'s return, and a stale error box on top of the new page is the
same bug wearing a different hat. `keepAcrossNav: true` opts out the calls whose whole point is to
outlive their view, such as the generation-job poller that still reports "Lab published" after you
have left AI Studio.

**An error that renders as success:** the recurring client-side defect class, and the reason the
rule below is stated as a rule. `api()` faithfully returns `{error}`; a handler that does not check
it goes on to build its success UI from the failed response, so the user sees not an error but a
*wrong answer stated confidently* — a 0% scorecard for a paper that was never graded, "Solution
revealed" over a blank panel. Worse, several such paths also **committed** the bad state (cleared
the session, advanced the hint level, appended a placeholder turn that was then graded), so a retry
could not recover. Every handler therefore branches on the error *first* and leaves surrounding
state untouched, so retrying replays the same step rather than skipping it.

See [`DEPLOYMENT.md`](DEPLOYMENT.md) for how these components map onto machines.
