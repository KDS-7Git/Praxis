# Praxis

### Your coding and learning command centre

A self-hosted dashboard for competitive programming, hands-on computer science,
AI-guided practice, and cybersecurity labs.

[Get started](#get-started) · [Configuration](docs/ENV_REFERENCE.md) · [Deployment](docs/DEPLOYMENT.md) · [Mobile](apps/mobile/README.md)

## What you can do

- **Track your progress** across Codeforces, LeetCode, AtCoder, GitHub, and GeeksforGeeks, with a shared heatmap, ratings, streaks, and topic mastery.
- **Stay contest-ready** with an upcoming contest calendar, reminders, and performance analysis.
- **Learn by doing** through CS and programming tracks, quizzes, timed practice, and a sandboxed Code Lab, including SQL exercises.
- **Practice with an AI mentor** using personalized hints, spaced revision, skill roadmaps, and generated learning material. Choose local Ollama models or a cloud provider.
- **Explore cybersecurity** through Docker-backed labs and CTF challenges.

**Stack:** TypeScript + Fastify · PostgreSQL / MySQL · JavaScript + CSS · React Native + Expo · Docker

## Get started

Use Node.js 18+, npm, and Docker with Compose. Run these commands to download
Praxis and start its PostgreSQL database:

```bash
git clone https://github.com/KDS-7Git/Ultimate_Dashboard.git
cd Ultimate_Dashboard
docker compose --profile all-in-one up -d db
cp .env.example apps/api/.env
```

Edit `apps/api/.env`: set `DEMO_PLATFORMS` to your handles and check
`DATABASE_URL`. If you do not have Ollama running, set `AI_PROVIDER=heuristic`
and `AI_EMBED_ENABLED=false`; AI generation requires a configured model.
For access only from this computer, set `HOST=127.0.0.1`.

```bash
cd apps/api
npm install
npm start
```

Open **[localhost:4000](http://localhost:4000)**. The API serves the dashboard
and applies database migrations automatically.

Docker also powers the Code Lab and Cyber Range. Lesson diagrams use an optional
LaTeX toolchain; see [setup details](docs/GENERATION.md).

## Explore further

| Guide | Covers |
| --- | --- |
| [Configuration](docs/ENV_REFERENCE.md) | Environment variables and defaults |
| [Deployment](docs/DEPLOYMENT.md) | Docker, remote databases, and separate AI hosts |
| [AI and Code Lab](docs/GENERATION.md) | Model setup, content generation, and code execution |
| [Mobile app](apps/mobile/README.md) | Connect the Expo client to your instance |
