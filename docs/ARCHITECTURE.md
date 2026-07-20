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
| `learn` | Tracks, lessons, practice tests, mastery model | content, ai |
| `mentor` | Personalization profile, hints, revision scheduling | ai, tracker |
| `cyber` | Cyber tracks + lab lifecycle | labs orchestrator, ai |
| `notify` | Fan-out to push / email / Telegram, device registry | scheduler, DB |
| `figures` | LaTeX/TikZ → SVG rendering + content-addressed cache | filesystem, TeX toolchain |
| `code` | Sandboxed multi-language runner + judged exercises | Docker daemon |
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
much of it you have done (`GET /api/decay`). Staleness is flat for a three-week grace period (a week
off is rest, not decay) and then ramps linearly — linear, not exponential, because the number is
shown to the user as a reason. Untagged history is bucketed and reported separately instead of being
dropped, so a topic can never read "untouched" merely because the platform supplied no tags.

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
→ AI Gateway routes to the active provider → returns a **hint at the right altitude**, never the
full solution unless explicitly unlocked.

See [`DEPLOYMENT.md`](DEPLOYMENT.md) for how these components map onto machines.
