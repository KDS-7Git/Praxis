# Deployment — one codebase, a few real topologies

**Read this first.** Parts of this document used to describe a design that was never built. It
has been rewritten against the code. Where something is aspirational it is now labelled
**(not implemented)** rather than shown as a working command.

## What can actually move off a box

Only two things are relocatable today, and both are plain env vars:

| Component | How it moves | Var |
|---|---|---|
| **Database** | point the API at any reachable Postgres/MySQL | `DATABASE_URL` |
| **AI inference** | point the API at an Ollama / OpenAI-compatible host | `AI_ENDPOINT`, `AI_EMBED_ENDPOINT` |

Everything else runs in the single API process. The Code Lab judge and the Cyber Range always
use the Docker socket of whatever machine runs the API. `LAB_ORCHESTRATOR_URL` exists in
`config.ts` but **nothing reads it** — labs cannot be offloaded.

> `DEPLOYMENT_PROFILE` is a **label, not a switch.** It is read once (`config.ts`), reported in
> the boot log and `GET /api/health`, and no code branches on it. Any string is accepted.

## The profiles

`DEPLOYMENT_PROFILE` is documentation for humans; the Compose `--profile` names are what
actually gate containers. **They are not the same list.**

| `DEPLOYMENT_PROFILE` value | Compose profile | Starts |
|---|---|---|
| `all-in-one` (default) | `--profile all-in-one` | `db` + `api` |
| `pc-only` | `--profile pc-only` | `db` + `api` |
| `pi-only` | `--profile pi` &nbsp;← **note the spelling** | `db` + `api` |
| `cloud` | `--profile cloud` | `db` + `api` |
| `hybrid` | *(no such Compose profile)* | — |

All four Compose profiles are attached to **both** services, so they currently start exactly the
same two containers. There is no worker service and no `pc-worker` profile: `docker compose
--profile pc-worker up -d` matches nothing and starts nothing.

## Bringing it up

```bash
# Everything on one machine (dev + default)
docker compose --profile all-in-one up -d
# open http://localhost:4000

# Just the database, API from source (what most local work uses)
docker compose --profile all-in-one up -d db
cd apps/api && npm install && npm start      # tsx; migrations auto-run on boot
```

Migrations run automatically and idempotently at startup. Postgres and MySQL are both supported
via the dialect layer; Compose only ships Postgres 16.

> **Compose caveat for split setups.** `docker-compose.yml` hardcodes
> `DATABASE_URL=postgres://praxis:praxis@db:5432/praxis` and does **not** pass `AI_ENDPOINT`
> through to the `api` service. Pointing a *containerised* API at a remote DB or a remote Ollama
> requires editing that file. Running the API directly with `npm start` reads `apps/api/.env`
> normally and needs no edit.

## Pi + laptop-GPU topology (the practical split)

```
        LAN
         │
 ┌───────▼────────┐                    ┌──────────────────────┐
 │  Raspberry Pi  │   AI_ENDPOINT      │  Laptop / desktop     │
 │  (always on)   │───────────────────▶│  · Ollama (GPU)       │
 │  · web + API   │◀── completions ────│    :11434 on the LAN  │
 │  · Postgres    │                    └──────────────────────┘
 │  · scheduler   │
 │  · labs/judge  │   ← these stay on the Pi; they follow the API
 └────────────────┘
```

- **Pi** serves the app, holds the database, runs the cron scheduler, and — if you want them —
  runs the Code Lab judge and Cyber Range containers.
- **Laptop** contributes Ollama only. Ollama binds `127.0.0.1` by default; set
  `OLLAMA_HOST=0.0.0.0:11434` for the Pi to reach it.
- **When the laptop is asleep**, AI calls fail over to the `heuristic` provider (canned text) and
  the rest of the app keeps working. Note it does **not** fall back to a cloud provider.

`AI_ENDPOINT` can also be set at runtime in **Settings → AI**, which persists an override that
beats the environment with no restart — handy when the laptop's DHCP address moves.

Full hardware requirements, a Pi-sized `.env`, and the per-subsystem cost table live in the
handbook: `docs/report/praxis-handbook.tex` § *Deployment → Raspberry Pi*.

## Pi tuning switches

| Var | Effect |
|---|---|
| `SCHEDULER_ENABLED=false` | Disables all seven cron jobs at once. The blunt instrument. |
| `BACKFILL_ENABLED=false` | Skips the deep full-history pull (the 15-min job). |
| `SYNC_EVERY_MIN=120` | Default 30 is aggressive for a Pi. |
| `AI_EMBED_ENABLED=false` | Stops the embeddings loop. Must be the literal string `false` — it is compared with `===`, so `0` reads as true. |
| `FIGURES_CONCURRENCY=1` | One LaTeX process at a time. |
| `FIGURES_PREWARM=false` | Never prewarm on a Pi — it compiles the whole corpus serially at boot. |

Note `CONTEST_SYNC_EVERY_MIN` is parsed but never read; the contest job is hardcoded hourly.

## Not implemented

These appear in older drafts of this document and in `docs/ARCHITECTURE.md`'s target diagram.
None of them exist in the code today:

- **Redis / BullMQ queues and a separate worker process.** Background work is an in-process
  `node-cron` scheduler; the generation queue is the `gen_jobs` table drained by a single-flight
  worker.
- **A `pc-worker` service or any heavy-job offload.** See the table at the top.
- **Wake-on-LAN.** Zero references in the codebase.
- **Cloud fallback when the local AI host is unreachable.** It degrades to `heuristic`.
- **`pgvector`.** Embeddings are stored as JSON and cosine similarity is computed in JS on both
  dialects.
- **A shipped reverse-proxy config** (`infra/deploy/caddy`) and **`infra/deploy/RUNBOOK.md`**.
  `infra/` contains only `docker/api.Dockerfile`, `docker/runner/Dockerfile`, and
  `deploy/rls.sql`.

For TLS and remote access, terminate with Caddy/Traefik/nginx in front of `:4000`, or use a
Tailscale/WireGuard overlay so a phone can reach the Pi without opening ports. Both are standard
setups; neither is shipped in this repo.
