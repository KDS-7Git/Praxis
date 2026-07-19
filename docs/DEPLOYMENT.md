# Deployment — one codebase, many topologies

The whole point: **test everything on your PC now, deploy anywhere later, no code changes.**
A single environment variable, `DEPLOYMENT_PROFILE`, selects which components run where. Under
the hood it just picks a Docker Compose profile + a service-routing table.

## The profiles

| Profile | Web | API | Workers | DB/Redis | AI | Labs | For |
|---------|-----|-----|---------|----------|----|----|-----|
| `all-in-one` | PC | PC | PC | PC | cloud/local | PC | **Default. Dev + testing.** Everything on one machine. |
| `pc-only` | PC | PC | PC | PC | local on PC | PC | Powerful always-on desktop. |
| `pi-only` | Pi | Pi | Pi | Pi | **cloud only** | ⚠️ limited | Low-power always-on. No local LLM, labs run remote/cloud. |
| `hybrid` | Pi | Pi | **PC** (heavy) + Pi (light) | Pi | local on PC | **PC** | Pi is the always-on front door; PC (woken on demand) does AI + labs. |
| `cloud` | cloud | cloud | cloud | managed | cloud | cloud | When you outgrow home hardware. |

## How the switch works

- Compose profiles gate which containers start (`--profile hybrid`).
- A small **service registry** (env-driven) tells each component where its dependencies live:
  ```
  AI_ENDPOINT=http://pc.local:11434     # hybrid: PC on the LAN
  LAB_ORCHESTRATOR_URL=http://pc.local:9000
  DATABASE_URL=postgres://…@pi.local:5432/praxis
  ```
- Because the API is stateless and workers are already separate processes, moving "workers" from
  Pi to PC is a compose-file placement change, not a code change.

## Hybrid topology (Pi + PC) — the recommended end state

```
        Internet / LAN
             │
     ┌───────▼────────┐        Wake-on-LAN when heavy job queued
     │  Raspberry Pi  │───────────────────────────────┐
     │  (always on)   │                                ▼
     │  · web + API   │                       ┌─────────────────┐
     │  · Postgres    │◀── job results ───────│   Home PC        │
     │  · Redis queue │─── heavy jobs ───────▶│  · AI worker     │
     │  · light sync  │                       │  · local LLM     │
     │  · notifications│                      │  · lab containers│
     └────────────────┘                       └─────────────────┘
```

- **Pi** handles the 24/7 duties that are cheap: serving the app, running scheduled syncs,
  contest crawling, sending notifications, holding the database.
- **PC** is registered as a worker for the `heavy` queue (AI inference, content generation, lab
  spin-up). Idle by default; woken via Wake-on-LAN when a heavy job lands, with a graceful
  fallback to the cloud AI provider if the PC is unreachable.

## Reverse proxy & access

- `infra/deploy/caddy` (or Traefik) terminates TLS and routes `/` → web, `/api` → API,
  `/ws` → WebSocket. Same config regardless of profile; only upstream hosts change.
- Remote access without opening ports: **Tailscale/WireGuard** overlay so your phone hits the Pi
  securely from anywhere. Documented in the deploy runbook.

## Bringing it up

```bash
# Dev / testing — everything local
DEPLOYMENT_PROFILE=all-in-one docker compose --profile all-in-one up -d

# Later, on the Pi
DEPLOYMENT_PROFILE=hybrid docker compose --profile pi up -d
# …and on the PC
DEPLOYMENT_PROFILE=hybrid docker compose --profile pc-worker up -d
```

Health checks, backups (nightly `pg_dump` to the PC/NAS), and update procedure live in
`infra/deploy/RUNBOOK.md` (added in Phase 1).
