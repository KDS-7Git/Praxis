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
| `notify` | Fan-out to push / email / Telegram | Redis pub/sub |

**Rule:** modules never import each other's internals — only their public service interface
(`packages/core`). This is what makes later extraction to microservices mechanical.

## Why these technologies

| Concern | Choice | Reason |
|---------|--------|--------|
| API | **NestJS (Node/TypeScript)** | Strong module system that *enforces* the boundaries above; one language across API, web, and mobile clients. |
| DB | **PostgreSQL + pgvector** | Relational integrity for submissions/ratings **and** vector search for AI recall — no second datastore. |
| Cache/queue | **Redis + BullMQ** | Battle-tested job queue for sync/AI/generation; also pub/sub for live updates. |
| Web | **Next.js (React)** | SSR for fast dashboards, great DX, shares TS types with API. |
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

## Data flow examples

**Submission sync:** scheduler enqueues `sync:codeforces:{userId}` → worker calls the
integration adapter → normalizes to the canonical `submissions` shape → upserts → emits
`tracker.updated` → `notify` + WebSocket push refresh the heatmap live.

**Stuck-on-a-problem hint:** web sends the problem + the user's current attempt → `mentor`
builds a prompt from the user's *personalization profile* (recent mistakes, preferred hint depth)
→ AI Gateway routes to the active provider → returns a **hint at the right altitude**, never the
full solution unless explicitly unlocked.

See [`DEPLOYMENT.md`](DEPLOYMENT.md) for how these components map onto machines.
