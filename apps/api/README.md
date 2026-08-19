# Praxis API

The TypeScript and Fastify backend serves the REST API and the web dashboard.
It handles account sync, contests, learning content, AI mentoring, code execution,
and cybersecurity labs, with PostgreSQL or MySQL storage.

## Run

Start a database using the [main setup guide](../../README.md#get-started), then
run from this directory:

```bash
cp ../../.env.example .env
# Edit .env for your database, platform handles, and AI provider.
npm install
npm start
```

The dashboard is at [localhost:4000](http://localhost:4000).
`GET /api/health` reports database and figure-rendering status.
Migrations and content seeding run at startup.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Restart automatically on source changes |
| `npm run sync` | Sync connected platform accounts once |
| `npm run typecheck` | Check TypeScript types |
| `npm run test:unit` | Run unit tests |

See [configuration](../../docs/ENV_REFERENCE.md),
[platform integrations](../../docs/INTEGRATIONS.md), and
[AI and Code Lab setup](../../docs/GENERATION.md) for details.
