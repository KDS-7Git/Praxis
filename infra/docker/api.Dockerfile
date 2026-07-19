# Praxis API + dashboard. Build context = repo root:
#   docker build -f infra/docker/api.Dockerfile -t praxis-api .
# The API serves the static web app, so this one image covers API + web for all-in-one.
# NOTE: the Cyber Range needs a Docker CLI + the host socket mounted (see docker-compose.yml);
# docker-cli is installed below so the orchestrator can spawn sibling lab containers.
FROM node:18-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends docker.io curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app/apps/api
COPY apps/api/package.json apps/api/package-lock.json* ./
RUN npm install --omit=dev --no-fund --no-audit || npm install --no-fund --no-audit

# App source + the content/labs the API seeds from (paths are relative to repo root).
COPY apps/api ./
COPY apps/web /app/apps/web
COPY content /app/content
COPY labs /app/labs

ENV HOST=0.0.0.0 PORT=4000
EXPOSE 4000
CMD ["npm", "start"]
