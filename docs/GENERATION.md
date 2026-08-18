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

### Domains and auto-classification

`domain` accepts any of the **14 learn domains**: `dsa, os, dbms, cn, oop, lang, cyber, core,
aptitude, tools, systemdesign, webdev, devops, aiml`. The newer domains are first-class generation
targets, not just browse categories — you can generate `content`, `quiz`, `practice` and
`resources` for `core`, `aptitude` and `tools` exactly as for the original seven.

`domain: "auto"` runs `detectDomain`: an offline keyword pass first, then a tiny LLM
classification call, then `dsa` as the last-resort fallback. The keyword tiers are **ordered so
specific subjects outrank the broad buckets** — `tools`, `aptitude` and `core` are tested before
`lang` and `dsa`, so "git branching" classifies as tools (not lang) and "cache pipelining" as
core (not dsa). The figure generator's subject picker (`FIG_DOMAINS` in the web client) offers
the same 14 domains.

**Why the split design:** local 7B models emit valid JSON for small objects but frequently corrupt
large strings embedded in JSON (a full markdown lesson, a multi-line program). So `content` and
`code_exercise` request a tiny JSON for metadata and the large artifact as **plain text**. This is
the single biggest reliability lever for local-model generation.

Generated items are marked `source='generated'`, embedded for search, and (for labs) written to
`labs/templates/` so they persist and can be launched like any other lab.

## The code runner sandbox

`POST /api/code/run {language, code, stdin}` executes code in an ephemeral `praxis-runner:v2`
container:

```
docker run --rm -i --network none --memory=256m --cpus=0.75 --pids-limit=128 \
  --cap-drop=ALL --security-opt no-new-privileges -v <tmp>:/code praxis-runner:v2 ...
```

Languages: `python, javascript, cpp, c, java, go, bash, sql`. SQL is judged differently from
the stdin→stdout languages: each test's "input" is a seed script (CREATE TABLE + INSERTs)
executed in the **same** in-memory SQLite session as the submission
(`cat input.txt main.sql | sqlite3 --batch --bail :memory:`), so a SQL error judges as a
failure rather than empty output. The image builds on first use from
`infra/docker/runner/Dockerfile`; the tag is **versioned**, so bumping it (v1 → v2 added
`sqlite`) makes every install rebuild the toolchain automatically on next run. Network
isolation (`--network none`) is asserted by the test suite. Exercises
(`/api/code/exercises/:slug/submit`) are judged against hidden derived tests; only pass/fail
is returned to the client (expected outputs are never leaked), and SQL exercises only accept
SQL submissions (and stdin exercises never do).

## Semantic search

`GET /api/search?q=...&type=lesson|lab|resource|problem` embeds the query with `nomic-embed-text`
and returns nearest neighbours by cosine similarity. MySQL 8 has no vector type, so embeddings are
stored as JSON arrays in `embeddings.embedding` and cosine is computed **in-process** — identical
behaviour on Postgres and MySQL, at the cost of a linear scan. The corpus is warmed at boot and
topped up by the scheduler.

## Authoring content by hand (no AI)

Drop JSON files into `content/` and restart — seeders are idempotent:
- `content/tracks/*.json` — lessons + quizzes (see any existing track for the schema)
- `content/code/*.json` — exercises `{slug,title,language,difficulty,prompt,starter,inputs,solution}`
  (expected outputs are derived by running `solution`)
- `content/practice/*.json` — `{domain,topic,difficulty,questions:[...]}`
- `content/resources/*.json` — `{domain,topic,level,items:[...]}`
- `labs/templates/<slug>/` — `manifest.json` + `Dockerfile` + `app.py`

## Authoring lesson bodies

A lesson `body` is markdown. Two fence conventions do more than syntax highlighting.

### Figures — ```tikz and ```math

A fenced block tagged `tikz` or `math` is compiled to SVG on the server and rendered as a figure.
Write a **fragment**, not a document — the preamble is supplied for you:

````
```tikz
\begin{tikzpicture}[>=Stealth]
  \draw[->,thick] (0,0) -- (4,0) node[below=2pt,font=\footnotesize] {input size $n$};
  \draw[thick,domain=0:4,samples=80,smooth] plot (\x,{0.62*ln(1+\x)});
\end{tikzpicture}
```
````

The `tikz` wrapper is `\documentclass{standalone}` + `\usepackage{tikz}` with these libraries
preloaded: `arrows.meta`, `positioning`, `calc`, `shapes.geometric`, `patterns`,
`decorations.pathreplacing`, `fit`, `backgrounds`, `matrix`, `chains`, `shapes.misc`,
`shapes.symbols`, `decorations.pathmorphing`, `decorations.markings`, `plotmarks`, `intersections`.
You can `\usetikzlibrary{...}` inside the fence for anything else, but **`\usepackage` will not
work** — the fence body lands after `\begin{document}`. (`pgfplots` is a package, so it is out; plot
with `\draw plot coordinates` instead.)

The `math` wrapper adds `amsmath` and `amssymb` and wraps your source in `\[ ... \]` automatically
*unless* it already opens an environment (`align`, `gather`, `cases`, `bmatrix`, … , starred
variants included) or a literal `\[`. Note that `amsmath` is **not** loaded in the `tikz` wrapper.

Things worth knowing before you write a lot of them:

