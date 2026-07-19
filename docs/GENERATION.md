# AI Generation, Code Runner & Local Models

How Praxis generates its own content and runs code — all locally, using your Ollama models.

## Local models (Ollama)

Praxis defaults to your local Qwen models. Pull them once:

```bash
ollama pull qwen2.5-coder:7b     # chat, hints, generation
ollama pull nomic-embed-text     # 768-dim embeddings for semantic search
```

Config (in `apps/api/.env`):

```
AI_PROVIDER=ollama
AI_MODEL=qwen2.5-coder:7b
AI_GEN_MODEL=qwen2.5-coder:7b
AI_ENDPOINT=http://localhost:11434
AI_EMBED_MODEL=nomic-embed-text
```

Switch to cloud any time: `AI_PROVIDER=anthropic` + `ANTHROPIC_API_KEY`. Any error falls back to
the offline heuristic provider so the mentor never hard-fails. To disable AI entirely,
`AI_PROVIDER=heuristic` (generation is then unavailable; everything else works).

## The generation engine

`POST /api/generate` queues a job; a single-flight worker processes it (Ollama is serialized).
Poll `GET /api/generate/jobs/:id`. Six kinds, each with a validation gate:

| Kind | Body | Validation |
|------|------|-----------|
| `content` | `{domain, topic, difficulty}` | Two-step (JSON title + plain-markdown body). |
| `quiz` | `{domain, topic, difficulty, count}` | Options + in-range answer index. |
| `practice` | `{domain, topic, difficulty, count}` | Schema + dedup. |
| `resources` | `{domain, topic, difficulty}` | Schema (links flagged "verify"). |
| `code_exercise` | `{language, topic, difficulty}` | **Reference solution is run in the sandbox; expected outputs are derived from it.** |
| `lab` | `{category, topic, difficulty}` | **Built → run isolated → auto-exploited → flag confirmed** before publishing (else rejected). |

**Why the split design:** local 7B models emit valid JSON for small objects but frequently corrupt
large strings embedded in JSON (a full markdown lesson, a multi-line program). So `content` and
`code_exercise` request a tiny JSON for metadata and the large artifact as **plain text**. This is
the single biggest reliability lever for local-model generation.

Generated items are marked `source='generated'`, embedded for search, and (for labs) written to
`labs/templates/` so they persist and can be launched like any other lab.

## The code runner sandbox

`POST /api/code/run {language, code, stdin}` executes code in an ephemeral `praxis-runner`
container:

```
docker run --rm -i --network none --memory=256m --cpus=0.75 --pids-limit=128 \
  --cap-drop=ALL --security-opt no-new-privileges -v <tmp>:/code praxis-runner ...
```

Languages: `python, javascript, cpp, c, java, go, bash`. The image builds on first use from
`infra/docker/runner/Dockerfile`. Network isolation (`--network none`) is asserted by the test
suite. Exercises (`/api/code/exercises/:slug/submit`) are judged against hidden derived tests;
only pass/fail is returned to the client (expected outputs are never leaked).

## Semantic search

`GET /api/search?q=...&type=lesson|lab|resource|problem` embeds the query with `nomic-embed-text`
and returns nearest neighbours by cosine distance (pgvector `<=>`, HNSW index). The index is
warmed at boot and topped up by the scheduler.

## Authoring content by hand (no AI)

Drop JSON files into `content/` and restart — seeders are idempotent:
- `content/tracks/*.json` — lessons + quizzes (see any existing track for the schema)
- `content/code/*.json` — exercises `{slug,title,language,difficulty,prompt,starter,inputs,solution}`
  (expected outputs are derived by running `solution`)
- `content/practice/*.json` — `{domain,topic,difficulty,questions:[...]}`
- `content/resources/*.json` — `{domain,topic,level,items:[...]}`
- `labs/templates/<slug>/` — `manifest.json` + `Dockerfile` + `app.py`