- **Figures are lesson-body only.** They render in the lesson reader; a `tikz` fence in a chat
  reply, lab brief or guide will not resolve.
- **A server without LaTeX is a supported setup.** Rendering is probed at boot and reported by
  `GET /api/health` as `figures.available`; without it the reader sees an explanatory line instead
  of the diagram. Do not put information in a figure that the surrounding prose needs.
- **Figures are public.** The SVG route is deliberately unauthenticated and cached
  `immutable` for a year. Never put user-specific or private content in one.
- **The cache key is the exact source.** Any edit — including whitespace — is a new figure and a
  fresh compile. Old SVGs are never garbage-collected.
- **Limits:** 20 KB per fence (`FIGURES_MAX_SOURCE`), a 10 s hard kill per compile
  (`FIGURES_TIMEOUT_MS`), 4 MB output (`FIGURES_MAX_SVG`), and 30 compiles per user per minute. If
  you hit the timeout, simplify — large `\foreach` loops and unbounded macros will not finish.
- **The sandbox rejects some legal LaTeX.** Shell escape (`\write18`, `\ShellEscape`, `\directlua`),
  file IO (`\openout`, `\newread`, `\input`/`\includegraphics` with an absolute, `~` or `..` path),
  the `minted`/`pythontex`/`shellesc` packages, and the macro primitives `\csname`, `\immediate`,
  `\catcode` are all refused *before* compiling. This rules out a few otherwise-innocent idioms.

Set `FIGURES_PREWARM=true` to compile every figure in `content/tracks/` at boot rather than on
first view. Prewarming only scans ```` ```tikz ```` and ```` ```math ```` fences.

#### How generated figures are drawn — forms, not freehand

Everything above is about a figure *you* write. A figure the **model** contributes goes through
`apps/api/src/figures/forms/`, and does not involve the model writing TikZ at all.

This is worth knowing because it changed. Asking a local 7B model to author TikZ from prose rules
produced one picture for every request — measured at 8 of 8 fresh generations copying the same
four-boxes-and-arrows template, including for a request that asked in as many words for a
distribution curve. It also meant nearly every figure needed a repair round before it was even
*valid*: only 3 of 8 first attempts survived the readability lint, which is why generating a diagram
appeared to "fail the first time and work on the second".

So the model no longer draws. It picks a **form** and fills in that form's JSON:

| | |
|---|---|
| ordered stages | `flow`, `cycle`, `state`, `tree` |
| time | `sequence`, `timeline` |
| space and structure | `stack`, `partition`, `quadrant`, `network`, `venn` |
| quantity | `bar`, `budget`, `curve` |
| tabular | `compare`, `matrix` |
| data layout | `array`, `packet` |
| nothing fits | `custom` — freehand TikZ, lint-gated, a last resort |

Each form is one file exporting `{ id, when, notFor, shape, example, parse, emit }`. `emit` measures
the text, computes the layout and returns a self-contained `tikzpicture`, so overlapping labels and
arrows drawn through boxes are not possible rather than merely discouraged. `notFor` is the field
that stops the planner collapsing back onto `flow` for everything.

Adding a form is one file plus one line in `forms/index.ts`. Then:

```bash
cd apps/api
npm run figures:gallery                 # draw every form's example -> SVG + PNG
npm run figures:gallery -- bar          # just one
npm run figures:gallery -- --stress     # ...also with 3x-long labels, lists past the
                                        #    cap, and lists of one. Each must draw or
                                        #    refuse cleanly; a crash is a defect.
npm run figures:audit                   # grade the stored corpus
npm run figures:redraw  -- --dry-run    # what a redraw would change, writing nothing
npm run figures:redraw  -- --track devops-cloud
```

**Look at the PNG.** Compiling has never been the bar here — every figure this pipeline replaced
compiled perfectly and was still unreadable.

### Multi-language code tabs

**Consecutive code fences in different languages are automatically grouped into tabs.** Write the
same example in Python and C++ back to back and the reader gets one block with two tabs, not two
blocks:

````
```python
def bsearch(a, x): ...
```

```cpp
int bsearch(vector<int>& a, int x) { ... }
```
````

The grouping rule, precisely:

- **A blank line between fences does not break the group** — blank lines produce no block. Anything
  else does: a sentence of prose, a heading, a list, a table, a callout, or a horizontal rule. This
  is the lever you use to *stop* two adjacent examples from merging.
- **Only real programming languages group:** `python`, `cpp`, `c`, `java`, `javascript`,
  `typescript`, `go`, `rust`, `csharp`, `kotlin`, `ruby`, `php`, `swift`. Common aliases normalise
  first (`py`, `js`, `ts`, `c++`, `cxx`, `cs`, `c#`, `rs`, `kt`). A `bash`, `sql`, `json` or
  untagged fence never joins a group **and breaks one**.
- **The languages must differ.** Two adjacent Python fences stay two separate blocks — the run stops
  at the first repeat. A `python, cpp, python` sequence yields a two-tab group followed by a
  standalone Python block; nothing is dropped.
- **Two is the minimum.** A lone fence renders as an ordinary code block.
- **Tab labels are derived, not authored.** The label comes from the language (`py` → "Python",
  `c++` → "C++", `cs` → "C#"); extra words in the info string are ignored. Tabs appear in source
  order and the first one opens — though a reader who has previously picked a language gets that tab
  opened instead, per group.
